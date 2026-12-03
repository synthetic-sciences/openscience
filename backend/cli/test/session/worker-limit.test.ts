import { describe, expect, test } from "bun:test"
import { APICallError } from "ai"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageV2 } from "../../src/session/message-v2"
import { RouteState } from "../../src/session/route-state"
import { WorkerRecord } from "../../src/session/worker-record"
import { WorkerLimit } from "../../src/session/worker-limit"
import { Storage } from "../../src/storage/storage"
import { managedOpenRouterBaseURL } from "../../src/openscience/synced-env-policy"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

const HOUR = 60 * 60_000

function apiError(statusCode: number, input: { body?: string; headers?: Record<string, string>; url?: string } = {}) {
  return MessageV2.fromError(
    new APICallError({
      message: `HTTP ${statusCode}`,
      url: input.url ?? "https://api.example.test/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
      responseHeaders: input.headers,
      responseBody: input.body,
      isRetryable: statusCode === 429 || statusCode >= 500,
    }),
    { providerID: "test" },
  )
}

describe("WorkerLimit.classify", () => {
  const now = 1_000_000

  test("a 429 on a subscription route limits the account until the recorded reset", () => {
    expect(WorkerLimit.classify(apiError(429), "chatgpt", now, { resetAt: now + 5 * HOUR })).toMatchObject({
      key: "account",
      until: now + 5 * HOUR,
    })
    // No usage recorded: retry-after, else an hour.
    expect(
      WorkerLimit.classify(apiError(429, { headers: { "retry-after": "120" } }), "subscription", now),
    ).toMatchObject({
      key: "account",
      until: now + 120_000,
    })
    expect(WorkerLimit.classify(apiError(429), "chatgpt", now)).toMatchObject({ key: "account", until: now + HOUR })
    // A reset already in the past is ignored.
    expect(WorkerLimit.classify(apiError(429), "chatgpt", now, { resetAt: now - 1 })).toMatchObject({
      until: now + HOUR,
    })
  })

  test("a usage-limit 403 on a subscription route limits the account", () => {
    const error = apiError(403, { body: JSON.stringify({ error: { type: "usage_limit_reached" } }) })
    expect(WorkerLimit.classify(error, "chatgpt", now)).toMatchObject({ key: "account" })
    expect(WorkerLimit.classify(apiError(403, { body: "forbidden" }), "chatgpt", now)).toBeUndefined()
  })

  test("a Wallet wait or a managed 402 limits the Wallet for ten minutes", () => {
    const wait = apiError(402, {
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      body: JSON.stringify({
        error: "insufficient_balance",
        recovery: { kind: "inflight_holds", retryable: true, action: "retry_after_inflight_requests" },
      }),
    })
    expect(WorkerLimit.classify(wait, "managed", now)).toEqual({
      key: "wallet",
      until: now + 10 * 60_000,
      reason: expect.any(String),
    })
    expect(WorkerLimit.classify(apiError(402, { body: "{}" }), "managed", now)).toMatchObject({ key: "wallet" })
  })

  test("a Wallet stop names no time, since it lifts when funds or the workspace limit change", () => {
    const wallet = WorkerLimit.classify(apiError(402, { body: "{}" }), "managed", now)!
    expect(WorkerLimit.message(wallet)).toBe("Worker stopped: Wallet empty or workspace limit reached.")
    const account = WorkerLimit.classify(apiError(429), "chatgpt", now)!
    expect(WorkerLimit.message(account)).toMatch(/^Worker stopped: subscription usage limit reached until .+\.$/)
  })

  test("another 429 limits the model only when retry-after outlasts the worker's deadline", () => {
    const error = apiError(429, { headers: { "retry-after": "600" } })
    expect(WorkerLimit.classify(error, "byok", now, { deadline: now + 60_000 })).toMatchObject({
      key: "model",
      until: now + 600_000,
    })
    expect(WorkerLimit.classify(error, "byok", now, { deadline: now + HOUR })).toBeUndefined()
    expect(WorkerLimit.classify(apiError(429), "byok", now, { deadline: now + 1 })).toBeUndefined()
  })

  test("without a recorded reset, a usage-limit body's reset is used before the hour", () => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 900 } })
    expect(WorkerLimit.classify(apiError(429, { body }), "chatgpt", now)).toMatchObject({ until: now + 900_000 })
    const at = JSON.stringify({ error: { type: "usage_limit_reached", resets_at: (now + 2 * HOUR) / 1000 } })
    expect(WorkerLimit.classify(apiError(429, { body: at }), "chatgpt", now)).toMatchObject({ until: now + 2 * HOUR })
    // retry-after still wins over the body.
    expect(
      WorkerLimit.classify(apiError(429, { body, headers: { "retry-after": "60" } }), "chatgpt", now),
    ).toMatchObject({ until: now + 60_000 })
  })

  test("a managed 429 is never a model cooldown", () => {
    const error = apiError(429, { headers: { "retry-after": "600" } })
    expect(WorkerLimit.classify(error, "managed", now, { deadline: now + 60_000 })).toBeUndefined()
  })

  test("the stop time names the day when it is not today", () => {
    const today = new Date(2026, 11, 2, 9, 0).getTime()
    expect(WorkerLimit.clock(new Date(2026, 11, 2, 14, 30).getTime(), today)).toBe("14:30")
    expect(WorkerLimit.clock(new Date(2026, 11, 9, 14, 30).getTime(), today)).toBe("Dec 9 14:30")
  })

  test("overload and server errors are not limits", () => {
    expect(WorkerLimit.classify(apiError(529), "chatgpt", now)).toBeUndefined()
    expect(WorkerLimit.classify(apiError(500), "managed", now)).toBeUndefined()
  })
})

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-limit",
    object: "chat.completion.chunk",
    created: 1,
    model: STRESS_PROVIDER_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } : {}),
  })}\n\n`
}
const sse = (body: string) =>
  new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const answer = () => sse(`${chunk({ role: "assistant", content: "DONE." })}${chunk({}, "stop")}`)
const title = () => sse(`${chunk({ role: "assistant", content: "Title" })}${chunk({}, "stop")}`)
const failure = (
  status: number,
  body: unknown = { error: { message: "limit", type: "rate_limit" } },
  headers: Record<string, string> = {},
) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
const quickRetry = { "retry-after-ms": "5" }

const ACCOUNT = RouteState.accountKey(STRESS_PROVIDER_ID, "default")

type Handler = (text: string) => Response | Promise<Response>

async function withServer(handler: Handler, fn: () => Promise<void>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { tools?: unknown[]; messages?: unknown }
      // Only agent turns offer tools; title and summary requests get text.
      if (!body.tools?.length) return title()
      return handler(JSON.stringify(body.messages))
    },
  })
  try {
    await using tmp = await tmpdir({ git: true, config: stressProviderConfig(`http://127.0.0.1:${server.port}/v1`) })
    await Instance.provide({
      directory: tmp.path,
      init: async () => {
        await trustProject()
        await Provider.invalidate()
      },
      fn: async () => {
        // Cooldowns are global; start each case without one.
        await RouteState.clear(ACCOUNT)
        await RouteState.clear(RouteState.WALLET)
        await fn()
      },
    })
  } finally {
    server.stop(true)
  }
}

async function worker(root: string, route: WorkerRecord.Stretch["entry"]["route"] | undefined) {
  const session = await Session.create({ parentID: root, title: "worker" })
  if (route)
    await WorkerRecord.start({
      sessionID: session.id,
      rootSessionID: root,
      role: "deep",
      listRole: "deep",
      skipped: [],
      stretch: {
        entry: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL, route },
        startedAt: Date.now(),
        reason: "first in list",
      },
    })
  return session.id
}

const run = (sessionID: string, text: string) =>
  SessionPrompt.prompt({
    sessionID,
    model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
    agent: "research",
    delegation: false,
    parts: [{ type: "text", text }],
  })

async function assistant(sessionID: string) {
  const messages = await Session.messages({ sessionID })
  return messages.findLast((message) => message.info.role === "assistant")!.info as MessageV2.Assistant
}

describe("list workers at a route limit", () => {
  test("processor keeps retrying a 429 for a worker started without lists", async () => {
    let calls = 0
    await withServer(
      () => (++calls === 1 ? failure(429, undefined, quickRetry) : answer()),
      async () => {
        const root = await Session.create({ title: "root" })
        const child = await worker(root.id, undefined)
        await run(child, "Answer me.")
        expect(calls).toBe(2)
        const info = await assistant(child)
        expect(info.error).toBeUndefined()
        expect(info.finish).toBe("stop")
        expect(await RouteState.cooling(ACCOUNT)).toBeUndefined()
      },
    )
  }, 60_000)

  test("a ChatGPT 429 stops a list worker at once and cools the account", async () => {
    let calls = 0
    await withServer(
      () => (++calls === 1 ? failure(429) : answer()),
      async () => {
        const root = await Session.create({ title: "root" })
        const child = await worker(root.id, "chatgpt")
        await run(child, "Answer me.")
        expect(calls).toBe(1)
        const info = await assistant(child)
        expect(MessageV2.APIError.isInstance(info.error)).toBe(true)
        const error = info.error as MessageV2.APIError
        expect(error.data.metadata?.code).toBe("route_limit")
        expect(error.data.isRetryable).toBe(false)
        expect(error.data.message).toMatch(/^Worker stopped: .+ until .+\.$/)
        expect(await RouteState.cooling(ACCOUNT)).toBeDefined()
        expect(WorkerRecord.current((await WorkerRecord.read(child))!).stopReason).toBe("route_limit")
      },
    )
  }, 60_000)

  test("sibling workers on the same account stop on the first usage limit", async () => {
    let calls = 0
    let releaseB!: () => void
    const arrivedB = Promise.withResolvers<void>()
    await withServer(
      async (text) => {
        calls++
        if (text.includes("WORKER_B")) {
          arrivedB.resolve()
          // B's request hangs until it is aborted or the test ends.
          await new Promise<void>((resolve) => (releaseB = resolve))
          return answer()
        }
        await arrivedB.promise
        return failure(429)
      },
      async () => {
        const root = await Session.create({ title: "root" })
        const a = await worker(root.id, "chatgpt")
        const b = await worker(root.id, "chatgpt")
        const bRun = run(b, "WORKER_B task")
        await run(a, "WORKER_A task")
        // Fail rather than hang if B is never stopped.
        const guard = setTimeout(() => releaseB?.(), 10_000)
        await bRun
        clearTimeout(guard)
        expect(calls).toBe(2)
        for (const id of [a, b]) {
          const error = (await assistant(id)).error as MessageV2.APIError
          expect(error?.data?.metadata?.code).toBe("route_limit")
          expect(WorkerRecord.current((await WorkerRecord.read(id))!).stopReason).toBe("route_limit")
        }
        const rows = await Storage.list(["route_cooldown", "global"])
        expect(rows.filter((key) => key.at(-1)!.includes("stress"))).toHaveLength(1)
      },
    )
  }, 60_000)

  test("an empty Wallet stops a list worker instead of waiting", async () => {
    let calls = 0
    await withServer(
      () => {
        calls++
        return failure(402, {
          error: "insufficient_balance",
          recovery: { kind: "inflight_holds", retryable: true, action: "retry_after_inflight_requests" },
        })
      },
      async () => {
        const root = await Session.create({ title: "root" })
        const child = await worker(root.id, "managed")
        const started = Date.now()
        await run(child, "Answer me.")
        expect(Date.now() - started).toBeLessThan(10_000)
        expect(calls).toBe(1)
        const error = (await assistant(child)).error as MessageV2.APIError
        expect(error.data.metadata?.code).toBe("route_limit")
        expect(await RouteState.cooling(RouteState.WALLET)).toBeDefined()
      },
    )
  }, 60_000)

  test("overload 529 is still retried for a list worker", async () => {
    let calls = 0
    await withServer(
      () =>
        ++calls === 1
          ? failure(529, { error: { message: "Overloaded", type: "overloaded_error" } }, quickRetry)
          : answer(),
      async () => {
        const root = await Session.create({ title: "root" })
        const child = await worker(root.id, "chatgpt")
        await run(child, "Answer me.")
        expect(calls).toBe(2)
        const info = await assistant(child)
        expect(info.error).toBeUndefined()
        expect(await RouteState.cooling(ACCOUNT)).toBeUndefined()
      },
    )
  }, 60_000)
})

describe("WorkerLimit.detect", () => {
  test("usage below 100% does not stretch a 429 to a far-off window reset", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const providerID = `limit-${crypto.randomUUID()}`
        const account = RouteState.accountKey(providerID, "default")
        const weekly = Date.now() + 5 * 24 * HOUR
        await RouteState.recordUsage(account, {
          windows: [
            { name: "primary", usedPercent: 40, windowMinutes: 300, resetAt: Date.now() + 2 * HOUR },
            { name: "secondary", usedPercent: 90, windowMinutes: 10080, resetAt: weekly },
          ],
          credits: { has: false, unlimited: false, balance: 0 },
        })
        const start = (sessionID: string) =>
          WorkerRecord.start({
            sessionID,
            rootSessionID: "root",
            role: "deep",
            listRole: "deep",
            skipped: [],
            stretch: {
              entry: { providerID, modelID: "m", route: "chatgpt" },
              startedAt: Date.now(),
              reason: "first in list",
            },
          })
        const info = await start("a")
        const before = Date.now()
        const limit = await WorkerLimit.detect({ sessionID: "a", info, error: apiError(429) })
        expect(limit?.until).toBeGreaterThanOrEqual(before + HOUR)
        expect(limit!.until).toBeLessThan(before + HOUR + 60_000)
        expect((await RouteState.cooling(account))!.until).toBe(limit!.until)

        await RouteState.clear(account)
        const second = await start("b")
        const retried = await WorkerLimit.detect({
          sessionID: "b",
          info: second,
          error: apiError(429, { headers: { "retry-after": "300" } }),
        })
        expect(retried!.until).toBeLessThan(Date.now() + 300_000 + 1_000)
        expect((await RouteState.cooling(account))!.until).toBe(retried!.until)
        await RouteState.clear(account)
      },
    })
  })

  test("a window at 100% sets the cooldown to its reset", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const providerID = `limit-${crypto.randomUUID()}`
        const account = RouteState.accountKey(providerID, "default")
        const reset = Date.now() + 3 * HOUR
        await RouteState.recordUsage(account, {
          windows: [
            { name: "primary", usedPercent: 100, windowMinutes: 300, resetAt: reset },
            { name: "secondary", usedPercent: 50, windowMinutes: 10080, resetAt: Date.now() + 5 * 24 * HOUR },
          ],
          credits: { has: false, unlimited: false, balance: 0 },
        })
        const info = await WorkerRecord.start({
          sessionID: "c",
          rootSessionID: "root",
          role: "deep",
          listRole: "deep",
          skipped: [],
          stretch: { entry: { providerID, modelID: "m", route: "chatgpt" }, startedAt: Date.now(), reason: "first" },
        })
        expect((await WorkerLimit.detect({ sessionID: "c", info, error: apiError(429) }))!.until).toBe(reset)
        await RouteState.clear(account)
      },
    })
  })

  test("a sibling stopped from another project is marked in its own project so it can resume", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const info = await WorkerRecord.start({
          sessionID: "sibling",
          rootSessionID: "root",
          role: "deep",
          listRole: "deep",
          skipped: [],
          stretch: {
            entry: { providerID: "p", modelID: "m", route: "chatgpt" },
            startedAt: Date.now(),
            reason: "first",
          },
        })
        const limit: WorkerLimit.Limit = { key: "account", until: Date.now() + HOUR, reason: "ChatGPT usage limit" }
        const controller = new AbortController()
        // The stopping worker ran in another project: it could only abort this one, not write its record.
        controller.abort(new WorkerLimit.StopError(limit))
        expect(
          await WorkerLimit.detect({ sessionID: "sibling", info, error: apiError(429), stopped: controller.signal }),
        ).toEqual(limit)
        expect(WorkerRecord.current((await WorkerRecord.read("sibling"))!).stopReason).toBe("route_limit")
      },
    })
  })
})
