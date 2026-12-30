import { beforeEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import { Config } from "../../src/config/config"
import { WorkerSettings } from "../../src/config/worker-settings"
import { Instance } from "../../src/project/instance"
import { Plugin } from "../../src/plugin"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { ToolRegistry } from "../../src/tool/registry"
import { SendMessageTool } from "../../src/tool/send-message"
import { tmpdir } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

// Lists another test saved would send the subagents to another model, and its
// limits would stop them. The settings are kept in memory too.
beforeEach(async () => {
  await fs.rm(WorkerSettings.file(), { force: true })
  Config.global.reset()
})

type Request = { tools: string[]; text: string; results: string[] }
type Reply = string | { name: string; input: Record<string, unknown> }[]
type Script = (request: Request, turn: number) => Reply | Promise<Reply>

/** Each agent is known by a word that only its own request or brief has. */
function provider(scripts: Record<string, Script>, at: { directory: string }) {
  const seen: Record<string, Request[]> = {}
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(http) {
      const body = (await http.json()) as {
        tools?: { function: { name: string } }[]
        messages: { role: string; content?: unknown }[]
      }
      const own = body.messages.filter((message) => message.role === "user")
      const text = JSON.stringify(own)
      const request = {
        tools: body.tools?.map((tool) => tool.function.name) ?? [],
        text,
        results: body.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content)),
      }
      const who = request.tools.length ? Object.keys(scripts).find((name) => text.includes(`I am ${name}.`)) : undefined
      const turns = who ? (seen[who] ??= []) : []
      turns.push(request)
      const reply = who
        ? await Instance.provide({ directory: at.directory, fn: async () => scripts[who]!(request, turns.length) })
        : "Title"
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-messages",
          object: "chat.completion.chunk",
          created: 1,
          model: STRESS_PROVIDER_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
        })}\n\n`
      const delta =
        typeof reply === "string"
          ? { content: reply }
          : {
              tool_calls: reply.map((call, index) => ({
                index,
                id: `call_${crypto.randomUUID()}`,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.input) },
              })),
            }
      return new Response(
        chunk({ role: "assistant", ...delta }, null) +
          chunk({}, typeof reply === "string" ? "stop" : "tool_calls") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { seen, url: `${server.url.origin}/v1`, [Symbol.dispose]: () => void server.stop(true) }
}

const start = (name: string) => ({
  name: "task",
  input: { description: name, prompt: `I am ${name}.`, subagent_type: "biology", background: true },
})
const send = (to: string, message: string) => [{ name: "send_message", input: { to, message } }]
const taskID = (request: Request, index = 0) => /ses_\w+/.exec(request.results[index]!)![0]

async function until(check: () => unknown) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await Bun.sleep(25)
  }
  throw new Error("The expected state was not reached")
}

const all = { to_subagent: true, to_parent: true, between_subagents: true }

async function run(scripts: Record<string, Script>, check: Check, allowed: Partial<typeof all> = all) {
  const at = { directory: "" }
  using model = provider(scripts, at)
  await using tmp = await tmpdir({
    git: true,
    config: { ...stressProviderConfig(model.url), experimental: { agent_messages: allowed } },
  })
  at.directory = tmp.path
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await Session.create({ title: "messages" })
      await SessionPrompt.prompt({
        sessionID: session.id,
        model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
        parts: [{ type: "text", text: "I am LEAD." }],
      })
      await check({ seen: model.seen, id: session.id })
    },
  })
}
type Check = (input: { seen: Record<string, Request[]>; id: string }) => Promise<void>

const idle = (id: string) => until(() => !SessionPrompt.activeController(id))

test("the tool is not offered unless the setting is on", async () => {
  await run(
    { LEAD: () => "Done." },
    async ({ seen }) => {
      expect(seen.LEAD![0]!.tools).toContain("task")
      expect(seen.LEAD![0]!.tools).not.toContain("send_message")
    },
    {},
  )
}, 30_000)

test("the main agent writes to a subagent that is giving its last answer, and the subagent answers it", async () => {
  const sent = Promise.withResolvers<void>()
  const rules = { before: "" }
  await run(
    {
      LEAD: async (request, turn) => {
        if (turn === 1) return [start("ALPHA")]
        if (turn === 2) {
          await until(async () => SessionPrompt.activeController(taskID(request)))
          rules.before = JSON.stringify((await Session.get(taskID(request))).permission)
          return send(taskID(request), "USE-THE-NEW-FILE")
        }
        sent.resolve()
        return "Done."
      },
      ALPHA: async (_, turn) => {
        if (turn === 1) await sent.promise
        return turn === 1 ? "OLD-REPORT" : "NEW-REPORT"
      },
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.length === 4)
      await idle(id)
      expect(seen.LEAD![2]!.results[1]).toContain("reads it in its next step")
      expect(seen.ALPHA).toHaveLength(2)
      expect(seen.ALPHA![0]!.text).not.toContain("USE-THE-NEW-FILE")
      expect(seen.ALPHA![1]!.text).toContain("USE-THE-NEW-FILE")
      expect(seen.ALPHA![1]!.text).toContain("not from the user")
      expect(seen.LEAD![3]!.text).toContain("NEW-REPORT")
      const child = await Session.get(taskID(seen.LEAD![2]!))
      expect(JSON.stringify(child.permission)).toBe(rules.before)
    },
  )
}, 30_000)

test("a subagent wakes a parent that has ended its turn", async () => {
  const idleParent = Promise.withResolvers<void>()
  const woken = Promise.withResolvers<void>()
  await run(
    {
      LEAD: (request, turn) => {
        if (turn === 1) return [start("ALPHA")]
        if (request.text.includes("FOUND-A-PROBLEM")) woken.resolve()
        return "Done."
      },
      ALPHA: async (_, turn) => {
        if (turn === 1) {
          await idleParent.promise
          return send("parent", "FOUND-A-PROBLEM")
        }
        await woken.promise
        return "REPORT"
      },
    },
    async ({ seen, id }) => {
      await idle(id)
      expect(seen.LEAD).toHaveLength(2)
      idleParent.resolve()
      await until(() => seen.LEAD!.length === 4)
      await idle(id)
      expect(seen.LEAD![2]!.text).toContain("FOUND-A-PROBLEM")
      expect(seen.LEAD![2]!.text).not.toContain("REPORT")
      expect(seen.LEAD![3]!.text).toContain("REPORT")
    },
  )
}, 30_000)

test("a subagent finds another subagent of the same parent and writes to it", async () => {
  const sent = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  await run(
    {
      LEAD: (_, turn) => (turn === 1 ? [start("ALPHA"), start("BETA")] : "Done."),
      ALPHA: async (request, turn) => {
        if (turn === 1) {
          await ready.promise
          return send("list", "Who is there?")
        }
        if (turn === 2) return send(taskID(request), "FROM-ALPHA")
        sent.resolve()
        return "REPORT-A"
      },
      BETA: async (_, turn) => {
        if (turn === 1) {
          ready.resolve()
          await sent.promise
        }
        return "REPORT-B"
      },
    },
    async ({ seen, id }) => {
      await until(() => seen.BETA?.length === 2)
      await until(() => seen.LEAD!.at(-1)!.text.includes("REPORT-B"))
      await idle(id)
      expect(seen.ALPHA![1]!.results[0]).toContain("BETA")
      expect(seen.ALPHA![1]!.results[0]).toContain("parent")
      expect(seen.BETA![1]!.text).toContain("FROM-ALPHA")
    },
  )
}, 30_000)

test("a message to a subagent that has ended starts nothing", async () => {
  await run(
    {
      LEAD: async (request, turn) => {
        if (turn === 1) return [start("ALPHA")]
        if (turn === 2) {
          await until(
            async () => (await Session.messages({ sessionID: taskID(request) })).at(-1)?.info.role === "assistant",
          )
          await idle(taskID(request))
          return send(taskID(request), "TOO-LATE")
        }
        return "Done."
      },
      ALPHA: () => "REPORT",
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.length >= 3)
      await idle(id)
      expect(seen.LEAD![2]!.results[1]).toContain("Not sent")
      expect(seen.LEAD![2]!.results[1]).toContain("task_id")
      expect(seen.ALPHA).toHaveLength(1)
      const child = await Session.messages({ sessionID: taskID(seen.LEAD![2]!) })
      expect(JSON.stringify(child)).not.toContain("TOO-LATE")
    },
  )
}, 30_000)

test("two agents cannot write to each other without end", async () => {
  await run(
    {
      LEAD: (_, turn) => (turn === 1 ? [start("ALPHA")] : "Done."),
      ALPHA: (request, turn) =>
        request.results.at(-1)?.includes("limit") ? "REPORT" : send("parent", `Finding number ${turn}`),
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.at(-1)!.text.includes("REPORT"))
      await idle(id)
      expect(seen.ALPHA).toHaveLength(22)
      expect(seen.ALPHA!.at(-1)!.results.filter((result) => result.includes("Not sent"))).toHaveLength(1)
    },
  )
}, 60_000)

/** Run `fn` when a turn of a session is about to end. */
function beforeFinish(fn: (sessionID: string) => Promise<void>) {
  const trigger = Plugin.trigger
  const wrapped = async (...args: Parameters<typeof trigger>) => {
    const result = await trigger(...args)
    if (args[0] === "loop.before_finish") await fn((args[1] as { sessionID: string }).sessionID)
    return result
  }
  return spyOn(Plugin, "trigger").mockImplementation(wrapped as typeof trigger)
}

test("a message is read also when a repetition guard ends the turn", async () => {
  const state = { told: 0 }
  using _ = beforeFinish(async (sessionID) => {
    if (!state.told++) await SessionPrompt.tell({ sessionID, text: "AT-THE-GUARD" })
  })
  await run(
    {
      LEAD: (request, turn) =>
        turn > 20 || request.text.includes("AT-THE-GUARD")
          ? "Done."
          : [{ name: "read", input: { filePath: `missing-${turn}.txt` } }],
    },
    async ({ seen, id }) => {
      await idle(id)
      expect(seen.LEAD!.length).toBeLessThan(20)
      expect(seen.LEAD!.at(-1)!.text).toContain("AT-THE-GUARD")
    },
  )
}, 30_000)

test("a message that arrives while the turn ends is answered, or refused, but never lost", async () => {
  const state = { told: [] as (string | undefined)[] }
  using _ = beforeFinish(async (sessionID) => {
    if (!state.told.length) state.told.push(await SessionPrompt.tell({ sessionID, text: "AT-THE-END" }))
  })
  await run({ LEAD: () => "Done." }, async ({ seen, id }) => {
    await idle(id)
    expect(state.told[0]).toBeDefined()
    expect(seen.LEAD).toHaveLength(2)
    expect(seen.LEAD![1]!.text).toContain("AT-THE-END")
    expect(await SessionPrompt.tell({ sessionID: id, text: "LATER" })).toBeUndefined()
  })
}, 30_000)

test("a subagent that was stopped with its parent does not start the parent again", async () => {
  await run({ LEAD: () => "Done." }, async ({ seen, id }) => {
    await idle(id)
    const child = await Session.create({ parentID: id })
    const stopped = new AbortController()
    stopped.abort()
    const tool = await SendMessageTool.init()
    const call = tool.execute({ to: "parent", message: "AFTER-STOP" }, {
      sessionID: child.id,
      messageID: "msg_x",
      agent: "biology",
      abort: stopped.signal,
      messages: [],
      metadata: () => {},
      ask: async () => {},
    } as unknown as Parameters<typeof tool.execute>[1])
    expect(
      await call.then(
        () => "sent",
        () => "refused",
      ),
    ).toBe("refused")
    await Bun.sleep(300)
    expect(seen.LEAD).toHaveLength(1)
    expect(JSON.stringify(await Session.messages({ sessionID: id }))).not.toContain("AFTER-STOP")
  })
}, 30_000)

const ask = [{ name: "send_message", input: { to: "parent", message: "WHICH-FILE?", wait: true } }]

test("a subagent that waits gets the answer in the same run, also when the parent had ended its turn", async () => {
  await run(
    {
      LEAD: (request, turn) => {
        if (turn === 1) return [start("ALPHA")]
        if (request.text.includes("WHICH-FILE?") && !request.text.includes("REPORT")) {
          const sent = request.results.some((result) => result.includes("Sent."))
          return sent ? "Answered." : send(taskID(request), "USE-NEW-CSV")
        }
        return "Done."
      },
      ALPHA: (_, turn) => (turn === 1 ? ask : "REPORT"),
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.at(-1)!.text.includes("REPORT"))
      await idle(id)
      // Two calls: the question, and the answer read right after the wait.
      expect(seen.ALPHA).toHaveLength(2)
      expect(seen.ALPHA![1]!.text).toContain("USE-NEW-CSV")
      expect(seen.ALPHA![1]!.results[0]).toContain("A message arrived")
    },
  )
}, 30_000)

test("a subagent does not wait for a parent that itself waits for its report", async () => {
  await run(
    {
      LEAD: (_, turn) =>
        turn === 1 ? [{ ...start("ALPHA"), input: { ...start("ALPHA").input, background: false } }] : "Done.",
      ALPHA: (_, turn) => (turn === 1 ? ask : "The question is: WHICH-FILE?"),
    },
    async ({ seen, id }) => {
      await idle(id)
      expect(seen.ALPHA![1]!.results[0]).toContain("Not sent")
      expect(seen.ALPHA![1]!.results[0]).toContain("final answer")
      expect(seen.LEAD![1]!.results[0]).toContain("WHICH-FILE?")
      expect(seen.LEAD![1]!.text).not.toContain("agent-message")
    },
  )
}, 30_000)

test("a wait ends without an answer when its time is over, and stops with the turn", async () => {
  const outcome = Promise.withResolvers<unknown[]>()
  await run(
    {
      LEAD: async () => {
        const [session] = await Array.fromAsync(Session.list())
        const wait = (abort: AbortSignal, timeout: number) =>
          SessionPrompt.heard({ sessionID: session!.id, abort, timeout }).catch((error) => String(error))
        const stop = new AbortController()
        const stopped = wait(stop.signal, 10_000)
        stop.abort(new Error("STOPPED"))
        outcome.resolve([await wait(new AbortController().signal, 20), await stopped])
        return "Done."
      },
    },
    async () => expect(await outcome.promise).toEqual([false, "Error: STOPPED"]),
  )
}, 30_000)

test("the switch in Settings changes the offered tools at once and leaves running work alone", async () => {
  const disposed: string[] = []
  const work = Instance.state(
    () => ({}),
    async () => void disposed.push("disposed"),
  )
  await using tmp = await tmpdir({ git: true })
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const running = work()
        expect(await ToolRegistry.ids()).not.toContain("send_message")
        await Config.updateGlobal({ experimental: { agent_messages: { to_parent: true } } })
        expect(await ToolRegistry.ids()).toContain("send_message")
        await Config.updateGlobal({ experimental: { agent_messages: { to_parent: false } } })
        expect(await ToolRegistry.ids()).not.toContain("send_message")
        expect(work()).toBe(running)
        expect(disposed).toEqual([])
      },
    })
  } finally {
    await Config.unsetGlobal(["experimental"])
  }
}, 30_000)

test("with only questions to the parent, a subagent reaches no other subagent and nobody answers by message", async () => {
  const ready = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  await run(
    {
      LEAD: (_, turn) => (turn === 1 ? [start("ALPHA"), start("BETA")] : "Done."),
      ALPHA: async (_, turn) => {
        if (turn === 1) {
          await ready.promise
          return send("list", "Who is there?")
        }
        if (turn === 2) return ask
        if (turn === 3) return send("parent", "FOUND-A-PROBLEM")
        done.resolve()
        return "REPORT-A"
      },
      BETA: async () => {
        ready.resolve()
        await done.promise
        return "REPORT-B"
      },
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.some((request) => request.text.includes("REPORT-B")))
      await idle(id)
      // The main agent cannot write to a subagent, so it does not get the tool.
      expect(seen.LEAD![0]!.tools).not.toContain("send_message")
      expect(seen.ALPHA![0]!.tools).toContain("send_message")
      expect(seen.ALPHA![1]!.results[0]).toContain("- parent")
      expect(seen.ALPHA![1]!.results[0]).not.toContain("ses_")
      expect(seen.ALPHA![2]!.results[1]).toContain("cannot answer")
      expect(seen.ALPHA![3]!.results[2]).toContain("Sent.")
      const told = seen.LEAD!.find((request) => request.text.includes("FOUND-A-PROBLEM"))!
      expect(told.text).not.toContain("use send_message")
    },
    { to_parent: true },
  )
}, 30_000)

test("with only messages to subagents, a subagent gets the correction and cannot write back", async () => {
  const sent = Promise.withResolvers<void>()
  await run(
    {
      LEAD: async (request, turn) => {
        if (turn === 1) return [start("ALPHA")]
        if (turn === 2) {
          await until(async () => SessionPrompt.activeController(taskID(request)))
          return send(taskID(request), "USE-THE-NEW-FILE")
        }
        sent.resolve()
        return "Done."
      },
      ALPHA: async (_, turn) => {
        if (turn === 1) await sent.promise
        return "REPORT"
      },
    },
    async ({ seen, id }) => {
      await until(() => seen.LEAD!.some((request) => request.text.includes("REPORT")))
      await idle(id)
      expect(seen.ALPHA![1]!.text).toContain("USE-THE-NEW-FILE")
      expect(seen.ALPHA![1]!.text).not.toContain("use send_message")
      // It has nobody to write to.
      expect(seen.ALPHA![0]!.tools).not.toContain("send_message")
    },
    { to_subagent: true },
  )
}, 30_000)

const off = { to_subagent: false, to_parent: false, between_subagents: false }
const single = [
  { ...off, to_subagent: true },
  { ...off, to_parent: true },
  { ...off, between_subagents: true },
]

test.each(single)(
  "every agent tries every direction, and only what is on arrives: %j",
  async (allowed) => {
    const ids = Promise.withResolvers<string[]>()
    const down = Promise.withResolvers<void>()
    const side = Promise.withResolvers<void>()
    await run(
      {
        LEAD: async (request, turn) => {
          if (turn === 1) return [start("ALPHA"), start("BETA")]
          if (turn === 2) {
            const started = [taskID(request, 0), taskID(request, 1)]
            await until(() => started.every((id) => SessionPrompt.activeController(id)))
            ids.resolve(started)
            return send(started[0]!, "MESSAGE-DOWN")
          }
          down.resolve()
          return "Done."
        },
        ALPHA: async (_, turn) => {
          if (turn === 1) {
            await down.promise
            return [...send("parent", "MESSAGE-UP"), ...send((await ids.promise)[1]!, "MESSAGE-SIDE")]
          }
          side.resolve()
          return "REPORT-A"
        },
        BETA: async (_, turn) => {
          if (turn === 1) await side.promise
          return "REPORT-B"
        },
      },
      async ({ seen, id }) => {
        const received = (name: string, text: string) => seen[name]!.some((request) => request.text.includes(text))
        await until(() => received("LEAD", "REPORT-A") && received("LEAD", "REPORT-B"))
        await idle(id)
        expect({
          to_subagent: received("ALPHA", "MESSAGE-DOWN"),
          to_parent: received("LEAD", "MESSAGE-UP"),
          between_subagents: received("BETA", "MESSAGE-SIDE"),
        }).toEqual(allowed)
        expect(seen.LEAD![0]!.tools.includes("send_message")).toBe(allowed.to_subagent)
        expect(seen.ALPHA![0]!.tools.includes("send_message")).toBe(allowed.to_parent || allowed.between_subagents)
      },
      allowed,
    )
  },
  30_000,
)
