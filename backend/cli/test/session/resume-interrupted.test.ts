import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "../../src/global"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { closeLostBackgroundTask } from "../../src/tool/task"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => RunPaths.reset())

/** Answers every request with one line. */
function provider() {
  let calls = 0
  const bodies: string[] = []
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-resume",
      object: "chat.completion.chunk",
      created: 1,
      model: STRESS_PROVIDER_MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
    })}\n\n`
  const instance = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls++
      bodies.push(await request.text())
      return new Response(
        chunk({ role: "assistant", content: "Picked the work back up." }, null) +
          chunk({}, "stop") +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { instance, calls: () => calls, bodies: () => bodies }
}

/** A transcript the way a killed process leaves it: the user's prompt, then an
 * assistant message that never completed, its Task call still "running". */
async function interruptedTurn(sessionID: string, directory: string, worker: string, at: number) {
  const user = Identifier.ascending("message")
  await Session.updateMessage({
    id: user,
    sessionID,
    role: "user",
    time: { created: at },
    agent: "research",
    effort: "normal",
    model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    messageID: user,
    sessionID,
    type: "text",
    text: "Train the best churn model you can.",
  })
  const assistant = Identifier.ascending("message")
  await Session.updateMessage({
    id: assistant,
    sessionID,
    role: "assistant",
    parentID: user,
    mode: "research",
    agent: "research",
    path: { cwd: directory, root: directory },
    cost: 0,
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: STRESS_PROVIDER_MODEL,
    providerID: STRESS_PROVIDER_ID,
    time: { created: at + 1 },
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    messageID: assistant,
    sessionID,
    type: "tool",
    tool: "task",
    callID: "call_review",
    state: {
      status: "running",
      input: { description: "Review churn evaluation", prompt: "Review train.py", subagent_type: "ml" },
      title: "Review churn evaluation",
      time: { start: at + 2 },
      metadata: { sessionId: worker },
    },
  })
  return { user, assistant }
}

test("a restart resumes the lead mid-turn, closes its orphaned Task call, and settles the worker it left behind", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        const lead = await Session.create({ workspace: "project" })
        const worker = await Session.create({ parentID: lead.id, title: "Review churn evaluation (@ml subagent)" })
        const turn = await interruptedTurn(lead.id, tmp.path, worker.id, now - 60_000)
        // The worker was mid-request too: an assistant message with nothing in it yet.
        await Session.updateMessage({
          id: Identifier.ascending("message"),
          sessionID: worker.id,
          role: "assistant",
          parentID: "msg_worker_user",
          mode: "ml",
          agent: "ml",
          path: { cwd: tmp.path, root: tmp.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: STRESS_PROVIDER_MODEL,
          providerID: STRESS_PROVIDER_ID,
          time: { created: now - 30_000 },
        })
        // A session that finished long ago is not touched.
        const settled = await Session.create({ workspace: "project" })
        await interruptedTurn(settled.id, tmp.path, worker.id, now - 2 * 24 * 60 * 60_000)
        await Session.update(
          settled.id,
          (draft) => {
            draft.time.updated = now - 2 * 24 * 60 * 60_000
          },
          { touch: false },
        )

        const resumed = await SessionPrompt.resumeInterrupted(now)
        expect(resumed).toEqual([lead.id])

        // The worker's open message is closed with the reason; nobody re-runs it.
        const workerMessages = await Session.messages({ sessionID: worker.id })
        const workerLast = workerMessages.at(-1)!.info
        expect(workerLast.role === "assistant" && workerLast.time.completed).toBe(now)
        expect(workerLast.role === "assistant" && JSON.stringify(workerLast.error)).toContain("server restarted")

        // The lead's loop ran again: the Task call reads as interrupted, and
        // the model answered on top of that.
        await Bun.sleep(50)
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const messages = await Session.messages({ sessionID: lead.id })
          const last = messages.at(-1)!.info
          if (last.role === "assistant" && last.time.completed && last.id !== turn.assistant) break
          await Bun.sleep(50)
        }
        const messages = await Session.messages({ sessionID: lead.id })
        const interrupted = messages.find((message) => message.info.id === turn.assistant)!
        const task = interrupted.parts.find((part) => part.type === "tool")
        expect(task?.type === "tool" && task.state.status).toBe("error")
        expect(task?.type === "tool" && task.state.status === "error" && task.state.error).toContain("interrupted")
        expect(interrupted.info.role === "assistant" && interrupted.info.time.completed).toBeDefined()
        const last = messages.at(-1)!
        expect(last.info.role).toBe("assistant")
        expect(last.info.id).not.toBe(turn.assistant)
        expect(last.parts.some((part) => part.type === "text" && part.text.includes("Picked the work back up"))).toBe(
          true,
        )
        // One model call for the resumed turn (the title request is separate).
        expect(fixture.calls()).toBeGreaterThanOrEqual(1)

        // The old session was left alone.
        const old = await Session.messages({ sessionID: settled.id })
        expect(SessionPrompt.interrupted(old)).toBe(true)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})

test("a message that waited behind the interrupted answer does not hide it: the lead resumes and answers it, a worker is closed", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        const lead = await Session.create({ workspace: "project" })
        const worker = await Session.create({ parentID: lead.id })
        const sessions = [lead, worker]
        const turns = await Promise.all(
          sessions.map((session) => interruptedTurn(session.id, tmp.path, worker.id, now - 60_000)),
        )
        const [waiting] = await Promise.all(
          sessions.map((session) =>
            SessionPrompt.prompt({
              sessionID: session.id,
              agent: "research",
              model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
              noReply: true,
              parts: [{ type: "text", text: "Also report the recall." }],
            }),
          ),
        )

        expect(await SessionPrompt.resumeInterrupted(now)).toEqual([lead.id])
        const closed = (await Session.messages({ sessionID: worker.id })).find(
          (message) => message.info.id === turns[1].assistant,
        )!.info
        expect(closed.role === "assistant" && JSON.stringify(closed.error)).toContain("server restarted")

        const deadline = Date.now() + 10_000
        const answered = async () =>
          (await Session.messages({ sessionID: lead.id })).some(
            (message) =>
              message.info.role === "assistant" &&
              message.info.parentID === waiting.info.id &&
              message.info.finish === "stop",
          )
        while (!(await answered()) && Date.now() < deadline) await Bun.sleep(50)
        expect(await answered()).toBe(true)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})

test("a session that ran with extra sandbox paths is never resumed on its own", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await using extra = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        RunPaths.set({ hide: [extra.path] })
        const lead = await Session.create({ workspace: "project" })
        const worker = await Session.create({ parentID: lead.id })
        await interruptedTurn(lead.id, tmp.path, worker.id, now - 60_000)
        await interruptedTurn(worker.id, tmp.path, worker.id, now - 60_000)
        RunPaths.reset()

        expect(await SessionPrompt.resumeInterrupted(now)).toEqual([])
        await Bun.sleep(200)
        expect(fixture.calls()).toBe(0)
        // Its run may still be alive in another process: nothing is closed either.
        expect(SessionPrompt.interrupted(await Session.messages({ sessionID: lead.id }))).toBe(true)
        expect(SessionPrompt.interrupted(await Session.messages({ sessionID: worker.id }))).toBe(true)

        // Another run has flags too, but perhaps not the ones this session had.
        RunPaths.set({ read: [extra.path] })
        expect(await SessionPrompt.resumeInterrupted(now)).toEqual([])
        await Bun.sleep(200)
        expect(fixture.calls()).toBe(0)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})

test("a run with sandbox paths leaves an interrupted session for a normal process", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await using extra = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        const lead = await Session.create({ workspace: "project" })
        const worker = await Session.create({ parentID: lead.id })
        await interruptedTurn(lead.id, tmp.path, worker.id, now - 60_000)
        await interruptedTurn(worker.id, tmp.path, worker.id, now - 60_000)

        RunPaths.set({ "read-write": [extra.path] })
        expect(await SessionPrompt.resumeInterrupted(now)).toEqual([])
        await Bun.sleep(200)
        expect(fixture.calls()).toBe(0)
        expect(SessionPrompt.interrupted(await Session.messages({ sessionID: worker.id }))).toBe(true)
        RunPaths.reset()

        expect(await SessionPrompt.resumeInterrupted(now)).toEqual([lead.id])
        const deadline = Date.now() + 10_000
        while (fixture.calls() === 0 && Date.now() < deadline) await Bun.sleep(50)
        expect(fixture.calls()).toBeGreaterThan(0)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})

/** A chat whose turn ended after it started a worker in the background. */
async function leadWithBackgroundWorker(directory: string, at: number) {
  const lead = await Session.create({ workspace: "project" })
  const worker = await Session.create({ parentID: lead.id, title: "Review churn evaluation (@ml subagent)" })
  const turn = await interruptedTurn(lead.id, directory, worker.id, at)
  const message = (await Session.messages({ sessionID: lead.id })).at(-1)!
  const call = message.parts.find((part) => part.type === "tool")!
  if (message.info.role !== "assistant" || call.type !== "tool" || call.state.status !== "running") throw new Error()
  await Session.updatePart({
    ...call,
    state: {
      status: "completed",
      input: call.state.input,
      title: "Review churn evaluation",
      output: "The task is working in the background.",
      time: { start: at + 2, end: at + 3 },
      metadata: { sessionId: worker.id, background: true, jobId: worker.id },
    },
  })
  await Session.updateMessage({ ...message.info, finish: "stop", time: { ...message.info.time, completed: at + 4 } })
  return { lead, worker, turn }
}

/** The lease of a session's loop, held by a process that is gone. */
async function deadLease(projectID: string, sessionID: string) {
  const file = SessionPrompt.loopLeasePath(projectID, sessionID)
  expect(file.startsWith(Global.Path.data)).toBe(true)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const gone = Bun.spawnSync(["true"]).pid
  await fs.writeFile(file, JSON.stringify({ pid: gone, token: crypto.randomUUID(), created: Date.now() }))
}

for (const between of [false, true]) {
  test(`a restart tells the chat that its background worker stopped ${between ? "between two steps" : "in an answer"}`, async () => {
    const fixture = provider()
    try {
      await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
      await Instance.provide({
        directory: tmp.path,
        init: trustProject,
        fn: async () => {
          const now = Date.now()
          const { lead, worker } = await leadWithBackgroundWorker(tmp.path, now - 60_000)
          await interruptedTurn(worker.id, tmp.path, worker.id, now - 50_000)
          if (between) {
            const step = (await Session.messages({ sessionID: worker.id })).at(-1)!.info
            if (step.role !== "assistant") throw new Error()
            await Session.updateMessage({ ...step, finish: "tool-calls", time: { ...step.time, completed: now } })
            await deadLease(lead.projectID, worker.id)
          }

          expect(await SessionPrompt.resumeInterrupted(now)).toEqual([])

          const users = async () =>
            (await Session.messages({ sessionID: lead.id })).filter((message) => message.info.role === "user")
          for (let n = 0; n < 200 && (await users()).length < 2; n++) await Bun.sleep(25)
          const report = await users()
          expect(report).toHaveLength(2)
          expect(JSON.stringify(report[1].parts)).toContain("will not report")
          expect(JSON.stringify(report[1].parts)).toContain(worker.id)
          // The message has a second, empty text part: the chat shows one line.
          const notices = report[1].parts.flatMap((part) =>
            part.type === "text" && part.metadata?.["openscience.waiting"]
              ? [part.metadata["openscience.waiting"]]
              : [],
          )
          expect(notices).toHaveLength(1)
          expect(notices[0]).toContain("stopped when OpenScience closed")
          const messages = await Session.messages({ sessionID: lead.id })
          // The card shows a stop, as it does when the person stops the worker.
          const card = messages.flatMap((message) => message.parts).find((part) => part.type === "tool")
          expect(card?.type === "tool" && card.state.status === "completed" && card.state.metadata).toMatchObject({
            background: true,
            outcome: "partial",
            stopReason: "cancelled",
          })

          // It waits for the person: no model call, and a later restart adds nothing.
          // Not even after a second crash, with a dead turn of the chat on record.
          await deadLease(lead.projectID, lead.id)
          await SessionPrompt.resumeInterrupted(now)
          await Bun.sleep(300)
          expect(fixture.calls()).toBe(0)
          expect(await users()).toHaveLength(2)

          // The next message of the person gives the report to the agent.
          await SessionPrompt.prompt({
            sessionID: lead.id,
            agent: "research",
            model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
            delegation: false,
            parts: [{ type: "text", text: "continue" }],
          })
          expect(fixture.bodies().some((body) => body.includes("will not report") && body.includes("continue"))).toBe(
            true,
          )
        },
      })
    } finally {
      fixture.instance.stop(true)
    }
  })
}

test("two lost workers report in the order in which they started", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        const { lead, worker } = await leadWithBackgroundWorker(tmp.path, now - 60_000)
        const second = await Session.create({ parentID: lead.id, title: "Second worker (@ml subagent)" })
        const call = (await Session.messages({ sessionID: lead.id }))
          .flatMap((message) => message.parts)
          .find((part) => part.type === "tool")
        if (call?.type !== "tool" || call.state.status !== "completed") throw new Error()
        await Session.updatePart({
          ...call,
          id: Identifier.ascending("part"),
          callID: "call_second",
          state: { ...call.state, metadata: { sessionId: second.id, background: true, jobId: second.id } },
        })
        await interruptedTurn(worker.id, tmp.path, worker.id, now - 50_000)
        await interruptedTurn(second.id, tmp.path, second.id, now - 40_000)

        await SessionPrompt.resumeInterrupted(now)
        const reports = async () =>
          (await Session.messages({ sessionID: lead.id })).slice(2).map((message) => JSON.stringify(message.parts))
        for (let n = 0; n < 200 && (await reports()).length < 2; n++) await Bun.sleep(25)
        const saved = await reports()
        expect(saved).toHaveLength(2)
        expect(saved[0]).toContain(worker.id)
        expect(saved[1]).toContain(second.id)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})

test("a second crash before the report is saved does not lose it", async () => {
  const fixture = provider()
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${fixture.instance.url.origin}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: trustProject,
      fn: async () => {
        const now = Date.now()
        const { lead, worker } = await leadWithBackgroundWorker(tmp.path, now - 60_000)
        await interruptedTurn(worker.id, tmp.path, worker.id, now - 50_000)
        const answer = (await Session.messages({ sessionID: worker.id })).at(-1)!.info
        if (answer.role !== "assistant") throw new Error()
        // The first restart closed the worker's answer and its card. The report waited
        // for the chat's own turn, and the process died before that ended.
        await Session.updateMessage({ ...answer, finish: "stop", time: { ...answer.time, completed: now } })
        await deadLease(lead.projectID, worker.id)
        expect(await closeLostBackgroundTask(worker)).toBeDefined()

        const reports = async () =>
          (await Session.messages({ sessionID: lead.id })).filter((message) =>
            JSON.stringify(message.parts).includes("will not report"),
          ).length
        await SessionPrompt.resumeInterrupted(now)
        for (let n = 0; n < 200 && !(await reports()); n++) await Bun.sleep(25)
        expect(await reports()).toBe(1)

        // Saved once, it does not come again.
        await Bun.sleep(100)
        await SessionPrompt.resumeInterrupted(now)
        await Bun.sleep(300)
        expect(await reports()).toBe(1)
        expect(fixture.calls()).toBe(0)
      },
    })
  } finally {
    fixture.instance.stop(true)
  }
})
