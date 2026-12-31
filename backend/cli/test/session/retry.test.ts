import { managedOpenRouterBaseURL } from "../../src/openscience/synced-env-policy"
import { describe, expect, spyOn, test } from "bun:test"
import { APICallError } from "ai"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { NamedError } from "@synsci/util/error"
import { SessionProcessor } from "../../src/session/processor"
import { Provider } from "../../src/provider/provider"

function apiError(headers?: Record<string, string>): MessageV2.APIError {
  return new MessageV2.APIError({
    message: "boom",
    isRetryable: true,
    responseHeaders: headers,
  }).toObject() as MessageV2.APIError
}

function wrap(message: unknown) {
  return new NamedError.Unknown({ message: String(message) }).toObject()
}

describe("session.retry.delay", () => {
  const centered = () => 0.5

  test("doubles from two seconds and caps a computed wait at one minute", () => {
    const error = apiError()
    const delays = Array.from({ length: 10 }, (_, index) => SessionRetry.delay(index + 1, error, centered))
    expect(delays).toStrictEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000])
    expect(SessionRetry.delay(3, undefined, centered)).toBe(8000)
    expect(SessionRetry.delay(3, apiError({ "content-type": "application/json" }), centered)).toBe(8000)
  })

  test("spreads each computed wait by ±25% so clients do not retry in lockstep", () => {
    expect(SessionRetry.delay(1, apiError(), () => 0)).toBe(1500)
    expect(SessionRetry.delay(1, apiError(), () => 1)).toBe(2500)
    expect(SessionRetry.delay(6, apiError(), () => 1)).toBe(60000)
    const sampled = new Set(Array.from({ length: 50 }, () => SessionRetry.delay(2, apiError())))
    for (const value of sampled) {
      expect(value).toBeGreaterThanOrEqual(3000)
      expect(value).toBeLessThanOrEqual(5000)
    }
    expect(sampled.size).toBeGreaterThan(1)
  })

  test("prefers retry-after-ms when shorter than exponential", () => {
    const error = apiError({ "retry-after-ms": "1500" })
    expect(SessionRetry.delay(4, error)).toBe(1500)
  })

  test("uses retry-after seconds when reasonable", () => {
    const error = apiError({ "retry-after": "30" })
    expect(SessionRetry.delay(3, error)).toBe(30000)
  })

  test("accepts http-date retry-after values", () => {
    const date = new Date(Date.now() + 20000).toUTCString()
    const error = apiError({ "retry-after": date })
    const d = SessionRetry.delay(1, error)
    expect(d).toBeGreaterThanOrEqual(19000)
    expect(d).toBeLessThanOrEqual(20000)
  })

  test("ignores invalid retry hints", () => {
    const error = apiError({ "retry-after": "not-a-number" })
    expect(SessionRetry.delay(1, error, centered)).toBe(2000)
  })

  test("ignores malformed date retry hints", () => {
    const error = apiError({ "retry-after": "Invalid Date String" })
    expect(SessionRetry.delay(1, error, centered)).toBe(2000)
  })

  test("ignores past date retry hints", () => {
    const pastDate = new Date(Date.now() - 5000).toUTCString()
    const error = apiError({ "retry-after": pastDate })
    expect(SessionRetry.delay(1, error, centered)).toBe(2000)
  })

  test("uses retry-after values even when exceeding 10 minutes with headers", () => {
    const error = apiError({ "retry-after": "50" })
    expect(SessionRetry.delay(1, error)).toBe(50000)

    const longError = apiError({ "retry-after-ms": "700000" })
    expect(SessionRetry.delay(1, longError)).toBe(700000)
  })

  test("sleep caps delay to max 32-bit signed integer to avoid TimeoutOverflowWarning", async () => {
    const controller = new AbortController()

    const warnings: string[] = []
    const originalWarn = process.emitWarning
    process.emitWarning = (warning: string | Error) => {
      warnings.push(typeof warning === "string" ? warning : warning.message)
    }

    const promise = SessionRetry.sleep(2_560_914_000, controller.signal)
    controller.abort()

    try {
      await promise
    } catch {}

    process.emitWarning = originalWarn
    expect(warnings.some((w) => w.includes("TimeoutOverflowWarning"))).toBe(false)
  })

  test("sleep rejects an already-stopped turn without waiting for Retry-After", async () => {
    const controller = new AbortController()
    controller.abort()
    const listener = spyOn(controller.signal, "addEventListener")
    try {
      const result = await Promise.race([
        SessionRetry.sleep(100, controller.signal).then(
          () => "completed",
          (error: unknown) => error,
        ),
        Bun.sleep(30).then(() => "still waiting"),
      ])
      expect(result).toBeInstanceOf(DOMException)
      expect(result).toMatchObject({ name: "AbortError" })
      expect(listener).not.toHaveBeenCalled()
    } finally {
      listener.mockRestore()
    }
  })

  test("sleep removes its abort listener after normal completion", async () => {
    const controller = new AbortController()
    const added = spyOn(controller.signal, "addEventListener")
    const removed = spyOn(controller.signal, "removeEventListener")
    try {
      await SessionRetry.sleep(1, controller.signal)
      expect(added).toHaveBeenCalledTimes(1)
      expect(removed).toHaveBeenCalledWith("abort", added.mock.calls[0][1])
      controller.abort()
    } finally {
      added.mockRestore()
      removed.mockRestore()
    }
  })

  test("sleep clears its pending timer when Stop interrupts backoff", async () => {
    const controller = new AbortController()
    const started = spyOn(globalThis, "setTimeout")
    const cleared = spyOn(globalThis, "clearTimeout")
    try {
      const pending = SessionRetry.sleep(10_000, controller.signal)
      // Other work in the process clears timers of its own at any moment.
      const timer = started.mock.results.at(-1)!.value
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
      expect(cleared.mock.calls.filter(([id]) => id === timer)).toHaveLength(1)
    } finally {
      started.mockRestore()
      cleared.mockRestore()
    }
  })
})

describe("session.retry.retryable", () => {
  test("never re-sends a managed request whose provider outcome is unknown", () => {
    const error = new MessageV2.APIError({
      message: "The provider outcome is unknown and this request cannot be dispatched twice",
      statusCode: 409,
      isRetryable: true,
      responseBody: JSON.stringify({
        detail: {
          code: "managed_outcome_unknown",
          message: "The provider outcome is unknown and this request cannot be dispatched twice",
        },
      }),
    }).toObject() as MessageV2.APIError

    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test("does not retry a streamed managed unknown-outcome error", () => {
    const error = wrap(
      JSON.stringify({
        detail: {
          code: "managed_outcome_unknown",
          message: "The provider outcome is unknown and this request cannot be dispatched twice",
        },
      }),
    )

    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test("preserves retry behavior for unrelated retryable conflicts", () => {
    const error = new MessageV2.APIError({
      message: "Retryable conflict",
      statusCode: 409,
      isRetryable: true,
      responseBody: JSON.stringify({ detail: { code: "temporary_conflict" } }),
    }).toObject() as MessageV2.APIError

    expect(SessionRetry.retryable(error)).toBe("Retryable conflict")
  })

  test.each([
    [
      "managed_conflict_timeout",
      { error: "operation_in_progress", detail: { code: "managed_conflict_timeout", message: "still processing" } },
    ],
    ["idempotency_conflict", { detail: { code: "idempotency_conflict", message: "different body" } }],
    ["idempotent_stream_already_started", { detail: { code: "idempotent_stream_already_started" } }],
    ["idempotent_response_not_replayable", { detail: { code: "idempotent_response_not_replayable" } }],
    ["operation_in_progress", { error: "operation_in_progress" }],
  ])("never retries a managed %s verdict even when the SDK marks the 409 retryable", (_code, body) => {
    const error = new MessageV2.APIError({
      message: "Conflict",
      statusCode: 409,
      isRetryable: true,
      responseBody: JSON.stringify(body),
    }).toObject() as MessageV2.APIError

    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test("maps too_many_requests json messages", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { type: "too_many_requests" } }))
    expect(SessionRetry.retryable(error)).toBe("Too Many Requests")
  })

  test("maps overloaded provider codes", () => {
    const error = wrap(JSON.stringify({ code: "resource_exhausted" }))
    expect(SessionRetry.retryable(error)).toBe("Provider is overloaded")
  })

  test("handles json messages without code", () => {
    const error = wrap(JSON.stringify({ error: { message: "no_kv_space" } }))
    expect(SessionRetry.retryable(error)).toBe("Provider Server Error")
  })

  test("does not throw on numeric error codes", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { code: 123 } }))
    const result = SessionRetry.retryable(error)
    expect(result).toBeUndefined()
  })

  test("returns undefined for non-json message", () => {
    const error = wrap("not-json")
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test.each([
    ["bio policy", { type: "error", error: { type: "invalid_request_error", code: "bio_policy" } }],
    ["bad parameter", { type: "error", error: { type: "invalid_request_error", code: "invalid_value" } }],
    ["missing model", { type: "error", error: { type: "not_found_error", code: "model_not_found" } }],
    ["authentication", { type: "error", error: { type: "authentication_error" } }],
    ["permission", { type: "error", error: { type: "permission_error" } }],
    ["oversized field", { type: "error", error: { code: "string_above_max_length" } }],
  ])("does not retry deterministic streamed %s errors", (_label, body) => {
    expect(SessionRetry.retryable(wrap(JSON.stringify(body)))).toBeUndefined()
  })

  test.each([
    ["nested rate limit", { type: "error", error: { code: "rate_limit_exceeded" } }, "Rate Limited"],
    ["server error", { type: "error", error: { type: "server_error" } }, "Provider Server Error"],
    ["internal error", { error: { code: "internal_error" } }, "Provider Server Error"],
    ["unavailable", { error: { code: "service_unavailable" } }, "Provider is overloaded"],
  ])("retries positive transient %s signals", (_label, body, expected) => {
    expect(SessionRetry.retryable(wrap(JSON.stringify(body)))).toBe(expected)
  })
})

describe("SessionProcessor.providerFailureAction", () => {
  test("drains the authoritative tool outcome instead of replaying a provider request", () => {
    const error = apiError()
    expect(SessionProcessor.providerFailureAction(error, error, false)).toEqual({ type: "retry", message: "boom" })
    expect(SessionProcessor.providerFailureAction(error, error, true)).toEqual({ type: "drain", message: "boom" })
  })

  test.each(["connect", "first_event", "stream", "output", "total"] as const)(
    "never replays a %s timeout even when no tool ran",
    (phase) => {
      const error = new Provider.RequestTimeoutError(phase, 300_000)
      const normalized = wrap(error.message)
      expect(SessionProcessor.providerFailureAction(error, normalized, false)).toEqual({ type: "terminal" })
      expect(SessionProcessor.providerFailureAction(error, normalized, true)).toEqual({ type: "terminal" })
      expect(SessionProcessor.timeoutError(new Error("SDK wrapper", { cause: error }))).toMatchObject({
        name: "APIError",
        data: { isRetryable: false, metadata: { phase, action: "resubmit", dispatch_state: "outcome_unknown" } },
      })
    },
  )

  test("keeps five bounded transient retries without granting timeout replays", () => {
    expect(SessionProcessor.consumeProviderRetry({ attempt: 0, transientRetries: 0 })).toEqual({
      attempt: 1,
      transientRetries: 1,
    })
    expect(SessionProcessor.consumeProviderRetry({ attempt: 4, transientRetries: 4 })).toEqual({
      attempt: 5,
      transientRetries: 5,
    })
    expect(SessionProcessor.consumeProviderRetry({ attempt: 5, transientRetries: 5 })).toBeUndefined()
  })

  test("waiting for the Wallet is budgeted by time, not by the five transient retries", () => {
    const start = 1_000_000
    // The wait does not consume transient retries and records when it began.
    const first = SessionProcessor.consumeProviderRetry({ attempt: 5, transientRetries: 5 }, { wait: true, now: start })
    expect(first).toEqual({ attempt: 6, transientRetries: 5, waitingSince: start })
    // Nine minutes in, still waiting.
    expect(
      SessionProcessor.consumeProviderRetry(
        { attempt: 30, transientRetries: 5, waitingSince: start },
        { wait: true, now: start + 9 * 60_000 },
      ),
    ).toEqual({ attempt: 31, transientRetries: 5, waitingSince: start })
    // At the budget the step gives up.
    expect(
      SessionProcessor.consumeProviderRetry(
        { attempt: 40, transientRetries: 5, waitingSince: start },
        { wait: true, now: start + SessionProcessor.WALLET_WAIT_BUDGET_MS },
      ),
    ).toBeUndefined()

    // Only the gateway's retryable 402 counts as a Wallet wait.
    const wait = new APICallError({
      message: "Payment Required",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 402,
      responseHeaders: { "retry-after": "15" },
      responseBody: JSON.stringify({
        error: "insufficient_balance",
        recovery: { kind: "inflight_holds", retryable: true, action: "retry_after_inflight_requests" },
      }),
      isRetryable: false,
    })
    expect(SessionRetry.walletWait(MessageV2.fromError(wait, { providerID: "openrouter" }))).toBe(true)
    const empty = new APICallError({
      message: "Payment Required",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 402,
      responseBody: JSON.stringify({
        error: "insufficient_balance",
        recovery: { kind: "ace_reload", retryable: false, action: "add_wallet_funds_or_update_payment_method" },
      }),
      isRetryable: false,
    })
    expect(SessionRetry.walletWait(MessageV2.fromError(empty, { providerID: "openrouter" }))).toBe(false)
    expect(SessionRetry.walletWait(apiError({ "retry-after": "1" }))).toBe(false)
  })

  test("Ace without an upstream for the provider fails at once instead of retrying", () => {
    const missing = new APICallError({
      message: "Service Unavailable",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 503,
      responseBody: JSON.stringify({ detail: { error: "gemini_not_configured" } }),
      isRetryable: true,
    })
    const error = MessageV2.fromError(missing, { providerID: "openrouter" })
    expect(MessageV2.APIError.isInstance(error) && error.data.isRetryable).toBe(false)
    expect(MessageV2.APIError.isInstance(error) && error.data.metadata?.code).toBe("managed_provider_unavailable")
    expect(SessionRetry.retryable(error)).toBeUndefined()
    // An ordinary 503 from Ace is still retried.
    const busy = new APICallError({
      message: "Service Unavailable",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 503,
      responseBody: JSON.stringify({ detail: { error: "upstream_unavailable" } }),
      isRetryable: true,
    })
    expect(SessionRetry.retryable(MessageV2.fromError(busy, { providerID: "openrouter" }))).toBeDefined()
  })

  test("a balance check that cannot reach the Wallet waits for the connection instead of pausing the turn", () => {
    const unverified = MessageV2.fromError(
      SessionProcessor.managedPauseError("could not verify the balance", SessionRetry.BALANCE_UNVERIFIED),
      { providerID: "openrouter" },
    )
    expect(SessionRetry.balanceWait(unverified)).toBe(true)
    expect(SessionRetry.retryable(unverified)).toBe("Waiting for the connection to check the Wallet balance")
    // Past the five transient retries the wait goes on, until the Wallet budget.
    const start = 1_000_000
    expect(
      SessionProcessor.consumeProviderRetry(
        { attempt: 5, transientRetries: 5 },
        { wait: SessionRetry.balanceWait(unverified), now: start },
      ),
    ).toEqual({ attempt: 6, transientRetries: 5, waitingSince: start })
    // A pause that needs the person, such as a funding account to sign in to, is not waited out.
    const snapshot = MessageV2.fromError(SessionProcessor.managedPauseError("sign in again"), {
      providerID: "openrouter",
    })
    expect(SessionRetry.balanceWait(snapshot)).toBe(false)
  })

  test.each([400, 200, 503])("never retries gateway timeout under HTTP %s or SSE", (statusCode) => {
    const body = JSON.stringify({
      error: {
        code: "managed_request_timeout",
        type: "managed_request_timeout",
        message: "Upstream unavailable after a progress timeout",
      },
    })
    const error = new MessageV2.APIError({
      message: "Upstream unavailable",
      statusCode,
      isRetryable: true,
      responseBody: body,
    }).toObject()
    expect(SessionRetry.retryable(error)).toBeUndefined()
    expect(SessionRetry.retryable(wrap(body))).toBeUndefined()
    expect(SessionRetry.terminal(wrap(body))).toMatchObject({
      name: "APIError",
      data: { isRetryable: false, metadata: { code: "managed_request_timeout", action: "resubmit" } },
    })
    // Not a retry of the same key, but the step may go once more as a new
    // request; a dispatched or sealed verdict may not.
    expect(SessionRetry.resubmittable(error, { output: true })).toBe(true)
    expect(SessionRetry.resubmittable(wrap(body), { output: true })).toBe(true)
  })

  test("a provider that never answered is resubmitted once; one that stalled mid-response is not", () => {
    const timeout = (phase: string) =>
      new MessageV2.APIError({
        message: "The model request timed out after 300 seconds waiting for response headers.",
        isRetryable: false,
        metadata: { code: "provider_request_timeout", dispatch_state: "outcome_unknown", action: "resubmit", phase },
      }).toObject()
    expect(SessionRetry.resubmittable(timeout("connect"), { output: false })).toBe(true)
    expect(SessionRetry.resubmittable(timeout("stream"), { output: true })).toBe(false)
    // A body that went silent before any model output reached the page has
    // nothing to keep; the configured output deadline and a total cap stay
    // terminal either way.
    expect(SessionRetry.resubmittable(timeout("stream"), { output: false })).toBe(true)
    expect(SessionRetry.resubmittable(timeout("first_event"), { output: false })).toBe(true)
    expect(SessionRetry.resubmittable(timeout("output"), { output: false })).toBe(false)
    expect(SessionRetry.resubmittable(timeout("total"), { output: false })).toBe(false)
    // Still not a retry of the same request under the ordinary policy.
    expect(SessionRetry.retryable(timeout("connect"))).toBeUndefined()
  })

  test("only the gateway's no-progress verdict is resubmittable", () => {
    for (const code of [
      "managed_outcome_unknown",
      "idempotent_stream_already_started",
      "managed_response_incomplete",
    ]) {
      const error = new MessageV2.APIError({
        message: "verdict",
        statusCode: 409,
        isRetryable: false,
        responseBody: JSON.stringify({ error: { code, type: code, message: "verdict" } }),
      }).toObject()
      expect(SessionRetry.resubmittable(error, { output: false })).toBe(false)
    }
    expect(
      SessionRetry.resubmittable(
        new MessageV2.APIError({ message: "Bad Gateway", statusCode: 502, isRetryable: true }).toObject(),
        { output: false },
      ),
    ).toBe(false)
  })

  test.each([
    ["409 with the replay header", 409, "idempotent_stream_already_started"],
    ["410 stream already started", 410, "idempotent_stream_already_started"],
    ["410 response not replayable", 410, "idempotent_response_not_replayable"],
  ])("ends the attempt on an already-dispatched verdict (%s) with a billing warning", (_label, statusCode, code) => {
    const error = new MessageV2.APIError({
      message: "The original managed stream was already started and cannot be dispatched twice",
      statusCode,
      isRetryable: true,
      responseHeaders: statusCode === 409 ? { "x-openscience-idempotent-replay": "true" } : undefined,
      responseBody: JSON.stringify({ detail: { code } }),
    }).toObject() as MessageV2.APIError
    expect(SessionRetry.retryable(error)).toBeUndefined()
    expect(SessionProcessor.providerFailureAction(error, error, false)).toEqual({ type: "terminal" })
    expect(SessionProcessor.providerFailureAction(error, error, true)).toEqual({ type: "terminal" })
    const shown = SessionRetry.terminal(error)
    expect(MessageV2.APIError.isInstance(shown)).toBe(true)
    expect((shown as MessageV2.APIError).data).toMatchObject({
      message: SessionRetry.MANAGED_DISPATCHED_MESSAGE,
      statusCode,
      isRetryable: false,
    })
    expect(SessionRetry.MANAGED_DISPATCHED_MESSAGE).toContain("billed again")
    expect(SessionRetry.retryable(shown)).toBeUndefined()
  })

  test.each(["managed_conflict_timeout", "idempotency_conflict", "operation_in_progress", "temporary_conflict"])(
    "keeps the gateway's own message for a %s verdict",
    (code) => {
      const error = new MessageV2.APIError({
        message: "Conflict",
        statusCode: 409,
        isRetryable: false,
        responseBody: JSON.stringify({ detail: { code } }),
      }).toObject() as MessageV2.APIError
      expect(SessionRetry.terminal(error)).toBe(error)
      expect(SessionProcessor.providerFailureAction(error, error, false)).toEqual({ type: "terminal" })
    },
  )

  test("passes transient and non-API errors through terminal unchanged", () => {
    const transient = apiError()
    expect(SessionRetry.terminal(transient)).toBe(transient)
    const unknown = wrap(JSON.stringify({ detail: { code: "idempotent_stream_already_started" } }))
    expect(SessionRetry.terminal(unknown)).toBe(unknown)
  })
})

describe("session.message-v2.fromError", () => {
  test("preserves an APIError raised directly by the runtime", () => {
    const error = new MessageV2.APIError({
      message: "Managed inference is temporarily unavailable",
      isRetryable: true,
      metadata: { state: "paused" },
    })

    const result = MessageV2.fromError(error, { providerID: "synthetic-sciences" })

    expect(MessageV2.APIError.isInstance(result)).toBe(true)
    expect((result as MessageV2.APIError).data).toMatchObject({
      message: "Managed inference is temporarily unavailable",
      isRetryable: true,
      metadata: { state: "paused" },
    })
  })

  test.concurrent(
    "converts ECONNRESET socket errors to retryable APIError",
    async () => {
      using server = Bun.serve({
        port: 0,
        idleTimeout: 8,
        async fetch(req) {
          return new Response(
            new ReadableStream({
              async pull(controller) {
                controller.enqueue("Hello,")
                await Bun.sleep(10000)
                controller.enqueue(" World!")
                controller.close()
              },
            }),
            { headers: { "Content-Type": "text/plain" } },
          )
        },
      })

      const error = await fetch(new URL("/", server.url.origin))
        .then((res) => res.text())
        .catch((e) => e)

      const result = MessageV2.fromError(error, { providerID: "test" })

      expect(MessageV2.APIError.isInstance(result)).toBe(true)
      expect((result as MessageV2.APIError).data.isRetryable).toBe(true)
      expect((result as MessageV2.APIError).data.message).toBe("Connection reset by server")
      expect((result as MessageV2.APIError).data.metadata?.code).toBe("ECONNRESET")
      expect((result as MessageV2.APIError).data.metadata?.message).toInclude("socket connection")
    },
    15_000,
  )

  test("ECONNRESET socket error is retryable", () => {
    const error = new MessageV2.APIError({
      message: "Connection reset by server",
      isRetryable: true,
      metadata: { code: "ECONNRESET", message: "The socket connection was closed unexpectedly" },
    }).toObject() as MessageV2.APIError

    const retryable = SessionRetry.retryable(error)
    expect(retryable).toBeDefined()
    expect(retryable).toBe("Connection reset by server")
  })

  test("marks OpenAI 404 status codes as retryable", () => {
    const error = new APICallError({
      message: "boom",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 404,
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"boom"}',
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID: "openai" }) as MessageV2.APIError
    expect(result.data.isRetryable).toBe(true)
  })

  test("a managed 402 for funds reserved by requests in flight retries on the gateway's retry-after", () => {
    const error = new APICallError({
      message: "Payment Required",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 402,
      responseHeaders: { "content-type": "application/json", "retry-after": "15" },
      responseBody: JSON.stringify({
        error: "insufficient_balance",
        required_cents: 401,
        available_cents: 0,
        balance_cents: 1200,
        held_cents: 1200,
        recovery: {
          kind: "inflight_holds",
          retryable: true,
          retry_after_seconds: 15,
          action: "retry_after_inflight_requests",
        },
      }),
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID: "openrouter" })
    const data = result.data as MessageV2.APIError["data"]
    expect(data.isRetryable).toBe(true)
    expect(data.message).toContain("requests in flight")
    expect(SessionRetry.retryable(result)).toContain("requests in flight")
    expect(SessionRetry.delay(1, result as unknown as MessageV2.APIError)).toBe(15_000)

    // An empty Wallet stays final: the gateway did not say waiting helps.
    const empty = new APICallError({
      message: "Payment Required",
      url: `${managedOpenRouterBaseURL()}/chat/completions`,
      requestBodyValues: {},
      statusCode: 402,
      responseHeaders: { "content-type": "application/json" },
      responseBody: JSON.stringify({
        error: "insufficient_balance",
        required_cents: 401,
        available_cents: 1,
        balance_cents: 1,
        held_cents: 0,
        recovery: { kind: "ace_reload", retryable: false, action: "add_wallet_funds_or_update_payment_method" },
      }),
      isRetryable: false,
    })
    const final = MessageV2.fromError(empty, { providerID: "openrouter" })
    expect((final.data as MessageV2.APIError["data"]).isRetryable).toBe(false)
    expect(SessionRetry.retryable(final)).toBeUndefined()
  })

  test("explains Muse Spark's United States availability restriction", () => {
    const error = new APICallError({
      message: "Provider returned error",
      url: "https://openrouter.ai/api/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 403,
      responseHeaders: { "content-type": "application/json" },
      responseBody: JSON.stringify({
        error: {
          message: "Provider returned error",
          code: 403,
          metadata: {
            raw: "This model is only available in the United States.",
            provider_name: "Meta",
          },
        },
      }),
      isRetryable: false,
    })

    const result = MessageV2.fromError(error, { providerID: "openrouter" }) as MessageV2.APIError
    expect(result.data.message).toBe(
      "Muse Spark 1.1 is currently restricted by Meta to requests routed from the United States. Choose another model, or retry from a supported U.S. region.",
    )
    expect(result.data.isRetryable).toBe(false)
  })
})

describe("SessionRetry.isContextOverflow", () => {
  const api = (data: { statusCode?: number; responseBody?: string; message?: string }) =>
    new MessageV2.APIError({ message: "", isRetryable: true, ...data }).toObject() as MessageV2.APIError

  test.each([
    undefined,
    "Request Entity Too Large",
    "<html><body><h1>413 Request Entity Too Large</h1></body></html>",
    JSON.stringify({ detail: "Idempotent request body is too large" }),
  ])("reduces HTTP 413 payload failures without retrying the identical body (%s)", (responseBody) => {
    const error = MessageV2.fromError(
      new APICallError({
        message: "Request Entity Too Large",
        statusCode: 413,
        url: "https://provider.example/v1/chat/completions",
        requestBodyValues: {},
        responseBody,
        isRetryable: true,
      }),
      { providerID: "openrouter" },
    )

    expect(SessionRetry.isContextOverflow(error)).toBe(true)
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test("recognizes a streamed numeric payload rejection without a top-level HTTP status", () => {
    const error = wrap(JSON.stringify({ error: { code: 413, message: "Request Entity Too Large" } }))
    expect(SessionRetry.isContextOverflow(error)).toBe(true)
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test.each([401, 429, 503])("does not turn a %s into payload overflow based on ambiguous wording", (statusCode) => {
    expect(SessionRetry.isContextOverflow(api({ statusCode, message: "Request Entity Too Large" }))).toBe(false)
  })

  test("true for OpenAI/Codex context_length_exceeded code in responseBody", () => {
    const err = api({
      statusCode: 400,
      responseBody: JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model.",
        },
      }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(true)
  })

  test("false for string_above_max_length alone — an oversized single field is not total-context overflow", () => {
    // string_above_max_length fires when ONE string parameter exceeds its per-field limit,
    // which compaction can't fix. Only classify it as overflow if the message ALSO describes
    // a context-window condition (caught by the patterns), not on the code alone.
    const err = api({
      statusCode: 400,
      responseBody: JSON.stringify({ error: { code: "string_above_max_length", message: "too long" } }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("true for Anthropic-style 'prompt is too long' message (no code)", () => {
    const err = wrap(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
      }),
    )
    expect(SessionRetry.isContextOverflow(err)).toBe(true)
  })

  test("true for Gemini-style INVALID_ARGUMENT message that mentions the context window", () => {
    const err = wrap(
      JSON.stringify({
        error: {
          status: "INVALID_ARGUMENT",
          message: "The input token count exceeds the maximum number of tokens allowed.",
        },
      }),
    )
    expect(SessionRetry.isContextOverflow(err)).toBe(true)
  })

  test("false for a 5xx server error even if its body mentions context", () => {
    const err = api({
      statusCode: 503,
      responseBody: JSON.stringify({ error: { message: "context service temporarily unavailable" } }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("compacts an explicit OpenRouter context overflow wrapped in provider-unavailable 502", () => {
    const err = wrap(
      JSON.stringify({
        error: {
          code: 502,
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
          metadata: { error_type: "provider_unavailable" },
        },
      }),
    )
    expect(SessionRetry.isContextOverflow(err)).toBe(true)
    expect(SessionRetry.retryable(err)).toBeUndefined()
  })

  test("false for a plain rate limit", () => {
    const err = api({
      statusCode: 429,
      responseBody: JSON.stringify({ error: { type: "too_many_requests", message: "Rate limited" } }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("false for an unrelated bad-parameter invalid_request_error", () => {
    const err = api({
      statusCode: 400,
      responseBody: JSON.stringify({ error: { type: "invalid_request_error", message: "Unknown parameter: 'foo'." } }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("false for a 429 rate limit whose message mentions reducing prompt length", () => {
    // A retryable TPM rate limit must not be treated as a deterministic overflow.
    const err = api({
      statusCode: 429,
      responseBody: JSON.stringify({
        error: { message: "Rate limit reached. Please reduce your prompt length and retry." },
      }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("false for rate-limit-guidance wording no longer in the overflow patterns", () => {
    // "too many tokens" / "reduce the length" were removed — they also appear in
    // rate-limit guidance, and no remaining overflow pattern is present here.
    const err = api({
      statusCode: 400,
      responseBody: JSON.stringify({
        error: { message: "You are sending too many tokens; reduce the length of the messages." },
      }),
    })
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })

  test("false for a streamed (statusCode-less) rate limit that also mentions token counts", () => {
    // No statusCode → the numeric 5xx/429 guards can't fire. A Gemini/quota rate limit
    // whose text mentions "input token count" must stay retryable, not be turned into a
    // deterministic overflow (which would burn the turn on a terminal 'too large').
    const err = wrap(
      JSON.stringify({
        error: {
          status: "RESOURCE_EXHAUSTED",
          message: "Quota exceeded: input token count over the per-minute limit, please try again later.",
        },
      }),
    )
    expect(SessionRetry.isContextOverflow(err)).toBe(false)
  })
})

describe("pre-byte transport failures", () => {
  const refused = () =>
    new Provider.TransportError(
      "connect",
      "ConnectionRefused",
      new Error("Unable to connect. Is the computer able to access the url?"),
    )

  test("a failure recorded before any response byte is a retryable connection error", () => {
    const error = MessageV2.fromError(refused(), { providerID: "ollama" })
    expect(MessageV2.APIError.isInstance(error)).toBe(true)
    expect((error as MessageV2.APIError).data).toMatchObject({
      isRetryable: true,
      metadata: { code: "ConnectionRefused", phase: "connect" },
    })
    expect((error as MessageV2.APIError).data.message).toContain("Could not connect to the provider")
    expect(SessionRetry.retryable(error)).toBe((error as MessageV2.APIError).data.message)
  })

  test("survives SDK wrapping through nested causes", () => {
    const wrapped = new Error("Cannot connect to API", { cause: new AggregateError([refused()], "fetch failed") })
    const error = MessageV2.fromError(wrapped, { providerID: "test" })
    expect((error as MessageV2.APIError).data).toMatchObject({ isRetryable: true, metadata: { phase: "connect" } })
  })

  test("is retried only while no tool has started, and a connect deadline is still never replayed", () => {
    const error = MessageV2.fromError(refused(), { providerID: "test" })
    expect(SessionProcessor.providerFailureAction(refused(), error, false)).toEqual({
      type: "retry",
      message: expect.stringContaining("Could not connect"),
    })
    expect(SessionProcessor.providerFailureAction(refused(), error, true)).toEqual({
      type: "drain",
      message: expect.stringContaining("Could not connect"),
    })
    const timeout = new Provider.RequestTimeoutError("connect", 300_000)
    expect(SessionProcessor.providerFailureAction(timeout, wrap(timeout.message), false)).toEqual({ type: "terminal" })
  })

  test("a bare transport code without the fetch wrapper's marker stays unknown and terminal", () => {
    // Only the wrapper knows that no headers arrived; the same code deeper in
    // a stream may follow a dispatch the provider already billed.
    const bare = Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" })
    const error = MessageV2.fromError(bare, { providerID: "test" })
    expect(error.name).toBe("UnknownError")
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })
})
