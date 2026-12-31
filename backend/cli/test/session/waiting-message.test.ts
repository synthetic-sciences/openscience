import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "../../src/bus"
import { HarnessState } from "../../src/harness/state"
import { Identifier } from "../../src/id/id"
import { PermissionNext } from "../../src/permission/next"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { RuntimeEvents } from "../../src/runtime/events"
import { RuntimeRuns } from "../../src/runtime/runs"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { Storage } from "../../src/storage/storage"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => HarnessState.reset())

function chunk(delta: object, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-waiting",
    object: "chat.completion.chunk",
    created: 1,
    model: STRESS_PROVIDER_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
  })}\n\n`
}

function answer(text: string) {
  return new Response(chunk({ role: "assistant", content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
}

/** Serves the turns' own requests with `reply`; titles and summaries get one line. */
function provider(reply: (call: number) => Response | Promise<Response>) {
  const requests: unknown[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json()
      // Title and summary requests carry no tools.
      if (!body.tools?.length) return answer("Title")
      requests.push(body)
      return reply(requests.length)
    },
  })
  return {
    requests,
    config: stressProviderConfig(`${server.url.origin}/v1`),
    [Symbol.dispose]: () => void server.stop(true),
  }
}

async function init() {
  await trustProject()
  await Provider.invalidate()
}

const model = { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL }

function send(sessionID: string, text: string) {
  return SessionPrompt.submit({
    sessionID,
    model,
    agent: "research",
    delegation: false,
    parts: [{ type: "text", text }],
  })
}

/** The way the workspace sends: a message sent during a run joins it. Settles
 * when the run it belongs to ends, with that run. */
async function submitRun(sessionID: string, text: string) {
  const { runID } = await RuntimeRuns.prompt({ sessionID, message: text, effort: "normal", delegation: false, model })
  return until("the run to end", async () => {
    const run = await RuntimeRuns.get(sessionID, runID)
    return run.completedAt ? run : undefined
  })
}

const routes = [
  ["the message route", send],
  ["a run", submitRun],
] as const

async function until<T>(what: string, read: () => Promise<T | undefined | false> | T | undefined | false) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(20)
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** Leave the turn's lease the way a killed process does. */
async function leaveLease(session: Session.Info) {
  const dead = Bun.spawn(["true"])
  await dead.exited
  const lease = SessionPrompt.loopLeasePath(session.projectID, session.id)
  await fs.mkdir(path.dirname(lease), { recursive: true })
  await fs.writeFile(lease, JSON.stringify({ pid: dead.pid, token: "dead", created: Date.now() }))
}

/** The user message with this text and the assistant messages that answer it. */
async function turn(sessionID: string, text: string) {
  const messages = await Session.messages({ sessionID })
  const user = messages.find(
    (message) =>
      message.info.role === "user" && message.parts.some((part) => part.type === "text" && part.text === text),
  )
  const replies = messages.filter(
    (message): message is MessageV2.WithParts & { info: MessageV2.Assistant } =>
      message.info.role === "assistant" && message.info.parentID === user?.info.id,
  )
  return { user, replies }
}

const saved = (sessionID: string, text: string) =>
  until("the waiting message", async () => (await turn(sessionID, text)).user)

test.each(routes)(
  "sent through %s, a message that arrives during the final check gets its own answer",
  async (_, send) => {
    using fake = provider((call) => answer(`Answer ${call}`))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await fs.writeFile(path.join(tmp.path, "check.sh"), "#!/bin/sh\nexit 0\n")
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        // The person allows the check only after the second message is sent.
        const asked = Promise.withResolvers<void>()
        const allow = Promise.withResolvers<void>()
        Bus.subscribe(PermissionNext.Event.Asked, async (event) => {
          asked.resolve()
          void allow.promise.then(() => PermissionNext.reply({ requestID: event.properties.id, reply: "once" }))
        })
        const session = await Session.create({ workspace: "project" })
        const first = send(session.id, "First question. The result must pass `sh check.sh`.")
        await asked.promise
        const second = send(session.id, "Second question.")
        await saved(session.id, "Second question.")
        allow.resolve()
        await Promise.all([first, second])

        const { replies } = await turn(session.id, "Second question.")
        expect(replies.map((reply) => reply.info.finish)).toEqual(["stop"])
        expect(fake.requests).toHaveLength(2)
        expect(SessionPrompt.activeCount()).toBe(0)
      },
    })
  },
  20_000,
)

test.each(routes)(
  "sent through %s, a message that waited while the turn before it failed gets its own answer",
  async (_, send) => {
    const release = Promise.withResolvers<void>()
    using fake = provider(async (call) => {
      if (call > 1) return answer("Second answer")
      await release.promise
      return Response.json({ error: { message: "Bad request", type: "invalid_request_error" } }, { status: 400 })
    })
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const first = send(session.id, "First question.")
        await until("the first request", () => fake.requests.length === 1)
        const second = send(session.id, "Second question.")
        await saved(session.id, "Second question.")
        release.resolve()
        await Promise.all([first, second])

        // The failed message keeps its error and is not sent again.
        const failed = await turn(session.id, "First question.")
        expect(failed.replies.map((reply) => reply.info.error?.name)).toEqual(["APIError"])
        const { replies } = await turn(session.id, "Second question.")
        expect(replies.map((reply) => reply.info.finish)).toEqual(["stop"])
        expect(fake.requests).toHaveLength(2)
      },
    })
  },
  20_000,
)

test("a queued turn can receive a message from another agent after the first turn fails", async () => {
  const fail = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  using fake = provider(async (call) => {
    if (call === 1) {
      await fail.promise
      return Response.json({ error: { message: "Bad request", type: "invalid_request_error" } }, { status: 400 })
    }
    if (call === 2) await finish.promise
    return answer(`Answer ${call}`)
  })
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const first = send(session.id, "First question.")
      await until("the first request", () => fake.requests.length === 1)
      const second = send(session.id, "Second question.")
      await saved(session.id, "Second question.")
      fail.resolve()
      await until("the queued request", () => fake.requests.length === 2)
      const id = await SessionPrompt.tell({ sessionID: session.id, text: "Worker result" })
      finish.resolve()
      await Promise.all([first, second])

      expect(id).toBeDefined()
      expect(fake.requests).toHaveLength(3)
      expect(JSON.stringify(fake.requests[2])).toContain("Worker result")
    },
  })
}, 20_000)

test("Stop does not start a message that waited", async () => {
  using fake = provider(() => new Promise<Response>(() => {}))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const first = send(session.id, "First question.").catch(() => undefined)
      await until("the first request", () => fake.requests.length === 1)
      const second = send(session.id, "Second question.").then(
        () => "answered",
        () => "stopped",
      )
      await saved(session.id, "Second question.")
      // Let the sender reach the queue of the running turn.
      await Bun.sleep(200)
      SessionPrompt.cancel(session.id)
      await first
      expect(await second).toBe("stopped")
      await Bun.sleep(200)
      expect(fake.requests).toHaveLength(1)
      expect((await turn(session.id, "Second question.")).replies).toEqual([])
      // A stopped turn is closed, so the next process does not start it either.
      expect(await SessionPrompt.resumeInterrupted()).toEqual([])
    },
  })
}, 20_000)

test.each(
  routes.flatMap(([name, send]) => [[name, "ends", send, false] as const, [name, "is stopped", send, true] as const]),
)(
  "sent through %s during a direct shell command that %s",
  async (_, __, send, stopped) => {
    using fake = provider(() => answer("Second answer"))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const shell = SessionPrompt.shell({ sessionID: session.id, agent: "research", model, command: "sleep 1.5" })
        await until("the command", () => SessionPrompt.activeCount() === 1)
        // The composer offers Stop while the command runs.
        expect(SessionStatus.get(session.id).type).toBe("busy")
        const second = Promise.resolve(send(session.id, "Second question.")).then(
          (result) => ("state" in result && result.state !== "completed" ? "stopped" : "answered"),
          () => "stopped",
        )
        await saved(session.id, "Second question.")
        // Let the sender reach the queue behind the command.
        await Bun.sleep(200)
        if (stopped) SessionPrompt.cancel(session.id)
        await shell
        expect(await second).toBe(stopped ? "stopped" : "answered")
        const { replies } = await turn(session.id, "Second question.")
        expect(replies.map((reply) => reply.info.finish)).toEqual(stopped ? [] : ["stop"])
        expect(SessionPrompt.activeCount()).toBe(0)
        expect(SessionStatus.get(session.id).type).toBe("idle")
      },
    })
  },
  20_000,
)

test("a run started during a turn that has no run waits for it and is answered by it", async () => {
  const release = Promise.withResolvers<void>()
  using fake = provider(async (call) => {
    if (call === 1) await release.promise
    return answer(`Answer ${call}`)
  })
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const first = send(session.id, "First question.")
      await until("the first request", () => fake.requests.length === 1)
      const second = submitRun(session.id, "Second question.")
      await saved(session.id, "Second question.")
      release.resolve()
      await first
      expect((await second).state).toBe("completed")
      expect((await turn(session.id, "Second question.")).replies.map((reply) => reply.info.finish)).toEqual(["stop"])
      expect(fake.requests).toHaveLength(2)
    },
  })
}, 20_000)

test("a message that waits during the final check survives a restart for an update", async () => {
  using fake = provider((call) => answer(`Answer ${call}`))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await fs.writeFile(path.join(tmp.path, "check.sh"), "#!/bin/sh\nexit 0\n")
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const asked = Promise.withResolvers<void>()
      const unsubscribe = Bus.subscribe(PermissionNext.Event.Asked, async () => asked.resolve())
      const session = await Session.create({ workspace: "project" })
      const first = submitRun(session.id, "First question. The result must pass `sh check.sh`.")
      await asked.promise
      unsubscribe()
      const second = submitRun(session.id, "Second question.")
      await saved(session.id, "Second question.")
      await Bun.sleep(200)
      await SessionPrompt.pauseForRestart()
      await Promise.all([first, second])
      expect(fake.requests).toHaveLength(1)

      // The next process.
      HarnessState.reset()
      Bus.subscribe(PermissionNext.Event.Asked, async (event) => {
        await PermissionNext.reply({ requestID: event.properties.id, reply: "once" })
      })
      expect(await SessionPrompt.resumeInterrupted()).toEqual([session.id])
      await until("the answer", async () =>
        (await turn(session.id, "Second question.")).replies.some((reply) => reply.info.finish === "stop"),
      )
      await until("the turn to end", () => !SessionPrompt.activeController(session.id))
      expect(fake.requests).toHaveLength(2)
    },
  })
}, 20_000)

test.each([
  ["waiting at the crash", false],
  ["sent after the restart", true],
] as const)(
  "a second message %s marks the cut-off first answer as interrupted",
  async (_, later) => {
    using fake = provider(() => answer("Second answer"))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const save = (text: string) =>
          SessionPrompt.prompt({
            sessionID: session.id,
            model,
            agent: "research",
            noReply: true,
            parts: [{ type: "text", text }],
          })
        const asked = await save("First question.")
        const open: MessageV2.Assistant = {
          id: Identifier.ascending("message"),
          sessionID: session.id,
          role: "assistant",
          parentID: asked.info.id,
          mode: "research",
          agent: "research",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.modelID,
          providerID: model.providerID,
          time: { created: Date.now() },
        }
        // An earlier crash cut off an answer to the same question.
        await Session.updateMessage(open)
        open.id = Identifier.ascending("message")
        await Session.updateMessage(open)
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: open.id,
          sessionID: session.id,
          type: "text",
          text: "The first half of",
        })
        if (later) await send(session.id, "Second question.")
        else {
          await save("Second question.")
          expect(await SessionPrompt.resumeInterrupted()).toEqual([session.id])
        }
        await until("the answer", async () =>
          (await turn(session.id, "Second question.")).replies.some((reply) => reply.info.finish === "stop"),
        )
        await until("the turn to end", () => !SessionPrompt.activeController(session.id))
        expect(fake.requests).toHaveLength(1)
        const { replies } = await turn(session.id, "First question.")
        expect(replies.map((reply) => reply.info.error?.name)).toEqual(["MessageAbortedError", "MessageAbortedError"])
        expect(replies.every((reply) => reply.info.time.completed)).toBe(true)
        expect(replies[1].parts.map((part) => part.type === "text" && part.text)).toEqual(["The first half of"])
      },
    })
  },
  20_000,
)

test("a restart that answers the same question again marks each cut-off text", async () => {
  using fake = provider(() => answer("The whole answer"))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const asked = await SessionPrompt.prompt({
        sessionID: session.id,
        model,
        agent: "research",
        noReply: true,
        parts: [{ type: "text", text: "First question." }],
      })
      // Two crashes: the first restart was cut off too.
      for (const text of ["The first", "The first half of"]) {
        const open = Identifier.ascending("message")
        await Session.updateMessage({
          id: open,
          sessionID: session.id,
          role: "assistant",
          parentID: asked.info.id,
          mode: "research",
          agent: "research",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.modelID,
          providerID: model.providerID,
          time: { created: Date.now() },
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: open,
          sessionID: session.id,
          type: "text",
          text,
        })
      }
      expect(await SessionPrompt.resumeInterrupted()).toEqual([session.id])
      await until("the model call", () => fake.requests.length === 1)
      await until("the turn to end", () => !SessionPrompt.activeController(session.id))
      expect(fake.requests).toHaveLength(1)
      const { replies } = await turn(session.id, "First question.")
      expect(replies.map((reply) => [reply.info.finish, reply.info.error?.name])).toEqual([
        [undefined, "MessageAbortedError"],
        [undefined, "MessageAbortedError"],
        ["stop", undefined],
      ])
      expect(replies.every((reply) => reply.info.time.completed)).toBe(true)
    },
  })
}, 20_000)

test("a crash during a direct shell command closes it without a model call", async () => {
  using fake = provider(() => answer("Nobody asked"))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const done = await SessionPrompt.shell({ sessionID: session.id, agent: "research", model, command: "true" })
      // Back to the state in which a killed process leaves the command.
      const { completed: _, ...time } = done.info.time as MessageV2.Assistant["time"]
      await Session.updateMessage({ ...(done.info as MessageV2.Assistant), time })
      const part = done.parts[0] as MessageV2.ToolPart
      await Session.updatePart({
        ...part,
        state: { status: "running", input: part.state.input, time: { start: Date.now() } },
      })

      await leaveLease(session)

      expect(await SessionPrompt.resumeInterrupted()).toEqual([])
      // The lease stays, and the closed command must not look like a turn at the next restart.
      expect(await SessionPrompt.resumeInterrupted()).toEqual([])
      await Bun.sleep(200)
      expect(fake.requests).toHaveLength(0)
      const closed = (await Session.messages({ sessionID: session.id })).at(-1)!
      expect(closed.info.role === "assistant" && closed.info.time.completed).toBeGreaterThan(0)
      expect(closed.parts.map((item) => item.type === "tool" && item.state.status)).toEqual(["error"])
    },
  })
}, 20_000)

test("a crash while the model works on an approved plan continues that turn", async () => {
  using fake = provider(() => answer("Plan done"))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const done = await SessionPrompt.shell({ sessionID: session.id, agent: "research", model, command: "true" })
      // The plan tool writes the same kind of record, with its own text.
      const asked = (await Session.messages({ sessionID: session.id })).find((item) => item.info.role === "user")!
      await Session.updatePart({
        ...(asked.parts[0] as MessageV2.TextPart),
        text: "The plan at plan.md has been approved, you can now edit files. Execute the plan",
      })
      const { completed: _, ...time } = done.info.time as MessageV2.Assistant["time"]
      await Session.updateMessage({ ...(done.info as MessageV2.Assistant), time })

      expect(await SessionPrompt.resumeInterrupted()).toEqual([session.id])
      await until("the model call", () => fake.requests.length === 1)
      await until("the turn to end", () => !SessionPrompt.activeController(session.id))
      expect(fake.requests).toHaveLength(1)
    },
  })
}, 20_000)

test("Stop just before a message reaches the queue keeps the message from starting", async () => {
  using fake = provider(() => answer("Nobody asked"))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      const shell = SessionPrompt.shell({ sessionID: session.id, agent: "research", model, command: "sleep 5" })
      await until("the command", () => SessionPrompt.activeCount() === 1)
      using _ = SessionPrompt.testing({
        beforeLoopAdmission: async () => {
          SessionPrompt.cancel(session.id)
          await shell
        },
      })
      const result = await send(session.id, "Second question.").then(
        () => "answered",
        () => "stopped",
      )
      expect(result).toBe("stopped")
      expect(fake.requests).toHaveLength(0)
      expect(SessionPrompt.activeCount()).toBe(0)
    },
  })
}, 20_000)

test.each([
  ["a dead process", true],
  ["nobody", false],
] as const)(
  "a finished tool step, whose turn was held by %s, after a restart",
  async (_, crashed) => {
    using fake = provider(() => answer("Answer"))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const asked = await SessionPrompt.prompt({
          sessionID: session.id,
          model,
          agent: "research",
          noReply: true,
          parts: [{ type: "text", text: "First question." }],
        })
        const now = Date.now()
        const step = Identifier.ascending("message")
        await Session.updateMessage({
          id: step,
          sessionID: session.id,
          role: "assistant",
          parentID: asked.info.id,
          mode: "research",
          agent: "research",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.modelID,
          providerID: model.providerID,
          finish: "tool-calls",
          time: { created: now, completed: now },
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: step,
          sessionID: session.id,
          type: "tool",
          tool: "bash",
          callID: "call_done",
          state: {
            status: "completed",
            input: { command: "true" },
            output: "done",
            title: "true",
            metadata: {},
            time: { start: now, end: now },
          },
        })
        if (crashed) {
          await leaveLease(session)
        }
        expect(await SessionPrompt.resumeInterrupted()).toEqual(crashed ? [session.id] : [])
        if (!crashed) return
        await until("the answer", async () =>
          (await turn(session.id, "First question.")).replies.some((reply) => reply.info.finish === "stop"),
        )
        await until("the turn to end", () => !SessionPrompt.activeController(session.id))
        expect(fake.requests).toHaveLength(1)
      },
    })
  },
  20_000,
)

test.each([
  ["a dead process", true],
  ["nobody", false],
] as const)(
  "a message without a run, whose turn was held by %s, after a restart",
  async (_, crashed) => {
    using fake = provider(() => answer("Answer"))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        await SessionPrompt.prompt({
          sessionID: session.id,
          model,
          agent: "research",
          noReply: true,
          parts: [{ type: "text", text: "First question." }],
        })
        if (crashed) {
          await leaveLease(session)
        }
        expect(await SessionPrompt.resumeInterrupted()).toEqual(crashed ? [session.id] : [])
        if (!crashed) return
        await until("the answer", async () =>
          (await turn(session.id, "First question.")).replies.some((reply) => reply.info.finish === "stop"),
        )
      },
    })
  },
  20_000,
)

test.each([
  ["a dead process", true],
  ["nobody", false],
] as const)(
  "a finished answer without its final check, whose turn was held by %s, after a restart",
  async (_, crashed) => {
    using fake = provider(() => answer("Second answer"))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    // The first check fails, so its result must reach the model.
    await fs.writeFile(path.join(tmp.path, "check.sh"), "#!/bin/sh\necho run >> checks\n[ $(wc -l < checks) -gt 1 ]\n")
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        Bus.subscribe(PermissionNext.Event.Asked, async (event) => {
          await PermissionNext.reply({ requestID: event.properties.id, reply: "once" })
        })
        const session = await Session.create({ workspace: "project" })
        const asked = await SessionPrompt.prompt({
          sessionID: session.id,
          model,
          agent: "research",
          noReply: true,
          parts: [{ type: "text", text: "The result must pass `sh check.sh`." }],
        })
        const now = Date.now()
        const first = Identifier.ascending("message")
        await Session.updateMessage({
          id: first,
          sessionID: session.id,
          role: "assistant",
          parentID: asked.info.id,
          mode: "research",
          agent: "research",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.modelID,
          providerID: model.providerID,
          finish: "stop",
          time: { created: now, completed: now },
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: first,
          sessionID: session.id,
          type: "text",
          text: "First answer",
        })
        if (crashed) {
          await leaveLease(session)
          await RuntimeEvents.begin({ sessionID: session.id, runID: "run_dead", acceptedAt: now, effort: "normal" })
          await Storage.update<{ activeOwner: { pid: number; identity: string } }>(
            ["runtime_event", Instance.project.id, session.id],
            (journal) => {
              journal.activeOwner = { pid: process.pid, identity: "a-dead-process" }
            },
          )
        }
        expect(await SessionPrompt.resumeInterrupted()).toEqual(crashed ? [session.id] : [])
        if (!crashed) return
        await until("the turn to end", () => fake.requests.length && !SessionPrompt.activeController(session.id))
        expect(fake.requests).toHaveLength(1)
        expect(await Bun.file(path.join(tmp.path, "checks")).text()).toBe("run\nrun\n")
        // The turn is over now, so the next restart does not check again.
        expect(await SessionPrompt.resumeInterrupted()).toEqual([])
      },
    })
  },
  20_000,
)

test("Stop ends a running acceptance check", async () => {
  using fake = provider(() => answer("Done."))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await fs.writeFile(path.join(tmp.path, "check.sh"), "#!/bin/sh\ntouch started\nsleep 3\ntouch finished\n")
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      Bus.subscribe(PermissionNext.Event.Asked, async (event) => {
        await PermissionNext.reply({ requestID: event.properties.id, reply: "once" })
      })
      const session = await Session.create({ workspace: "project" })
      const first = send(session.id, "The result must pass `sh check.sh`.").catch(() => undefined)
      await until("the check", () => Bun.file(path.join(tmp.path, "started")).exists())
      const stopped = Date.now()
      SessionPrompt.cancel(session.id)
      await first
      expect(Date.now() - stopped).toBeLessThan(2_500)
      // Longer than the check would still need.
      await Bun.sleep(3_500)
      expect(await Bun.file(path.join(tmp.path, "finished")).exists()).toBe(false)
      // The stopped check is no failure to hand back to the model.
      const messages = await Session.messages({ sessionID: session.id })
      expect(messages.map((message) => message.info.role)).toEqual(["user", "assistant"])
      await until("the turn to end", () => !SessionPrompt.activeController(session.id))
    },
  })
}, 20_000)

test("a message sent while a finished run records its result gets a run of its own", async () => {
  using fake = provider((call) => answer(`Answer ${call}`))
  await using tmp = await tmpdir({ git: true, config: fake.config })
  await Instance.provide({
    directory: tmp.path,
    init,
    fn: async () => {
      const session = await Session.create({ workspace: "project" })
      // Hold the first run between the end of its loop and its recorded result.
      const finish = RuntimeEvents.finish
      const ended = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      using _ = spyOn(RuntimeEvents, "finish").mockImplementationOnce(async (input) => {
        ended.resolve()
        await release.promise
        return finish(input)
      })
      const first = submitRun(session.id, "First question.")
      await ended.promise
      const second = submitRun(session.id, "Second question.")
      await Bun.sleep(200)
      release.resolve()
      expect((await second).runID).not.toBe((await first).runID)
      const { replies } = await turn(session.id, "Second question.")
      expect(replies.map((reply) => reply.info.finish)).toEqual(["stop"])
    },
  })
}, 20_000)

test.each([
  ["whose loop ends", false],
  ["that ends completely", true],
] as const)(
  "a run %s while a message is being admitted does not take the message with it",
  async (_, recorded) => {
    const release = Promise.withResolvers<void>()
    using fake = provider(async (call) => {
      if (call === 1) await release.promise
      return answer(`Answer ${call}`)
    })
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const first = submitRun(session.id, "First question.")
        await until("the first request", () => fake.requests.length === 1)
        // Admission has found the session busy when it looks this message up.
        const messageID = Identifier.ascending("message")
        const get = MessageV2.get
        const lookups: string[] = []
        using _ = spyOn(MessageV2, "get").mockImplementation(
          Object.assign(async (input: Parameters<typeof get>[0]) => {
            if (input.messageID === messageID && !lookups.length) {
              lookups.push(messageID)
              release.resolve()
              await until("the loop to end", () => SessionPrompt.activeCount() === 0)
              if (recorded) await first
              // Let the first run settle in the process, too.
              if (recorded) await Bun.sleep(50)
            }
            return get(input)
          }, get),
        )
        const second = await RuntimeRuns.prompt({
          sessionID: session.id,
          messageID,
          message: "Second question.",
          effort: "normal",
          delegation: false,
          model,
        })
        expect(lookups).toHaveLength(1)
        expect(second.runID).not.toBe((await first).runID)
        await until("the second run", async () => (await RuntimeRuns.get(session.id, second.runID)).completedAt)
        const { replies } = await turn(session.id, "Second question.")
        expect(replies.map((reply) => reply.info.finish)).toEqual(["stop"])
      },
    })
  },
  20_000,
)

test.each([
  ["a crash", false],
  ["Stop", true],
] as const)(
  "after %s during the final check, a restart starts the waiting message only when nobody stopped it",
  async (_, stopped) => {
    using fake = provider((call) => answer(`Answer ${call}`))
    await using tmp = await tmpdir({ git: true, config: fake.config })
    await Instance.provide({
      directory: tmp.path,
      init,
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        // The state a killed process leaves: a live run, a finished answer and a
        // newer message.
        const { run } = await RuntimeRuns.admit({ sessionID: session.id, message: "x", effort: "normal", model })
        const save = (text: string) =>
          SessionPrompt.prompt({
            sessionID: session.id,
            model,
            agent: "research",
            noReply: true,
            parts: [{ type: "text", text }],
          })
        const first = await save("First question.")
        await Session.updateMessage({
          id: Identifier.ascending("message"),
          sessionID: session.id,
          role: "assistant",
          parentID: first.info.id,
          mode: "research",
          agent: "research",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          ...model,
          time: { created: Date.now(), completed: Date.now() },
          finish: "stop",
        })
        await save("Second question.")
        // While the owner lives, nothing is taken from it.
        expect(await SessionPrompt.resumeInterrupted()).toEqual([])
        if (stopped) await RuntimeEvents.requestCancel({ sessionID: session.id, runID: run.runID, source: "user" })
        await Storage.update<{ activeOwner: { pid: number; identity: string } }>(
          ["runtime_event", Instance.project.id, session.id],
          (journal) => {
            journal.activeOwner = { pid: process.pid, identity: "a-dead-process" }
          },
        )

        expect(await SessionPrompt.resumeInterrupted()).toEqual(stopped ? [] : [session.id])
        if (stopped) return
        const replies = await until("the answer", async () => {
          const { replies } = await turn(session.id, "Second question.")
          return replies.some((reply) => reply.info.finish) ? replies : undefined
        })
        expect(replies.map((reply) => reply.info.finish)).toEqual(["stop"])
        expect((await turn(session.id, "First question.")).replies).toHaveLength(1)
      },
    })
  },
  20_000,
)
