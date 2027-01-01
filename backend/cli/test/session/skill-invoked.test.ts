import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { HarnessState } from "../../src/harness/state"
import { PermissionNext } from "../../src/permission/next"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import type { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { Skill } from "../../src/skill/skill"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => HarnessState.reset())

/** A chat with the skills `alpha` and `beta`, and a model that answers "Noted.". */
async function chat(
  run: (input: {
    /** Send a request and return its skill calls, or fail when they do not end. */
    send: (text: string) => Promise<MessageV2.ToolPart[]>
    sessionID: string
    /** The requests of the research agent that the model received. */
    requests: string[]
    /** Delete the file of a skill that the catalog still lists. */
    breakSkill: (name: string) => Promise<void>
  }) => Promise<void>,
  permission: Record<string, "ask" | "allow" | "deny"> = {},
) {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const text = JSON.stringify(((await request.json()) as { messages: unknown }).messages)
      if (text.includes("Methods and deliverables")) requests.push(text)
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-invoked",
          object: "chat.completion.chunk",
          created: 1,
          model: STRESS_PROVIDER_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
        })}\n\n`
      return new Response(
        chunk({ role: "assistant", content: "Noted." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    const file = (dir: string, name: string) => path.join(dir, ".openscience", "skill", name, "SKILL.md")
    await using tmp = await tmpdir({
      git: true,
      config: { ...stressProviderConfig(`${server.url.origin}/v1`), permission },
      init: async (dir) => {
        for (const name of ["alpha", "beta"])
          await Bun.write(file(dir, name), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nUse ${name}.\n`)
      },
    })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const calls = async () =>
          (await Session.messages({ sessionID: session.id })).flatMap((message) =>
            message.parts.filter((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "skill"),
          )
        await run({
          requests,
          sessionID: session.id,
          breakSkill: async (name) => {
            expect((await Skill.all()).map((skill) => skill.name)).toContain(name)
            await fs.rm(file(tmp.path, name))
          },
          send: async (text) => {
            const before = (await calls()).length
            const turn = { ended: false }
            const answer = SessionPrompt.prompt({
              sessionID: session.id,
              model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
              agent: "research",
              parts: [{ type: "text", text }],
            }).finally(() => (turn.ended = true))
            answer.catch(() => {})
            while (!turn.ended) {
              await Bun.sleep(20)
              if ((await calls()).length - before <= 6) continue
              SessionPrompt.cancel(session.id)
              await answer.catch(() => {})
              throw new Error("The skill loads repeat")
            }
            await answer
            return (await calls()).slice(before)
          },
        })
      },
    })
  } finally {
    server.stop(true)
  }
}

const outcome = (parts: MessageV2.ToolPart[]) => parts.map((part) => `${part.state.input.name} ${part.state.status}`)

test("a /skill used again in a later turn loads once, and the model gets the request", async () => {
  await chat(async ({ send, requests }) => {
    expect(outcome(await send("/alpha first task"))).toEqual(["alpha completed"])
    const seen = requests.length
    const again = await send("/alpha second task")
    expect(outcome(again)).toEqual(["alpha completed"])
    expect(again[0].state.status === "completed" && again[0].state.metadata.alreadyLoaded).toBe(true)
    expect(requests.length).toBe(seen + 1)
    expect(requests.at(-1)).toContain("second task")
  })
})

test("a /skill that fails to load is tried once, and the model sees the error", async () => {
  await chat(async ({ send, requests, breakSkill }) => {
    await breakSkill("alpha")
    const parts = await send("/alpha the task")
    expect(outcome(parts)).toEqual(["alpha error"])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toContain("the task")
    // A new request tries the skill again.
    expect(outcome(await send("/alpha once more"))).toEqual(["alpha error"])
    expect(requests).toHaveLength(2)
  })
})

test("a failed /skill does not repeat the other skill of the same message", async () => {
  await chat(async ({ send, requests, breakSkill }) => {
    await breakSkill("beta")
    expect(outcome(await send("/alpha /beta the task"))).toEqual(["alpha completed", "beta error"])
    expect(requests).toHaveLength(1)
  })
})

/** Deny each skill card and allow every other card, until `run` ends. */
async function denying(run: (asked: string[]) => Promise<void>) {
  const asked: string[] = []
  const seen = new Set<string>()
  const answer = setInterval(async () => {
    for (const item of await PermissionNext.list()) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      asked.push(item.permission)
      await PermissionNext.reply({ requestID: item.id, reply: item.permission === "skill" ? "reject" : "once" })
    }
  }, 10)
  await run(asked).finally(() => clearInterval(answer))
}

test("a /skill that the person denies is asked for once", async () => {
  await chat(
    ({ send, requests }) =>
      denying(async (asked) => {
        expect(outcome(await send("/alpha the task"))).toEqual(["alpha error"])
        expect(asked).toEqual(["skill"])
        expect(requests).toHaveLength(1)
      }),
    { skill: "ask" },
  )
})

test("a message that the app adds to the turn does not ask for a denied /skill again", async () => {
  await chat(
    ({ send, requests }) =>
      denying(async (asked) => {
        // There is no check.sh, so the check fails and the app continues the turn itself.
        const parts = await send("/alpha the task. Your work must pass `sh check.sh` (run from the project root).")
        expect(outcome(parts)).toEqual(["alpha error"])
        expect(asked.filter((permission) => permission === "skill")).toHaveLength(1)
        expect(requests.length).toBeGreaterThan(1)
      }),
    { skill: "ask" },
  )
})

test("Stop while the card of a /skill is open leaves the chat idle", async () => {
  await chat(
    async ({ send, requests, sessionID }) => {
      const turn = send("/alpha the task").catch(() => undefined)
      while (!(await PermissionNext.list()).length) await Bun.sleep(10)
      SessionPrompt.cancel(sessionID)
      await turn
      expect(SessionStatus.get(sessionID).type).toBe("idle")
      expect(requests).toHaveLength(0)
    },
    { skill: "ask" },
  )
})
