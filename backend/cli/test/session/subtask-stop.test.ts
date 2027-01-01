import { afterEach, expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => Instance.disposeAll())

const CONTINUE = "continue with your task"

/** Interrupt a command while its subtask waits for the model. */
async function interrupted(
  interrupt: (sessionID: string) => unknown,
  check: (input: { sessionID: string; bodies: string[]; saved: () => Promise<boolean> }) => Promise<void>,
) {
  const asked = Promise.withResolvers<void>()
  const bodies: string[] = []
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-subtask",
      object: "chat.completion.chunk",
      created: 1,
      model: STRESS_PROVIDER_MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push(await request.text())
      if (bodies.length === 1) {
        asked.resolve()
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve()))
      }
      return new Response(
        chunk({ role: "assistant", content: "Done." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    await using tmp = await tmpdir({
      git: true,
      config: {
        ...stressProviderConfig(`${server.url.origin}/v1`),
        agent: { title: { disable: true } },
        command: { inspect: { template: "Inspect the notes", agent: "explore", subtask: true } },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const session = await Session.create({ title: "Subtask", workspace: "project" })
        const command = SessionPrompt.command({
          sessionID: session.id,
          model: `${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_MODEL}`,
          command: "inspect",
          arguments: "",
        }).catch(() => undefined)
        await asked.promise
        await interrupt(session.id)
        await command
        await check({
          sessionID: session.id,
          bodies,
          saved: async () => JSON.stringify(await Session.messages({ sessionID: session.id })).includes(CONTINUE),
        })
      },
    })
  } finally {
    await server.stop(true)
  }
}

test("after Stop on a command, the model is not told to continue it", async () => {
  await interrupted(
    (sessionID) => SessionPrompt.cancel(sessionID),
    async ({ sessionID, bodies, saved }) => {
      expect(await saved()).toBe(false)
      const before = bodies.length
      await SessionPrompt.prompt({
        sessionID,
        agent: "research",
        model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
        parts: [{ type: "text", text: "Something else." }],
      })
      const sent = bodies.slice(before).join("\n")
      expect(sent).toContain("Something else.")
      expect(sent).not.toContain(CONTINUE)
    },
  )
}, 30_000)

test("after an update pause, a command still continues", async () => {
  await interrupted(
    () => SessionPrompt.pauseForRestart(),
    async ({ sessionID, bodies, saved }) => {
      expect(await saved()).toBe(true)
      // The next process finds the turn and goes on, as with any paused turn.
      expect(await SessionPrompt.resumeInterrupted()).toEqual([sessionID])
      const answer = async () => JSON.stringify((await Session.messages({ sessionID })).at(-1)!.parts)
      for (let n = 0; n < 200 && !(await answer()).includes("Done."); n++) await Bun.sleep(25)
      expect(await answer()).toContain("Done.")
      expect(bodies.at(-1)).toContain(CONTINUE)
    },
  )
}, 30_000)

test("after an update that is refused, a command also continues", async () => {
  await interrupted(
    async () => {
      await SessionPrompt.pauseForRestart()
      await SessionPrompt.resumePaused()
    },
    async ({ sessionID, bodies }) => {
      const answer = async () => JSON.stringify((await Session.messages({ sessionID })).at(-1)!.parts)
      for (let n = 0; n < 200 && !(await answer()).includes("Done."); n++) await Bun.sleep(25)
      expect(await answer()).toContain("Done.")
      expect(bodies.at(-1)).toContain(CONTINUE)
    },
  )
}, 30_000)
