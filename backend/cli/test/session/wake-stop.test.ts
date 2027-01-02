import { afterEach, expect, test } from "bun:test"
import { HarnessState } from "../../src/harness/state"
import { Instance } from "../../src/project/instance"
import { UpdateQuiescence } from "../../src/process/update-quiescence"
import { Provider } from "../../src/provider/provider"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { SessionWake } from "../../src/session/wake"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => HarnessState.reset())

const model = { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL }

/** A chat whose first answer waits for `release`, while a worker reports back. */
async function report(
  run: (input: {
    sessionID: string
    requests: () => number
    release: () => void
    turn: Promise<unknown>
  }) => Promise<void>,
) {
  const first = Promise.withResolvers<void>()
  const asked = Promise.withResolvers<void>()
  const count = { requests: 0 }
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-wake",
      object: "chat.completion.chunk",
      created: 1,
      model: STRESS_PROVIDER_MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
    })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      // Title and summary requests carry no tools.
      if ((await request.json()).tools?.length && ++count.requests === 1) {
        asked.resolve()
        await first.promise
      }
      return new Response(
        chunk({ role: "assistant", content: "Noted." }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`${server.url.origin}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: async () => {
        await trustProject()
        await Provider.invalidate()
      },
      fn: async () => {
        const session = await Session.create({ workspace: "project" })
        const turn = SessionPrompt.submit({
          sessionID: session.id,
          model,
          agent: "research",
          delegation: false,
          parts: [{ type: "text", text: "Start." }],
        }).catch(() => undefined)
        await asked.promise
        await run({ sessionID: session.id, requests: () => count.requests, release: first.resolve, turn })
      },
    })
  } finally {
    first.resolve()
    await Instance.disposeAll()
    await server.stop(true)
  }
}

/** Report back, and return when the report is saved and waits for the running turn. */
async function deliver(sessionID: string) {
  const done = SessionWake.deliver({
    sessionID,
    agent: "research",
    model,
    text: "The worker finished.",
    describe: "background task",
  })
  const saved = async () =>
    (await Session.messages({ sessionID })).some((message) =>
      message.parts.some((part) => part.type === "text" && part.text === "The worker finished."),
    )
  while (!(await saved())) await Bun.sleep(5)
  await Bun.sleep(100)
  return { done }
}

test("Stop also ends the wait for the answer to a worker's report", async () => {
  await report(async ({ sessionID, requests, turn }) => {
    const delivered = await deliver(sessionID)
    SessionPrompt.cancel(sessionID)
    await Promise.all([turn, delivered.done])
    expect(requests()).toBe(1)
    expect(SessionStatus.get(sessionID).type).toBe("idle")
  })
})

test("a worker's report is answered when the turn ends by itself", async () => {
  await report(async ({ sessionID, requests, release, turn }) => {
    const delivered = await deliver(sessionID)
    release()
    await Promise.all([turn, delivered.done])
    expect(requests()).toBe(2)
  })
})

test("a report that no turn can answer waits for the person, and the chat says so", async () => {
  await report(async ({ sessionID, requests, release, turn }) => {
    release()
    await turn
    // An update restart closes the app to new turns.
    const open = UpdateQuiescence.begin()
    await SessionWake.deliver({ sessionID, agent: "research", model, text: "The worker stopped.", describe: "worker" })
    open()
    expect(requests()).toBe(1)
    // The message also has an empty text part, in no fixed order.
    const parts = (await Session.messages({ sessionID })).at(-1)!.parts
    const notices = parts.flatMap((part) =>
      part.type === "text" ? (part.metadata?.["openscience.waiting"] ?? []) : [],
    )
    expect(notices).toEqual([expect.stringContaining("has not read")])
  })
})

test("a Stop just before the answer to a report starts also prevents it", async () => {
  await report(async ({ sessionID, requests, release, turn }) => {
    release()
    await turn
    using _ = SessionPrompt.testing({ beforeLoopAdmission: async () => SessionPrompt.cancel(sessionID) })
    await SessionWake.deliver({ sessionID, agent: "research", model, text: "The worker finished.", describe: "worker" })
    expect(requests()).toBe(1)
  })
})
