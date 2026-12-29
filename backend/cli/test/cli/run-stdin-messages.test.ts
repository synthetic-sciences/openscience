import { afterEach, expect, test } from "bun:test"
import { createOpenScienceClient } from "@synsci/sdk/v2"
import { execute, session, type RunInput } from "../../src/cli/cmd/run"
import { RunEvents } from "../../src/cli/run-events"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { Server } from "../../src/server/server"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

const servers: Bun.Server<unknown>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

/** A model that answers each request with the text `reply` returns. */
function provider(reply: (prompt: string, turn: number) => string | Promise<string>) {
  const requests: string[] = []
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chat",
      object: "chat.completion.chunk",
      created: 1,
      model: STRESS_PROVIDER_MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } } : {}),
    })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { messages?: unknown; tools?: unknown[] }
      const prompt = JSON.stringify(body.messages)
      const text = body.tools?.length ? await reply(prompt, requests.push(prompt)) : "Title"
      return new Response(chunk({ role: "assistant", content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  servers.push(server)
  return { requests, baseURL: `http://127.0.0.1:${server.port}/v1` }
}

/** Run with a pipe that the test writes to; `seen` gets each JSON event at once. */
async function run(
  model: ReturnType<typeof provider>,
  input: Partial<RunInput>,
  seen: (event: RunEvents.Event, write: (line: string) => void) => void,
  /** Runs before the run gets the answer to one of its own requests. */
  answered?: (path: string, write: (line: string) => void) => Promise<void>,
) {
  await using tmp = await tmpdir({ git: true, config: stressProviderConfig(model.baseURL) })
  const pipe = new TransformStream<Uint8Array, Uint8Array>()
  const writer = pipe.writable.getWriter()
  const write = (line: string) => void writer.write(new TextEncoder().encode(line)).catch(() => undefined)
  const events: RunEvents.Event[] = []
  const code = await Instance.provide({
    directory: tmp.path,
    init: async () => {
      await trustProject()
      await Provider.invalidate()
    },
    fn: async () => {
      const sdk = createOpenScienceClient({
        baseUrl: "http://openscience.internal",
        fetch: Object.assign(
          async (...args: Parameters<typeof fetch>) => {
            const request = new Request(...args)
            const response = await Server.internalFetch()(request)
            await answered?.(new URL(request.url).pathname, write)
            return response
          },
          { preconnect: fetch.preconnect },
        ),
        directory: tmp.path,
      })
      return execute({
        sdk,
        sessionID: (await session(sdk, { message: "FIRST-REQUEST" }))!,
        message: "FIRST-REQUEST",
        files: [],
        model: `${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_MODEL}`,
        effort: "normal",
        bare: false,
        format: "json",
        policy: "deny",
        messages: pipe.readable,
        stdout: {
          write(text: string) {
            for (const line of text.split("\n").filter(Boolean)) {
              const event = RunEvents.Event.parse(JSON.parse(line))
              events.push(event)
              seen(event, write)
            }
          },
        },
        ...input,
      })
    },
  })
  return { code, events, messages: events.filter((event) => event.type === "message") }
}

const line = (id: string, message: string) => JSON.stringify({ id, message }) + "\n"

test("a message that arrives while the agent works is accepted and read in the same run", async () => {
  const accepted = Promise.withResolvers<void>()
  const model = provider(async (_, turn) => {
    if (turn === 1) await accepted.promise
    return turn === 1 ? "FIRST-ANSWER" : "SECOND-ANSWER"
  })
  const result = await run(model, {}, (event, write) => {
    // In two pieces, as a pipe can deliver it.
    if (event.type === "user") {
      write(line("m1", "USE-THE-NEW-FILE").slice(0, 12))
      write(line("m1", "USE-THE-NEW-FILE").slice(12))
    }
    if (event.type === "message") accepted.resolve()
  })
  expect(result.code).toBe(0)
  expect(result.messages).toEqual([expect.objectContaining({ id: "m1", status: "accepted" })])
  expect(model.requests).toHaveLength(2)
  expect(model.requests[0]).not.toContain("USE-THE-NEW-FILE")
  expect(model.requests[1]).toContain("USE-THE-NEW-FILE")
  expect(result.events.filter((event) => event.type === "text").at(-1)).toMatchObject({
    part: { text: "SECOND-ANSWER" },
  })
  expect(result.events.at(-1)).toMatchObject({ type: "done", status: "completed" })
}, 30_000)

test("a message at the very end is answered when it was accepted, else it is reported as too late", async () => {
  for (const at of ["text", "step_finish"] as const) {
    const model = provider((prompt) => (prompt.includes("ONE-MORE") ? "SECOND-ANSWER" : "FIRST-ANSWER"))
    const once = { sent: false }
    const result = await run(model, {}, (event, write) => {
      if (event.type !== at || once.sent) return
      once.sent = true
      write(line("m1", "ONE-MORE"))
    })
    expect(result.code).toBe(0)
    expect(result.messages).toHaveLength(1)
    const status = result.messages[0]!.status
    expect(["accepted", "too_late"]).toContain(status)
    expect(model.requests.some((request) => request.includes("ONE-MORE"))).toBe(status === "accepted")
    expect(result.events.at(-1)!.type).toBe("done")
  }
}, 60_000)

test("two messages in one step are answered together, and the run ends at once", async () => {
  const both = Promise.withResolvers<void>()
  const model = provider(async (_, turn) => {
    if (turn === 1) await both.promise
    return `ANSWER-${turn}`
  })
  const count = { accepted: 0 }
  const result = await run(model, {}, (event, write) => {
    if (event.type === "user") write(line("m1", "MESSAGE-ONE") + line("m2", "MESSAGE-TWO"))
    if (event.type === "message" && ++count.accepted === 2) both.resolve()
  })
  expect(model.requests).toHaveLength(2)
  expect(model.requests[1]).toContain("MESSAGE-ONE")
  expect(model.requests[1]).toContain("MESSAGE-TWO")
  const last = result.events.findLast((event) => event.type === "text")!
  expect(result.events.at(-1)!.timestamp - last.timestamp).toBeLessThan(5_000)
}, 30_000)

test("a message that is accepted while the run looks for open requests is answered", async () => {
  const accepted = Promise.withResolvers<void>()
  const state = { answers: 0, sent: false }
  const model = provider((prompt) => (prompt.includes("ONE-MORE") ? "SECOND-ANSWER" : "FIRST-ANSWER"))
  const result = await run(
    model,
    {},
    (event) => {
      if (event.type === "text") state.answers++
      if (event.type === "message") accepted.resolve()
    },
    async (path, write) => {
      if (!path.endsWith("/message") || !state.answers || state.sent) return
      state.sent = true
      write(line("m1", "ONE-MORE"))
      await accepted.promise
    },
  )
  expect(state.sent).toBe(true)
  expect(result.messages[0]).toMatchObject({ status: "accepted" })
  expect(model.requests.at(-1)).toContain("ONE-MORE")
  expect(result.events.findLast((event) => event.type === "text")).toMatchObject({ part: { text: "SECOND-ANSWER" } })
}, 30_000)

test("a run that never starts reports its waiting message as too late, before done", async () => {
  const model = provider(() => "NEVER")
  const result = await run(model, { command: "no-such-command" }, (event, write) => {
    if (event.type === "user") write(line("m1", "HELLO"))
  })
  expect(result.code).toBe(2)
  expect(result.messages).toEqual([expect.objectContaining({ id: "m1", status: "too_late" })])
  expect(result.events.at(-1)!.type).toBe("done")
  expect(model.requests).toHaveLength(0)
}, 30_000)

test("a line that is not a message is reported and does not stop the run", async () => {
  const handled = Promise.withResolvers<void>()
  const model = provider(async () => {
    await handled.promise
    return "ANSWER"
  })
  const count = { failed: 0 }
  const result = await run(model, {}, (event, write) => {
    if (event.type === "user") write('not json\n\n{"id":"m2","message":"  "}\n')
    if (event.type === "message" && ++count.failed === 2) handled.resolve()
  })
  expect(result.code).toBe(0)
  expect(result.messages.map((event) => event.status)).toEqual(["failed", "failed"])
  expect(result.messages[1]!.id).toBe("m2")
  expect(model.requests).toHaveLength(1)
}, 30_000)
