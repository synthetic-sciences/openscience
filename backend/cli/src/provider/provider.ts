import z from "zod"
import fuzzysort from "fuzzysort"
import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import path from "node:path"
import { Config } from "../config/config"
import { Global } from "../global"
import { WorkspaceCredentials } from "../openscience/workspace-credentials"
import { mapValues, mergeDeep, omit, pickBy } from "remeda"
import { APICallError, NoSuchModelError, type Provider as SDK } from "ai"
import { Log } from "../util/log"
import { BunProc } from "../bun"
import { Plugin } from "../plugin"
import { GROK_ENDPOINT, GROK_PROVIDER, grokClientID } from "../plugin/grok"
import { ModelsDev } from "./models"
import { NamedError } from "@synsci/util/error"
import { hasModelUpgrade, modelCatalogID } from "@synsci/util/model-successors"
import { Auth } from "../auth"
import { ProfileUsage } from "../auth/profile-usage"
import { Env } from "../env"
import { Instance } from "../project/instance"
import { ProjectTrust } from "../project/trust"
import { Flag } from "../flag/flag"
import { iife } from "@synsci/util/iife"
import { OpenScience, type FundingSnapshot } from "../openscience"
import { isAtlasProxyURL, managedOpenRouterBaseURL } from "../openscience/synced-env-policy"
import { CredentialLifecycle } from "../credentials/lifecycle"
import { ProviderTokenCommand } from "./token-command"
import { AsyncLocalStorage } from "node:async_hooks"
import { MODEL_SUCCESSORS, managedModelDetails } from "./managed-catalog"
import { managedModelRoute } from "./managed-routing"
import { ManagedPricing } from "./managed-pricing"
import { CallLink } from "./call-link"
import { gatewayTiming, type GatewayTiming } from "./gateway-timing"

// Direct imports for bundled providers
import { createAmazonBedrock, type AmazonBedrockProviderSettings } from "@ai-sdk/amazon-bedrock"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createAzure } from "@ai-sdk/azure"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createVertex } from "@ai-sdk/google-vertex"
import { createVertexAnthropic } from "@ai-sdk/google-vertex/anthropic"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { createDeepSeek } from "@ai-sdk/deepseek"
import { createOpenRouter, type LanguageModelV2 } from "@openrouter/ai-sdk-provider"
import { createOpenaiCompatible as createGitHubCopilotOpenAICompatible } from "./sdk/openai-compatible/src"
import { createXai } from "@ai-sdk/xai"
import { createMistral } from "@ai-sdk/mistral"
import { createGroq } from "@ai-sdk/groq"
import { createDeepInfra } from "@ai-sdk/deepinfra"
import { createCerebras } from "@ai-sdk/cerebras"
import { createCohere } from "@ai-sdk/cohere"
import { createGateway } from "@ai-sdk/gateway"
import { createTogetherAI } from "@ai-sdk/togetherai"
import { createPerplexity } from "@ai-sdk/perplexity"
import { createVercel } from "@ai-sdk/vercel"
import { createGitLab } from "@gitlab/gitlab-ai-provider"
import { ProviderTransform } from "./transform"
import { ModelFamily } from "./family"
import { CodexModels } from "./codex-models"
import { ModelRejection } from "./model-rejection"
import { LocalProvider } from "./local"
import { fetchWithFreshConnection } from "../util/fetch"
import { ManagedH2 } from "./managed-h2"
import { ManagedGzip } from "./managed-gzip"

export namespace Provider {
  const log = Log.create({ service: "provider" })
  const MAX_TIMER_MS = 2_147_483_647
  // Upstream admission on busy gateways and prefill on self-hosted servers
  // both happen before the first response byte; short deadlines cut off healthy
  // long prompts. Local endpoints disable the deadline entirely (see
  // defaultConnectTimeout).
  export const DEFAULT_CONNECT_TIMEOUT_MS = 300_000
  // Raw body activity includes keepalives and private reasoning, so this only
  // expires a remote response that has stopped producing bytes altogether.
  // Local runtimes keep the deadline disabled because slow inference can be
  // legitimately silent (see defaultIdleTimeout). Ten minutes of byte silence
  // from a remote endpoint is a dead connection, not a thinking model; the
  // earlier half-hour turned one hung stream into a 45-minute worker failure.
  export const DEFAULT_REMOTE_IDLE_TIMEOUT_MS = 600_000
  // The managed gateway does not send keepalives while an upstream model
  // thinks: healthy requests have gone 133 s from response headers to the
  // first body byte. A dead connection and a long think are indistinguishable
  // at the byte level, so this deadline trades the two: ten minutes bounds a
  // hang without cutting off deep reasoning. (Gateway keepalives would let it
  // drop to a couple of minutes.)
  export const DEFAULT_MANAGED_IDLE_TIMEOUT_MS = 600_000
  // The managed gateway also holds its response headers until the upstream
  // body begins: one healthy request reported upstream headers at 3.1 s in
  // its Server-Timing while the client saw them at 133 s, with the first body
  // byte 420 ms later. A silent think therefore lands in the header wait, so
  // that wait needs the same allowance as the body deadline.
  export const DEFAULT_MANAGED_CONNECT_TIMEOUT_MS = 600_000
  export const DEFAULT_OUTPUT_IDLE_TIMEOUT_MS = false

  export type RequestContext = {
    sessionID: string
    messageID: string
    attempt: number
    /** Agent that issued the request, for log attribution only. */
    agent?: string
    /** Model the session selected. The request body's own model wins when present. */
    modelID?: string
    /** Immutable account/funding choice for this provider operation. */
    funding?: FundingSnapshot
    /** How many times this step has been resubmitted as a new request after
     * the gateway reported no progress on the earlier copy. Part of the
     * idempotency key, so a resubmit is a different request to the gateway
     * while ordinary retries of the same body keep the same key. */
    resubmit?: number
    /** Provider-only cancellation; tool execution keeps its own authority signal. */
    abort?: AbortSignal
    /** Local credential owner for attributing a late provider refusal. */
    onProfile?: (id: string) => void
    /** Actual fetch dispatch, after local request and credential preparation. */
    onRequest?: () => void
    /** Durable attempt recording, installed by the session trace path. */
    callTrace?: {
      /** Runs before dispatch. May return bookkeeping that is not needed
       * before the request is sent: it starts right after dispatch and is
       * awaited before the response (or a failure) is reported. */
      start: (
        timing: Omit<RequestTiming, "completedAt" | "outcome">,
        body: unknown,
      ) => Promise<void | (() => Promise<void>)>
      finish: (
        timing: RequestTiming,
        response: { status?: number; hold?: string; providerRequest?: string },
      ) => Promise<void>
    }
  }

  export type RequestTiming = Pick<RequestContext, "sessionID" | "messageID" | "attempt" | "agent"> &
    GatewayTiming & {
      requestID: string
      providerID: string
      modelID: string
      idleTimeoutMs: number | false
      connectTimeoutMs?: number | false
      startedAt: number
      responseStartedAt?: number
      firstBodyChunkAt?: number
      lastBodyChunkAt?: number
      completedAt: number
      outcome: "completed" | "idle_timeout" | "timeout" | "aborted" | "cancelled" | "error" | "conflict_wait"
      timeoutPhase?: "connect" | "first_event" | "stream" | "output" | "total"
      errorName?: string
      /** Present with outcome "conflict_wait": the managed gateway still owns an
       * identical earlier copy of this request, so the client waits for that
       * copy instead of dispatching the same body again. */
      conflict?: { code: string; retries: number; delayMs: number; elapsedMs: number }
    }

  export class RequestTimeoutError extends Error {
    constructor(
      readonly phase: "connect" | "first_event" | "stream" | "output" | "total",
      readonly timeoutMs: number,
    ) {
      const label = {
        connect: "response headers",
        first_event: "the first response-body data",
        stream: "more response-body data",
        output: "new model output",
        total: "the request to complete",
      }[phase]
      super(`The model request timed out after ${Math.ceil(timeoutMs / 1000)} seconds waiting for ${label}.`)
      this.name = "ProviderRequestTimeoutError"
    }
  }

  export class IdleTimeoutError extends RequestTimeoutError {
    constructor(
      phase: "connect" | "first_event" | "stream",
      readonly idleTimeoutMs: number,
    ) {
      super(phase, idleTimeoutMs)
      this.name = "ProviderIdleTimeoutError"
    }
  }

  /** A request that failed before any response byte arrived. Only the fetch
   * wrapper knows that no headers were received; a failure after that point
   * may already have been processed and billed. */
  export class TransportError extends Error {
    constructor(
      readonly phase: "connect",
      readonly code: string,
      cause: unknown,
    ) {
      super(cause instanceof Error ? cause.message : String(cause), { cause })
      this.name = "ProviderTransportError"
    }
  }

  const TRANSPORT_CODES = new Set([
    "ECONNREFUSED",
    "ConnectionRefused",
    "ECONNRESET",
    "ECONNABORTED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ETIMEDOUT",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENETDOWN",
    "EPIPE",
    "FailedToOpenSocket",
    "ConnectionClosed",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "UND_ERR_HEADERS_TIMEOUT",
  ])
  const TRANSPORT_MESSAGES =
    /socket connection was closed|\bterminated\b|fetch failed|unable to connect|connection (?:refused|reset)|getaddrinfo|network error/i

  /** Bun reports a refused or unresolved endpoint with its own codes
   * (`ConnectionRefused`), which no SDK classifies as retryable; the AI SDK
   * recognizes only undici's `fetch failed`. */
  export function transportCode(error: unknown): string | undefined {
    const seen = new Set<unknown>()
    const pending = [error]
    while (pending.length) {
      const current = pending.shift()
      if (!current || typeof current !== "object" || seen.has(current)) continue
      seen.add(current)
      const shape = current as { code?: unknown; message?: unknown; cause?: unknown }
      if (typeof shape.code === "string" && TRANSPORT_CODES.has(shape.code)) return shape.code
      if (typeof shape.message === "string" && TRANSPORT_MESSAGES.test(shape.message)) {
        return typeof shape.code === "string" && shape.code ? shape.code : "transport"
      }
      pending.push(shape.cause)
      if (current instanceof AggregateError) pending.push(...current.errors)
    }
  }

  /** Aborts and deadlines keep their identity: a deadline means the request
   * was sent and its outcome is unknown, which must never be replayed. */
  function connectFailure(error: unknown, signal: AbortSignal) {
    if (signal.aborted || isRequestTimeoutError(error) || error instanceof DOMException) return error
    const code = transportCode(error)
    if (!code) return error
    return new TransportError("connect", code, error)
  }

  const requestContext = new AsyncLocalStorage<RequestContext>()

  export function currentRequestContext() {
    return requestContext.getStore()
  }

  export function withRequestContext<T>(context: RequestContext, run: () => T): T {
    return requestContext.run(context, run)
  }

  /** Keep the request context active for every lazy `next()` call. AI SDK
   * multi-step streams can start a later provider fetch only after a local
   * tool result, long after `LLM.stream()` itself returned. */
  export async function* withRequestContextIterable<T>(context: RequestContext, iterable: AsyncIterable<T>) {
    const iterator = iterable[Symbol.asyncIterator]()
    let completed = false
    try {
      while (true) {
        const next = await requestContext.run(context, () => iterator.next())
        if (next.done) {
          completed = true
          return
        }
        yield next.value
      }
    } finally {
      if (!completed && iterator.return) {
        await requestContext.run(context, () => iterator.return!())
      }
    }
  }

  function resolveTimeout(value: unknown, fallback: number | false): number | false {
    if (value === false) return false
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return Math.min(Math.floor(value), MAX_TIMER_MS)
    }
    return fallback
  }

  export function resolveConnectTimeout(value: unknown): number | false {
    return resolveTimeout(value, DEFAULT_CONNECT_TIMEOUT_MS)
  }

  export function resolveIdleTimeout(value: unknown): number | false {
    return resolveTimeout(value, false)
  }

  export function resolveOutputIdleTimeout(value: unknown): number | false {
    return resolveTimeout(value, DEFAULT_OUTPUT_IDLE_TIMEOUT_MS)
  }

  /** SDKs can wrap transport errors or preserve only their stable shape. A
   * timeout never proves that an upstream paid request was not processed. */
  export function requestTimeout(error: unknown): RequestTimeoutError | undefined {
    const seen = new Set<unknown>()
    const pending = [error]
    while (pending.length) {
      const current = pending.shift()
      if (!current || seen.has(current)) continue
      if (current instanceof RequestTimeoutError) return current
      if (current instanceof DOMException && current.name === "TimeoutError") {
        // Native errors carry no duration. Preserve their truthful message.
        return Object.assign(new RequestTimeoutError("total", 0), { message: current.message })
      }
      seen.add(current)
      if (typeof current !== "object") continue
      const shape = current as {
        name?: unknown
        phase?: unknown
        timeoutMs?: unknown
        idleTimeoutMs?: unknown
        cause?: unknown
      }
      const duration = shape.name === "ProviderIdleTimeoutError" ? shape.idleTimeoutMs : shape.timeoutMs
      const phases =
        shape.name === "ProviderIdleTimeoutError"
          ? ["connect", "first_event", "stream"]
          : ["connect", "first_event", "stream", "output", "total"]
      if (
        (shape.name === "ProviderRequestTimeoutError" || shape.name === "ProviderIdleTimeoutError") &&
        phases.includes(String(shape.phase)) &&
        typeof duration === "number" &&
        Number.isFinite(duration) &&
        duration > 0
      ) {
        return new RequestTimeoutError(shape.phase as RequestTimeoutError["phase"], duration)
      }
      pending.push(shape.cause)
      if (current instanceof AggregateError) pending.push(...current.errors)
    }
  }

  export function isRequestTimeoutError(error: unknown): boolean {
    return requestTimeout(error) !== undefined
  }

  export function isIdleTimeoutError(error: unknown): error is IdleTimeoutError {
    const seen = new Set<unknown>()
    const pending = [error]
    while (pending.length) {
      const current = pending.shift()
      if (!current || seen.has(current)) continue
      if (
        current instanceof IdleTimeoutError ||
        (typeof current === "object" &&
          (current as { name?: unknown }).name === "ProviderIdleTimeoutError" &&
          ["connect", "first_event", "stream"].includes(String((current as { phase?: unknown }).phase)) &&
          typeof (current as { idleTimeoutMs?: unknown }).idleTimeoutMs === "number")
      ) {
        return true
      }
      seen.add(current)
      if (typeof current !== "object") continue
      pending.push((current as { cause?: unknown }).cause)
      if (current instanceof AggregateError) pending.push(...current.errors)
    }
    return false
  }

  type FetchWithWatchdogOptions = {
    providerID: string
    modelID: string
    idleTimeout?: unknown
    connectTimeout?: unknown
    totalTimeout?: unknown
    managed?: boolean
    onTiming?: (timing: RequestTiming) => void
  }

  function abortReason(signal: AbortSignal) {
    return signal.reason ?? new DOMException("The request was aborted", "AbortError")
  }

  async function waitForActivity<T>(input: {
    run: () => Promise<T>
    phase: "connect" | "first_event" | "stream"
    idleTimeoutMs: number | false
    idleController: AbortController
    signal: AbortSignal
  }): Promise<T> {
    if (input.signal.aborted) throw abortReason(input.signal)
    const execution = Promise.resolve()
      .then(input.run)
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    const interrupted = Promise.withResolvers<{ ok: false; error: unknown }>()
    const onAbort = () => interrupted.resolve({ ok: false, error: abortReason(input.signal) })
    input.signal.addEventListener("abort", onAbort, { once: true })
    const timer =
      input.idleTimeoutMs === false
        ? undefined
        : setTimeout(() => {
            const error = new IdleTimeoutError(input.phase, input.idleTimeoutMs as number)
            input.idleController.abort(error)
            interrupted.resolve({ ok: false, error })
          }, input.idleTimeoutMs)
    try {
      const result = await Promise.race([execution, interrupted.promise])
      if (!result.ok) throw result.error
      return result.value
    } finally {
      if (timer) clearTimeout(timer)
      input.signal.removeEventListener("abort", onAbort)
    }
  }

  function timingOutcome(error: unknown, signal: AbortSignal): RequestTiming["outcome"] {
    if (isIdleTimeoutError(error)) return "idle_timeout"
    if (isRequestTimeoutError(error)) return "timeout"
    if (signal.aborted) {
      const reason = abortReason(signal)
      if (isRequestTimeoutError(reason)) return "timeout"
      return "aborted"
    }
    return "error"
  }

  function copyResponse(response: Response, body: ReadableStream<Uint8Array> | null, headers: Headers) {
    const monitored = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
    for (const property of ["url", "redirected", "type"] as const) {
      Object.defineProperty(monitored, property, { configurable: true, value: response[property] })
    }
    return monitored
  }

  /** The model named by one JSON request body. Several models share a cached
   * SDK instance, so the closure model is only a fallback for attribution. */
  function requestModel(body: unknown): string | undefined {
    if (typeof body !== "string") return
    const head = /^\s*\{\s*"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body)
    if (head) return head[1]
    const parsed = iife(() => {
      try {
        return JSON.parse(body) as { model?: unknown } | null
      } catch {
        return undefined
      }
    })
    return typeof parsed?.model === "string" ? parsed.model : undefined
  }

  function timingContext(): RequestContext {
    return requestContext.getStore() ?? { sessionID: "unknown", messageID: "unknown", attempt: 0 }
  }

  const timingSubscribers = new Set<(timing: RequestTiming) => void>()

  /** Observe every request timing item, including the conflict waits issued
   * inside the SDK fetch. Session telemetry subscribes here rather than being
   * imported by the provider, which would close an import cycle. Returns the
   * unsubscribe function. */
  export function onTiming(subscriber: (timing: RequestTiming) => void) {
    timingSubscribers.add(subscriber)
    return () => {
      timingSubscribers.delete(subscriber)
    }
  }

  /** One log line, one hook call and one subscriber pass per timing item.
   * Absolute timestamps stay on the item for consumers; the log line carries
   * an ISO start plus deltas. */
  function publishTiming(item: RequestTiming, onTiming?: (timing: RequestTiming) => void) {
    log.info("request timing", {
      ...omit(item, ["startedAt", "responseStartedAt", "firstBodyChunkAt", "lastBodyChunkAt", "completedAt"]),
      startedAt: new Date(item.startedAt).toISOString(),
      responseStartMs: item.responseStartedAt === undefined ? undefined : item.responseStartedAt - item.startedAt,
      firstBodyChunkMs: item.firstBodyChunkAt === undefined ? undefined : item.firstBodyChunkAt - item.startedAt,
      activeBodyMs:
        item.firstBodyChunkAt === undefined || item.lastBodyChunkAt === undefined
          ? undefined
          : item.lastBodyChunkAt - item.firstBodyChunkAt,
      totalMs: item.completedAt - item.startedAt,
    })
    for (const callback of [onTiming, ...timingSubscribers]) {
      try {
        callback?.(item)
      } catch (error) {
        log.debug("request timing callback failed", { error: `${error}` })
      }
    }
  }

  /** Bound the wait for response headers, then observe the response until it
   * finishes or is cancelled. Optional body-idle and total deadlines remain
   * available, but a quiet established response is not an error by default. */
  /**
   * Send a managed gateway call, gzip-compressing a large string body once the
   * gateway has advertised it reads gzip (see ManagedGzip). A gateway that
   * cannot read the gzip body (415, or a 400 for an unreadable body from a
   * gateway that predates gzip) gets the plain body once more and plain bodies
   * for a while.
   */
  async function sendManaged(
    fetchFn: (input: any, init?: BunFetchRequestInit) => Promise<Response>,
    fetchInput: any,
    init: BunFetchRequestInit,
  ): Promise<Response> {
    const endpoint = fetchInput instanceof Request ? fetchInput.url : String(fetchInput)
    const packed = typeof init.body === "string" ? ManagedGzip.encode(endpoint, init.body) : undefined
    if (!packed) {
      const response = await fetchFn(fetchInput, init)
      ManagedGzip.learn(endpoint, response.headers)
      return response
    }
    const headers = new Headers(init.headers as HeadersInit | undefined)
    headers.set("content-encoding", "gzip")
    headers.delete("content-length")
    const response = await fetchFn(fetchInput, { ...init, body: packed, headers })
    if (!(await ManagedGzip.refused(response))) {
      ManagedGzip.learn(endpoint, response.headers)
      return response
    }
    ManagedGzip.forget(endpoint)
    await response.body?.cancel().catch(() => undefined)
    return fetchFn(fetchInput, init)
  }

  export async function fetchWithIdleWatchdog(
    fetchFn: (input: any, init?: BunFetchRequestInit) => Promise<Response>,
    fetchInput: any,
    init: BunFetchRequestInit | undefined,
    options: FetchWithWatchdogOptions,
  ): Promise<Response> {
    const context = timingContext()
    const idleTimeoutMs = resolveIdleTimeout(options.idleTimeout)
    const connectTimeoutMs = resolveConnectTimeout(options.connectTimeout)
    const idleController = new AbortController()
    const signals = [init?.signal, context.abort, idleController.signal].filter(Boolean) as AbortSignal[]
    const total =
      typeof options.totalTimeout === "number" && Number.isFinite(options.totalTimeout) && options.totalTimeout > 0
        ? Math.min(Math.floor(options.totalTimeout), MAX_TIMER_MS)
        : undefined
    const timer =
      total === undefined
        ? undefined
        : setTimeout(() => idleController.abort(new RequestTimeoutError("total", total)), total).unref()
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
    const call = crypto.randomUUID()
    const timing: Omit<RequestTiming, "completedAt" | "outcome"> = {
      sessionID: context.sessionID,
      messageID: context.messageID,
      attempt: context.attempt,
      ...(context.agent && { agent: context.agent }),
      requestID: call,
      providerID: options.providerID,
      modelID: requestModel(init?.body) ?? context.modelID ?? options.modelID,
      idleTimeoutMs,
      connectTimeoutMs,
      startedAt: Date.now(),
    }
    let emitted = false
    const evidence: { status?: number; hold?: string; providerRequest?: string } = {}
    const emit = async (outcome: RequestTiming["outcome"], error?: unknown, phase?: RequestTiming["timeoutPhase"]) => {
      if (emitted) return
      emitted = true
      if (timer) clearTimeout(timer)
      const item = {
        ...timing,
        completedAt: Date.now(),
        outcome,
        ...(phase && { timeoutPhase: phase }),
        ...(error instanceof Error && { errorName: error.name }),
      }
      await context.callTrace?.finish(item, evidence)
      publishTiming(item, options.onTiming)
    }

    let response: Response
    let late: (() => Promise<void>) | undefined
    let afterDispatch: Promise<void> | undefined
    const settled = () =>
      (afterDispatch ?? Promise.resolve()).catch((error) =>
        log.warn("request bookkeeping failed", { requestID: timing.requestID, error }),
      )
    try {
      late = (await context.callTrace?.start(timing, init?.body)) || undefined
      response = await waitForActivity({
        run: () => {
          const fetchInit = {
            ...(init ?? {}),
            signal,
            ...(options.managed && {
              headers: CallLink.headers(
                init?.headers ?? (fetchInput instanceof Request ? fetchInput.headers : undefined),
                { call, sessionID: context.sessionID, messageID: context.messageID, attempt: context.attempt },
              ),
            }),
          }
          // Bun's native fetch accepts this runtime option even though its
          // current BunFetchRequestInit declaration omits it.
          ;(fetchInit as BunFetchRequestInit & { timeout: false }).timeout = false
          try {
            context.onRequest?.()
          } catch {
            log.debug("request dispatch callback failed")
          }
          const sent = options.managed ? sendManaged(fetchFn, fetchInput, fetchInit) : fetchFn(fetchInput, fetchInit)
          if (late && !afterDispatch) afterDispatch = Promise.resolve().then(late)
          return sent
        },
        phase: "connect",
        idleTimeoutMs: connectTimeoutMs,
        idleController,
        signal,
      })
      timing.responseStartedAt = Date.now()
      await settled()
      evidence.status = response.status
      evidence.hold = options.managed ? CallLink.hold(response.headers) : undefined
      evidence.providerRequest = CallLink.providerRequest(response.headers)
      if (options.managed) Object.assign(timing, gatewayTiming(response.headers))
      log.info("request response", {
        sessionID: timing.sessionID,
        messageID: timing.messageID,
        attempt: timing.attempt,
        agent: timing.agent,
        requestID: timing.requestID,
        providerID: timing.providerID,
        modelID: timing.modelID,
        responseStartMs: timing.responseStartedAt - timing.startedAt,
        gatewayRequestID: timing.gatewayRequestID,
        gatewayTiming: timing.gatewayTiming,
      })
    } catch (error) {
      await settled()
      await emit(timingOutcome(error, signal), error, requestTimeout(error)?.phase)
      throw connectFailure(error, signal)
    }

    // The response carries its own call identity (and, on the managed route,
    // the validated hold), so a step reads the attempt that produced it even
    // when the SDK has already started the next step's fetch.
    const linked = CallLink.responseHeaders(response.headers, {
      call,
      hold: options.managed ? CallLink.hold(response.headers) : undefined,
      providerRequest: CallLink.providerRequest(response.headers),
    })
    // Response.error()/opaque responses use status 0, which the Response
    // constructor forbids. They do not expose a consumable network body, so
    // preserve the original object rather than attempting to wrap it.
    if (response.status === 0) {
      await emit("completed")
      return response
    }
    if (!response.body) {
      await emit("completed")
      return copyResponse(response, null, linked)
    }

    const reader = response.body.getReader()
    let closed = false
    const release = () => {
      if (closed) return
      try {
        reader.releaseLock()
        closed = true
      } catch {
        // A read may still be pending when an abort-ignoring source is
        // cancelled. Cleanup must never replace the real timeout/abort or
        // create an unhandled rejection.
      }
    }
    let cancelled = false
    let readerCancelRequested = false
    const cancelReader = (reason: unknown) => {
      if (readerCancelRequested) return
      readerCancelRequested = true
      void reader
        .cancel(reason)
        .catch(() => {})
        .finally(release)
        .catch(() => {})
      release()
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const phase = timing.firstBodyChunkAt === undefined ? "first_event" : "stream"
        try {
          const next = await waitForActivity({
            run: () => reader.read(),
            phase,
            idleTimeoutMs,
            idleController,
            signal,
          })
          if (next.done) {
            release()
            await emit("completed")
            controller.close()
            return
          }
          const now = Date.now()
          timing.firstBodyChunkAt ??= now
          timing.lastBodyChunkAt = now
          controller.enqueue(next.value)
        } catch (error) {
          if (!cancelled) {
            await emit(timingOutcome(error, signal), error, requestTimeout(error)?.phase)
            controller.error(error)
          }
          cancelReader(error)
        }
      },
      async cancel(reason) {
        cancelled = true
        await emit("cancelled", reason)
        idleController.abort(reason ?? new DOMException("The response body was cancelled", "AbortError"))
        cancelReader(reason)
      },
    })
    return copyResponse(response, body, linked)
  }

  // The hand list ChatGPT sign-in falls back to lives with Codex's list.
  const CODEX_MODEL_IDS = new Set(CodexModels.FALLBACK)

  export function isCodexOAuthModel(modelID: string): boolean {
    return CODEX_MODEL_IDS.has(modelID)
  }

  // The subscription's fast mode is the priority tier; which models offer it is
  // Codex's list's call, else the model family table's (provider/family.ts).
  const fastMode = () => ({
    fast: {
      provider: {
        body: {
          service_tier: "priority",
        },
        headers: {},
      },
    },
  })

  function codexOAuthModes(modelID: string) {
    return ModelFamily.codex(modelID)?.fast ? fastMode() : undefined
  }

  /** The catalog model a Codex entry is: by id, by its dot/dash spelling, or,
   * for a model the catalog doesn't know yet, one built from the newest model
   * of its family (else any ChatGPT sign-in model) under Codex's id and name. */
  function codexBase<T extends { id: string; name: string; api: { id: string } }>(
    models: Record<string, T>,
    entry: CodexModels.Entry,
  ): T | undefined {
    const all = Object.values(models)
    const found = models[entry.id] ?? all.find((model) => ModelFamily.dotted(model.id) === ModelFamily.dotted(entry.id))
    if (found) return found
    const family = ModelFamily.of(entry.id)?.key
    const codex = new Set(CodexModels.FALLBACK)
    const template =
      all.find((model) => family && ModelFamily.of(model.id)?.key === family && codex.has(model.id)) ??
      all.find((model) => family && ModelFamily.of(model.id)?.key === family) ??
      all.find((model) => codex.has(model.id))
    if (!template) return undefined
    return { ...template, id: entry.id, name: entry.name ?? entry.id, api: { ...template.api, id: entry.id } }
  }

  function isGpt5OrLater(modelID: string): boolean {
    const match = /^gpt-(\d+)/.exec(modelID)
    if (!match) {
      return false
    }
    return Number(match[1]) >= 5
  }

  function shouldUseCopilotResponsesApi(modelID: string): boolean {
    return isGpt5OrLater(modelID) && !modelID.startsWith("gpt-5-mini")
  }

  const BUNDLED_PROVIDERS: Record<string, (options: any) => SDK> = {
    "@ai-sdk/amazon-bedrock": createAmazonBedrock,
    "@ai-sdk/anthropic": createAnthropic,
    "@ai-sdk/azure": createAzure,
    "@ai-sdk/google": createGoogleGenerativeAI,
    "@ai-sdk/google-vertex": createVertex,
    "@ai-sdk/google-vertex/anthropic": createVertexAnthropic,
    "@ai-sdk/openai": createOpenAI,
    "@ai-sdk/openai-compatible": createOpenAICompatible,
    "@ai-sdk/deepseek": createDeepSeek,
    "@openrouter/ai-sdk-provider": createOpenRouter,
    "@ai-sdk/xai": createXai,
    "@ai-sdk/mistral": createMistral,
    "@ai-sdk/groq": createGroq,
    "@ai-sdk/deepinfra": createDeepInfra,
    "@ai-sdk/cerebras": createCerebras,
    "@ai-sdk/cohere": createCohere,
    "@ai-sdk/gateway": createGateway,
    "@ai-sdk/togetherai": createTogetherAI,
    "@ai-sdk/perplexity": createPerplexity,
    "@ai-sdk/vercel": createVercel,
    "@gitlab/gitlab-ai-provider": createGitLab,
    // @ts-ignore (TODO: kill this code so we dont have to maintain it)
    "@ai-sdk/github-copilot": createGitHubCopilotOpenAICompatible,
  }

  const REMOVED_MODEL_IDS = new Set(["mistralai/mistral-small-3.2-24b-instruct"])

  // A bundled or cached models.dev catalog can lag a newly released native
  // model. Keep the official Z.AI and Zhipu routes selectable while that cache
  // catches up; fromModelsDevProvider prefers any live catalog entry below.
  const GLM53 = {
    id: "glm-5.3-flash",
    name: "GLM-5.3-Flash",
    family: "glm",
    release_date: "2026-08-26",
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    temperature: true,
    tool_call: true,
    interleaved: { field: "reasoning_content" },
    cost: { input: 0.075, output: 0.25, cache_read: 0.015, cache_write: 0 },
    limit: { context: 1_000_000, output: 131_072 },
    modalities: { input: ["text", "image", "video", "pdf"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  // Official provider contracts, not an entitlement probe. Keep new native
  // models available when the bundled or cached models.dev catalog predates them.
  const ASTRA = {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    family: "gpt",
    // OpenRouter's endpoint id is openai/gpt-6-astra-20260903; the date is
    // what marks the newest model of a family as latest in the picker.
    release_date: "2026-09-03",
    provider: { npm: "@ai-sdk/openai" },
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    temperature: false,
    tool_call: true,
    cost: {
      input: 10,
      output: 50,
      cache_read: 1,
      cache_write: 12.5,
      tiers: [{ input: 20, output: 75, cache_read: 2, cache_write: 25, tier: { type: "context", size: 272_000 } }],
    },
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  const SOL6 = {
    id: "gpt-6-sol",
    name: "GPT-6 Sol",
    family: "gpt",
    release_date: "",
    knowledge: "2026-04-20",
    provider: { npm: "@ai-sdk/openai" },
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
    temperature: false,
    tool_call: true,
    cost: {
      input: 2,
      output: 10,
      cache_read: 0.2,
      cache_write: 2.5,
      tiers: [{ input: 4, output: 15, cache_read: 0.4, cache_write: 5, tier: { type: "context", size: 272_000 } }],
    },
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  const SOL61 = {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    family: "gpt",
    release_date: "2026-09-29",
    knowledge: "2026-04-30",
    provider: { npm: "@ai-sdk/openai" },
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    temperature: false,
    tool_call: true,
    cost: {
      input: 2,
      output: 10,
      cache_read: 0.1,
      cache_write: 2.5,
      tiers: [{ input: 4, output: 15, cache_read: 0.2, cache_write: 5, tier: { type: "context", size: 272_000 } }],
    },
    limit: { context: 1_050_000, input: 922_000, output: 128_000 },
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  // OpenAI model pages and OpenRouter endpoints agree on the 6.2 context
  // budget, short-context rates and long-context threshold.
  const SOL62 = {
    ...SOL61,
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    release_date: "2026-11-17",
    knowledge: "2026-06-01",
  } satisfies ModelsDev.Model

  const ASTRA62 = {
    ...SOL62,
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    knowledge: "2026-05-18",
    cost: {
      input: 8,
      output: 40,
      cache_read: 0.4,
      cache_write: 10,
      tiers: [{ input: 16, output: 60, cache_read: 0.8, cache_write: 20, tier: { type: "context", size: 272_000 } }],
    },
  } satisfies ModelsDev.Model

  const ASTRA63 = {
    ...ASTRA62,
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    release_date: "2026-12-11",
  } satisfies ModelsDev.Model

  const TERRA61 = {
    ...SOL6,
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    release_date: "2026-10-26",
    knowledge: "2026-06-01",
    cost: {
      input: 1,
      output: 5,
      cache_read: 0.05,
      cache_write: 1.25,
      tiers: [{ input: 2, output: 7.5, cache_read: 0.1, cache_write: 2.5, tier: { type: "context", size: 272_000 } }],
    },
  } satisfies ModelsDev.Model

  const LUNA6 = {
    ...SOL6,
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    release_date: "2026-09-22",
    knowledge: "2026-05-18",
    cost: {
      input: 0.1,
      output: 0.5,
      cache_read: 0.01,
      cache_write: 0.125,
      tiers: [
        { input: 0.2, output: 0.75, cache_read: 0.02, cache_write: 0.25, tier: { type: "context", size: 272_000 } },
      ],
    },
  } satisfies ModelsDev.Model

  const FABLE51 = {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    family: "claude-fable",
    release_date: "2026-09-01",
    provider: { npm: "@ai-sdk/anthropic" },
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    temperature: false,
    tool_call: true,
    cost: { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
    limit: { context: 1_000_000, output: 128_000 },
    modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  const FABLE52 = {
    ...FABLE51,
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    release_date: "2026-11-09",
    knowledge: "2026-06",
    cost: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
    experimental: {
      modes: {
        fast: {
          cost: { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
          provider: { body: { speed: "fast" } },
        },
      },
    },
  } satisfies ModelsDev.Model

  const SONNET55 = {
    ...FABLE51,
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    family: "claude-sonnet",
    release_date: "2026-09-28",
    knowledge: "2026-06",
    reasoning_options: FABLE51.reasoning_options.map((option) => ({ ...option, default: "high" })),
    cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  } satisfies ModelsDev.Model

  const HAIKU55 = {
    ...SONNET55,
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    family: "claude-haiku",
    release_date: "2026-10-07",
    reasoning_options: SONNET55.reasoning_options.map((option) => ({ ...option, default: "medium" })),
    cost: {
      input: 0.1,
      output: 0.5,
      cache_read: 0.01,
      cache_write: 0.125,
      tiers: [
        { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625, tier: { type: "context", size: 100_000 } },
      ],
    },
  } satisfies ModelsDev.Model

  const KIMI31 = {
    id: "kimi-k3.1-pro",
    name: "Kimi K3.1 Pro",
    family: "kimi-pro",
    release_date: "2026-10-23",
    provider: { npm: "@ai-sdk/openai-compatible" },
    attachment: true,
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    temperature: false,
    tool_call: true,
    interleaved: { field: "reasoning_content" },
    cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
    limit: { context: 1_048_576, output: 1_048_576 },
    // Both installed chat adapters can send images but do not encode Moonshot's video input.
    modalities: { input: ["text", "image"], output: ["text"] },
    options: {},
  } satisfies ModelsDev.Model

  const openrouterSDK = { npm: "@openrouter/ai-sdk-provider" }
  const ROUTED_KIMI31 = {
    ...KIMI31,
    id: "moonshotai/kimi-k3.1-pro",
    provider: openrouterSDK,
    temperature: true,
    interleaved: undefined,
    limit: { context: 1_048_576, output: 943_718 },
    cost: { input: 0.2403, output: 8.4023, cache_read: 0.2 },
  } satisfies ModelsDev.Model

  const reviewed = new Map<string, ModelsDev.Model[]>([
    ["openai", [ASTRA, SOL61, ASTRA62, ASTRA63, SOL62, TERRA61, LUNA6]],
    ["anthropic", [FABLE51, FABLE52, SONNET55, HAIKU55]],
    ["moonshotai", [KIMI31]],
    [
      "openrouter",
      [
        ...[ASTRA, ASTRA62, ASTRA63, SOL62, TERRA61, LUNA6].map((model) => ({
          ...model,
          id: `openai/${model.id}`,
          provider: openrouterSDK,
        })),
        { ...SONNET55, id: "anthropic/claude-sonnet-5.5", provider: openrouterSDK },
        {
          ...HAIKU55,
          id: "anthropic/claude-haiku-5.5",
          provider: openrouterSDK,
          reasoning_options: HAIKU55.reasoning_options.map((option) => ({
            ...option,
            values: ["none", ...option.values],
          })),
        },
        ROUTED_KIMI31,
      ],
    ],
  ])

  function isRemovedModel(modelID: string) {
    const normalized = modelID.toLowerCase()
    return REMOVED_MODEL_IDS.has(normalized)
  }

  export function isAtlasProxyBaseURL(baseURL: unknown): baseURL is string {
    return isAtlasProxyURL(baseURL)
  }

  export function requestFundingHeaders(input: {
    baseURL: unknown
    apiKey: unknown
    headers?: HeadersInit
    funding?: FundingSnapshot
  }): Headers {
    const headers = new Headers(input.headers)
    headers.delete("X-Organization-ID")
    headers.delete("OpenScience-Funding-Protocol")
    if (!isAtlasProxyBaseURL(input.baseURL) || !Auth.isAtlasApiKey(input.apiKey)) return headers
    if (!input.funding) throw new Error("Managed inference has no funding-account snapshot. Retry the operation.")
    if (input.funding.api_key !== input.apiKey) {
      throw new Error("The connected account changed during managed inference. Retry the operation.")
    }
    // Native SDKs use x-api-key or x-goog-api-key; the first-party account
    // middleware always authenticates the same immutable Bearer credential.
    headers.set("Authorization", `Bearer ${input.funding.api_key}`)
    headers.delete("x-api-key")
    headers.delete("x-goog-api-key")
    for (const [key, value] of Object.entries(OpenScience.fundingHeaders(input.funding))) headers.set(key, value)
    return headers
  }

  /** The key is stable across attempts: it names the body, not the try. The
   * gateway's claim under it stays authoritative for whether that body was
   * dispatched — in progress means wait for the original, sealed means the
   * provider already ran it (and may have billed it), so a session-level
   * retry of the same body can never start a second inference. */
  export function managedIdempotencyKey(input: {
    endpoint: string
    body: string
    sessionID: string
    messageID: string
    operation: string
  }): string {
    const hash = new Bun.CryptoHasher("sha256")
    for (const value of [
      "openscience-managed-v1",
      input.sessionID,
      input.messageID,
      input.operation,
      input.endpoint,
      input.body,
    ]) {
      hash.update(value)
      hash.update("\0")
    }
    return `os_${hash.digest("hex")}`
  }

  const MANAGED_RELOAD_RETRY_MAX_SECONDS = 10
  const MANAGED_RELOAD_RESPONSE_MAX_BYTES = 16_384
  const ManagedReloadRetry = z.object({
    error: z.literal("insufficient_balance"),
    recovery: z.object({
      kind: z.literal("ace_reload"),
      retryable: z.literal(true),
      retry_after_seconds: z.number().int().min(0).max(MANAGED_RELOAD_RETRY_MAX_SECONDS),
      ace_reload: z.object({ state: z.literal("available"), pending: z.literal(true) }),
    }),
  })

  /** Retry once only when Atlas proves a durable Ace reload is already pending. */
  export async function retryManagedPaymentRequired(input: {
    response: Response
    managed: boolean
    headers: Headers
    signal?: AbortSignal | null
    retry: () => Promise<Response>
  }): Promise<Response> {
    if (!input.managed || input.response.status !== 402 || !input.headers.get("Idempotency-Key")) return input.response
    const declared = Number(input.response.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > MANAGED_RELOAD_RESPONSE_MAX_BYTES) return input.response
    const text = await input.response
      .clone()
      .text()
      .catch(() => "")
    if (!text || text.length > MANAGED_RELOAD_RESPONSE_MAX_BYTES) return input.response
    const parsed = iife(() => {
      try {
        return ManagedReloadRetry.safeParse(JSON.parse(text))
      } catch {
        return undefined
      }
    })
    if (!parsed?.success) return input.response
    const seconds = parsed.data.recovery.retry_after_seconds
    const retryAfterHeader = input.response.headers.get("retry-after")
    if (retryAfterHeader === null) return input.response
    const retryAfter = Number(retryAfterHeader)
    if (!Number.isFinite(retryAfter) || retryAfter !== seconds) return input.response
    await input.response.body?.cancel().catch(() => undefined)
    if (seconds > 0) await managedDelay(seconds * 1000, input.signal)
    return input.retry()
  }

  function managedDelay(ms: number, signal?: AbortSignal | null) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortReason(signal))
      const aborted = () => {
        clearTimeout(timer)
        reject(abortReason(signal!))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", aborted)
        resolve()
      }, ms)
      signal?.addEventListener("abort", aborted, { once: true })
    })
  }

  const MANAGED_CONFLICT_MIN_DELAY_MS = 1_000
  const MANAGED_CONFLICT_MAX_DELAY_MS = 5_000
  export const MANAGED_CONFLICT_MAX_WAIT_MS = 20 * 60_000
  const MANAGED_CONFLICT_RESPONSE_MAX_BYTES = 16_384
  const MANAGED_CONFLICT_SEALED_MESSAGE =
    "The managed gateway already dispatched this request once and cannot replay it; the body was not sent again."
  const MANAGED_CONFLICT_KEY_MESSAGE =
    "The managed gateway already holds a different request under this idempotency key; the body was not sent again."
  const MANAGED_OUTCOME_UNKNOWN_MESSAGE =
    "The managed gateway cannot prove whether the provider accepted this request; the body was not sent again."
  /** Verdicts that end the attempt: the gateway dispatched this body once and
   * cannot replay its output, or cannot prove the provider's outcome. Gateways
   * from the 2.0.67 era answer them as a 409 carrying the replay header; later
   * ones answer 410. Either way the same key can never succeed again. */
  const MANAGED_FINAL_CODES = new Set([
    "idempotent_stream_already_started",
    "idempotent_response_not_replayable",
    "managed_outcome_unknown",
  ])
  const MANAGED_CONFLICT_STATUSES = new Set([409, 410])

  /** Read the gateway's idempotency verdict from a managed 409 or 410. Sealed
   * rows replay with x-openscience-idempotent-replay; live claims answer
   * operation_in_progress with retry-after. */
  async function managedConflict(response: Response) {
    if (!MANAGED_CONFLICT_STATUSES.has(response.status)) return
    const declared = Number(response.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > MANAGED_CONFLICT_RESPONSE_MAX_BYTES) return
    const body = await response
      .clone()
      .text()
      .catch(() => "")
    if (body.length > MANAGED_CONFLICT_RESPONSE_MAX_BYTES) return
    const object = (value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
    const field = (value: unknown) => (typeof value === "string" ? value : undefined)
    const json = iife(() => {
      try {
        return object(JSON.parse(body))
      } catch {
        return undefined
      }
    })
    const detail = object(json?.detail) ?? object(json?.error) ?? json
    const code = field(json?.error) ?? field(detail?.code)
    const message = field(detail?.message) ?? field(json?.message) ?? ""
    const sealed = response.headers.get("x-openscience-idempotent-replay") === "true"
    const header = response.headers.get("retry-after")
    const retryAfterMs = header !== null && Number.isFinite(Number(header)) ? Number(header) * 1000 : undefined
    if (!code && !sealed && retryAfterMs === undefined) return
    return { code, message, sealed, retryAfterMs, body }
  }

  /** A gateway verdict the AI SDK must not retry: its status-code heuristic
   * treats every 409 as transient and would dispatch the same body again. */
  function managedConflictError(response: Response, body: string, message: string) {
    return new APICallError({
      message,
      url: response.url,
      requestBodyValues: {},
      statusCode: response.status,
      responseHeaders: Object.fromEntries(response.headers),
      responseBody: body,
      isRetryable: false,
    })
  }

  /** Wait for the gateway's original copy of this request instead of sending
   * the same body again. Sealed, final or conflicting keys are terminal for
   * this attempt: the gateway answers them identically forever, so they
   * surface without any retry. Only operation_in_progress is waited out. */
  export async function retryManagedConflict(input: {
    response: Response
    managed: boolean
    headers: Headers
    signal?: AbortSignal | null
    retry: () => Promise<Response>
    timing: Pick<RequestTiming, "providerID" | "modelID" | "idleTimeoutMs">
    onTiming?: (timing: RequestTiming) => void
    limitMs?: number
  }): Promise<Response> {
    if (!input.managed || !input.headers.get("Idempotency-Key")) return input.response
    const context = timingContext()
    const started = Date.now()
    const limit = input.limitMs ?? MANAGED_CONFLICT_MAX_WAIT_MS
    const requestID = crypto.randomUUID()
    const poll = async (response: Response, retries: number): Promise<Response> => {
      const conflict = await managedConflict(response)
      if (!conflict) return response
      if (conflict.code === "managed_outcome_unknown") {
        throw managedConflictError(response, conflict.body, conflict.message || MANAGED_OUTCOME_UNKNOWN_MESSAGE)
      }
      if (conflict.sealed || (conflict.code !== undefined && MANAGED_FINAL_CODES.has(conflict.code))) {
        throw managedConflictError(response, conflict.body, conflict.message || MANAGED_CONFLICT_SEALED_MESSAGE)
      }
      if (conflict.code === "idempotency_conflict") {
        throw managedConflictError(response, conflict.body, conflict.message || MANAGED_CONFLICT_KEY_MESSAGE)
      }
      if (conflict.code !== "operation_in_progress") return response
      const elapsedMs = Date.now() - started
      if (elapsedMs >= limit) {
        const span = limit >= 60_000 ? `${Math.round(limit / 60_000)} minutes` : `${Math.ceil(limit / 1000)} seconds`
        const message = `The managed gateway was still processing an identical earlier copy of this request after ${span}; the body was not sent again.`
        const body = JSON.stringify({
          error: "operation_in_progress",
          detail: { code: "managed_conflict_timeout", message },
        })
        throw managedConflictError(response, body, message)
      }
      const base = Math.max(MANAGED_CONFLICT_MIN_DELAY_MS, conflict.retryAfterMs ?? 0)
      const delayMs = Math.min(limit - elapsedMs, MANAGED_CONFLICT_MAX_DELAY_MS, base * 2 ** retries)
      publishTiming(
        {
          sessionID: context.sessionID,
          messageID: context.messageID,
          attempt: context.attempt,
          ...(context.agent && { agent: context.agent }),
          requestID,
          ...input.timing,
          startedAt: started,
          completedAt: Date.now(),
          outcome: "conflict_wait",
          conflict: { code: conflict.code ?? "operation_in_progress", retries, delayMs, elapsedMs },
        },
        input.onTiming,
      )
      await response.body?.cancel().catch(() => undefined)
      await managedDelay(delayMs, input.signal)
      return poll(await input.retry(), retries + 1)
    }
    return poll(input.response, 0)
  }

  const PUBLIC_PROVIDER_BASE_URLS: Record<string, string> = {
    anthropic: "https://api.anthropic.com/v1",
    openai: "https://api.openai.com/v1",
    google: "https://generativelanguage.googleapis.com/v1beta",
    xai: "https://api.x.ai/v1",
    deepseek: "https://api.deepseek.com",
  }

  const PROVIDER_BASE_URL_ENV: Record<string, string[]> = {
    anthropic: ["ANTHROPIC_BASE_URL"],
    openai: ["OPENAI_BASE_URL"],
    google: ["GOOGLE_GENERATIVE_AI_BASE_URL", "GOOGLE_BASE_URL", "GEMINI_BASE_URL"],
    xai: ["XAI_BASE_URL"],
    deepseek: ["DEEPSEEK_BASE_URL"],
  }

  /** DeepSeek V4 thinking rejects tool_choice even though the AI SDK's generic
   * tool preparation emits "auto". Omit only that unsupported wire field;
   * non-thinking V4 and every other request keep the caller's exact choice. */
  export function normalizeDeepSeekRequestBody(value: unknown): unknown {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value
    const body = value as Record<string, unknown>
    if (typeof body.model !== "string" || !body.model.includes("deepseek-v4")) return value
    if (!Array.isArray(body.tools) || body.tools.length === 0) return value
    const thinking =
      typeof body.thinking === "object" && body.thinking !== null && !Array.isArray(body.thinking)
        ? (body.thinking as Record<string, unknown>)
        : undefined
    if (thinking?.type === "disabled" || !Object.hasOwn(body, "tool_choice")) return value
    const normalized = { ...body }
    delete normalized.tool_choice
    return normalized
  }

  export function normalizeOpenRouterRequestBody(value: Record<string, unknown>) {
    if (typeof value.model !== "string" || !value.model.startsWith("openai/") || !Array.isArray(value.tools))
      return value
    return {
      ...value,
      tools: value.tools.map((tool: unknown) => {
        if (typeof tool !== "object" || tool === null || !("type" in tool) || tool.type !== "function") return tool
        if (!("function" in tool) || typeof tool.function !== "object" || tool.function === null) return tool
        if ("strict" in tool.function) return tool
        // OpenRouter forwards these tools to Responses, whose default strict
        // mode makes optional fields required. Preserve our actual schema;
        // runtime validation still enforces every required field and constraint.
        return { ...tool, function: { ...tool.function, strict: false } }
      }),
    }
  }

  export function normalizeOpenAIReasoningRequestBody(value: Record<string, unknown>) {
    if (value.model !== "gpt-6-astra" && value.model !== "gpt-6.1-sol" && !ProviderTransform.isCurrentGPT6(value.model))
      return value
    const body = { ...value }
    for (const key of ["temperature", "top_p", "logprobs", "top_logprobs"]) delete body[key]
    if (Array.isArray(body.include)) {
      body.include = body.include.filter((item) => item !== "message.output_text.logprobs")
    }
    return body
  }

  const boundClaude = new Map<string, string>(
    [FABLE51, FABLE52, SONNET55, HAIKU55].map((model) => [model.id, model.name]),
  )

  export function normalizeAnthropicThinking(value: Record<string, unknown>) {
    const name = typeof value.model === "string" && boundClaude.get(value.model)
    if (!name) return value
    const choice = value.tool_choice as { type?: string } | undefined
    if (value.model !== HAIKU55.id && (choice?.type === "any" || choice?.type === "tool")) {
      throw new Error(`${name} does not support forced tool selection. Use automatic tool selection.`)
    }
    const body = { ...value }
    for (const key of ["temperature", "top_p", "top_k"]) delete body[key]
    const thinking = value.thinking as { type?: string } | undefined
    if (value.model === SONNET55.id && thinking?.type === "between_tools") return body
    if (value.model === HAIKU55.id && thinking?.type === "disabled") return body
    // Compaction and tool changes can invalidate signed thinking blocks. Keep
    // valid blocks and ask Anthropic to drop only ones with a changed prefix.
    return {
      ...body,
      thinking: {
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      },
    }
  }

  /** Detect a retired proxy path so a user-owned key can never be sent to it. */
  function hasManagedProxyPath(baseURL: unknown): baseURL is string {
    if (typeof baseURL !== "string") return false
    try {
      // Match the exact retired path even below a prefix. Decode escaped
      // separators conservatively so stale configuration cannot receive a key.
      let path = new URL(baseURL).pathname
      for (let pass = 0; pass < 3 && path.includes("%"); pass++) {
        let decoded: string
        try {
          decoded = decodeURIComponent(path)
        } catch {
          // Keep checking the undecoded path. A malformed escape before a
          // plain /api/llm/proxy suffix must not disable the leak guard.
          break
        }
        if (decoded === path) break
        path = decoded
      }
      path = path.replace(/\/+/g, "/").replace(/\/+$/, "")
      return /\/api\/llm\/proxy(?:\/|$)/.test(path)
    } catch {
      return false
    }
  }

  export function isManagedProxyBaseURL(baseURL: unknown): baseURL is string {
    if (!hasManagedProxyPath(baseURL)) return false
    try {
      const url = new URL(baseURL)
      return !url.search && !url.hash
    } catch {
      return false
    }
  }

  function requireAtlasProxyForManagedKey(provider: Info, options: Record<string, any>) {
    const effective = effectiveKey(provider, options)
    if (!Auth.isAtlasApiKey(effective)) return
    if (provider.id === "openrouter" && isAtlasProxyBaseURL(options["baseURL"])) return
    throw new Error(
      `${provider.id} is using an Ace credential outside the managed gateway. Sign in again or connect your own provider account.`,
    )
  }

  /** A user-owned API key rather than an Ace account token. */
  function isByokKey(key: unknown): key is string {
    return typeof key === "string" && key.length > 0 && !Auth.isAtlasApiKey(key)
  }

  export function managedRoutesCuratedProvidersOnly(config: Config.Info): boolean {
    return config.billing?.llm === "managed"
  }

  export function managedProviderAllowed(providerID: string): boolean {
    return providerID === "openrouter"
  }

  /** The credential that actually authenticates a provider: an explicit apiKey
   *  (from a loader / config / getSDK options), the resolved provider key, or
   *  the first of its env vars that is set — undefined when it has none. Shared
   *  by routing labels and the retired-route guards so all read
   *  the credential the same way. `options` defaults to the provider's own; the
   *  proxy guards pass the mutable getSDK options instead. */
  export function effectiveKey(
    provider: Info,
    options: Record<string, unknown> = provider.options ?? {},
  ): string | undefined {
    const optionKey = typeof options["apiKey"] === "string" ? (options["apiKey"] as string) : undefined
    return (
      optionKey ??
      provider.key ??
      (provider.env ?? []).map((name) => Env.get(name)).find((value): value is string => !!value)
    )
  }

  const OPENROUTER_VENDOR_PREFIX: Record<string, string> = {
    gemini: "google",
    google: "google",
    xai: "x-ai",
    meta: "meta",
    zai: "z-ai",
    zhipuai: "z-ai",
  }

  const ANTHROPIC_DASHED_VERSION = /^(claude-(?:opus|sonnet|haiku)-\d+)-(\d+)(?:-\d{8})?$/

  function openrouterAliasCandidates(providerID: string, modelID: string) {
    if (providerID === "openrouter") return []
    const vendor = OPENROUTER_VENDOR_PREFIX[providerID] ?? providerID
    const base = modelID.replace(/^~/, "")
    if (!vendor || !base) return []
    const direct = `${vendor}/${base}`
    const normalized = vendor === "anthropic" ? `${vendor}/${base.replace(ANTHROPIC_DASHED_VERSION, "$1.$2")}` : direct
    const aliased = providerID === "openai" && base === "gpt-5.6" ? ["openai/gpt-5.6-sol"] : []
    return Array.from(new Set([direct, normalized, ...aliased]))
  }

  /** True when a base URL points at the local machine. */
  export function isLocalBaseURL(url: unknown): boolean {
    if (typeof url !== "string" || !url) return false
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
      return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1"
    } catch {
      return false
    }
  }

  /** Self-hosted runtimes answer only after prompt processing: llama-server
   * and Ollama send headers after prefill, so a long prompt on a slow machine
   * legitimately outlasts any fixed connect deadline. Loopback and mDNS
   * (`.local`) hosts and the bundled local runtime ids qualify. */
  export function localEndpoint(input: { providerID: string; baseURL?: unknown }) {
    if (LocalProvider.PRESETS.some((preset) => preset.id === input.providerID)) return true
    if (isLocalBaseURL(input.baseURL)) return true
    if (typeof input.baseURL !== "string" || !input.baseURL) return false
    try {
      return new URL(input.baseURL).hostname.toLowerCase().endsWith(".local")
    } catch {
      return false
    }
  }

  export function defaultConnectTimeout(input: { providerID: string; baseURL?: unknown }): number | false {
    if (localEndpoint(input)) return false
    return isAtlasProxyBaseURL(input.baseURL) ? DEFAULT_MANAGED_CONNECT_TIMEOUT_MS : DEFAULT_CONNECT_TIMEOUT_MS
  }

  /** How much longer a stream may stay silent at higher reasoning effort.
   * Reasoning summaries stream per reasoning item, and one item at `max` can
   * run past ten minutes before its first byte; a worker lost fourteen
   * minutes of work to the ten-minute deadline that way. The request body
   * names the effort it asked for, so the deadline follows it.
   *
   * The managed gateway is exempt: it relays every upstream line, keepalives
   * included, and ends a stream itself with an error after five minutes
   * without an upstream byte or ten without model output. Ten minutes of
   * silence there is already a dead connection at any effort; scaled, one
   * hung Extra-high turn read as thinking for eighteen minutes. */
  export const IDLE_TIMEOUT_EFFORT_FACTOR: Record<string, number> = { high: 1.5, xhigh: 2.5, max: 4.5 }

  export function scaleIdleTimeout(idleTimeout: unknown, body: unknown, managed: boolean): unknown {
    if (managed) return idleTimeout
    if (typeof idleTimeout !== "number" || typeof body !== "string" || !body.startsWith("{")) return idleTimeout
    const match = body.match(/"(?:reasoning_effort|effort)"\s*:\s*"(high|xhigh|max)"/)
    const factor = match ? IDLE_TIMEOUT_EFFORT_FACTOR[match[1]] : undefined
    return factor ? Math.min(Math.floor(idleTimeout * factor), MAX_TIMER_MS) : idleTimeout
  }

  export function defaultIdleTimeout(input: { providerID: string; baseURL?: unknown }): number | false {
    if (localEndpoint(input)) return false
    return isAtlasProxyBaseURL(input.baseURL) ? DEFAULT_MANAGED_IDLE_TIMEOUT_MS : DEFAULT_REMOTE_IDLE_TIMEOUT_MS
  }

  /** Pin a user-owned key to a public endpoint when stale proxy config remains. */
  function pinByokToPublicEndpoint(provider: Info, options: Record<string, any>, publicURL?: string) {
    const effective = effectiveKey(provider, options)
    if (Auth.isAtlasApiKey(effective)) return
    if (!isByokKey(effective)) return
    const configured =
      options["baseURL"] ?? PROVIDER_BASE_URL_ENV[provider.id]?.map((key) => Env.get(key)).find((value) => !!value)
    if (hasManagedProxyPath(configured)) {
      log.warn("refusing to route a user key through a retired proxy; using the public endpoint", {
        provider: provider.id,
      })
      const modelURL = typeof publicURL === "string" && !hasManagedProxyPath(publicURL) ? publicURL : undefined
      const safeURL = modelURL ?? PUBLIC_PROVIDER_BASE_URLS[provider.id]
      if (!safeURL) {
        throw new Error(
          `${provider.id} is using a user-owned key with a retired proxy URL, but no safe public endpoint is known. ` +
            "Remove the proxy base URL and try again.",
        )
      }
      // Set an explicit value even when the catalog omitted model.api.url.
      // Leaving this undefined lets several provider SDKs re-read the stale
      // *_BASE_URL directly from process.env and defeats the guard.
      options["baseURL"] = safeURL
    }
  }

  type CustomModelLoader = (sdk: any, modelID: string, options?: Record<string, any>) => Promise<any>
  type CustomLoader = (provider: Info) => Promise<{
    autoload: boolean
    getModel?: CustomModelLoader
    options?: Record<string, any>
    // Optional source override for custom provider loaders.
    source?: Info["source"]
  }>

  const CUSTOM_LOADERS: Record<string, CustomLoader> = {
    async anthropic() {
      const baseURL = Env.get("ANTHROPIC_BASE_URL")
      return {
        autoload: false,
        options: {
          ...(baseURL && !hasManagedProxyPath(baseURL) ? { baseURL } : {}),
          headers: {
            "anthropic-beta": "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14",
          },
        },
      }
    },
    openai: async () => {
      const baseURL = Env.get("OPENAI_BASE_URL")
      return {
        autoload: false,
        async getModel(sdk: ReturnType<typeof createOpenAI>, modelID: string, options?: Record<string, unknown>) {
          return options?.api === "chat" ? sdk.chat(modelID) : sdk.responses(modelID)
        },
        options: baseURL && !hasManagedProxyPath(baseURL) ? { baseURL } : {},
      }
    },
    xai: async () => {
      return {
        autoload: false,
        // Grok 4.5's low/medium/high effort ladder is implemented by xAI's
        // Responses API. The pinned chat adapter accepts only low/high and
        // rejects medium before sending a request, so route just this family
        // through responses while preserving chat behavior for older models.
        //
        // This responses path only works because of
        // tooling/patches/@ai-sdk%2Fxai@2.0.51.patch. xAI opens every stream
        // with `response.created` carrying `"usage": null`, which the pinned
        // 2.0.51 schema rejects (it marks usage optional, not nullable), so
        // Grok 4.5 died on its first SSE event. @ai-sdk/xai@4.0.25 ships the
        // same fix upstream; drop the patch when the @ai-sdk major bump lands.
        async getModel(sdk: any, modelID: string) {
          return /grok-4[.-]5\b/i.test(modelID) ? sdk.responses(modelID) : sdk.languageModel(modelID)
        },
      }
    },
    "github-copilot": async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          if (sdk.responses === undefined && sdk.chat === undefined) return sdk.languageModel(modelID)
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }
    },
    "github-copilot-enterprise": async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          if (sdk.responses === undefined && sdk.chat === undefined) return sdk.languageModel(modelID)
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }
    },
    azure: async () => {
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {},
      }
    },
    "azure-cognitive-services": async () => {
      const resourceName = Env.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME")
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {
          baseURL: resourceName ? `https://${resourceName}.cognitiveservices.azure.com/openai` : undefined,
        },
      }
    },
    "amazon-bedrock": async () => {
      const config = await Config.get()
      const providerConfig = config.provider?.["amazon-bedrock"]

      const auth = await Auth.get("amazon-bedrock")

      // Region precedence: 1) config file, 2) env var, 3) default
      const configRegion = providerConfig?.options?.region
      const envRegion = Env.get("AWS_REGION")
      const defaultRegion = configRegion ?? envRegion ?? "us-east-1"

      // Profile: config file takes precedence over env var
      const configProfile = providerConfig?.options?.profile
      const envProfile = Env.get("AWS_PROFILE")
      const profile = configProfile ?? envProfile

      const awsAccessKeyId = Env.get("AWS_ACCESS_KEY_ID")

      const awsBearerToken = iife(() => {
        const envToken = Env.get("AWS_BEARER_TOKEN_BEDROCK")
        if (envToken) return envToken
        if (auth?.type === "api") {
          Env.set("AWS_BEARER_TOKEN_BEDROCK", auth.key)
          return auth.key
        }
        return undefined
      })

      const awsWebIdentityTokenFile = Env.get("AWS_WEB_IDENTITY_TOKEN_FILE")

      if (!profile && !awsAccessKeyId && !awsBearerToken && !awsWebIdentityTokenFile) return { autoload: false }

      const providerOptions: AmazonBedrockProviderSettings = {
        region: defaultRegion,
      }

      // Only use credential chain if no bearer token exists
      // Bearer token takes precedence over credential chain (profiles, access keys, IAM roles, web identity tokens)
      if (!awsBearerToken) {
        const { fromNodeProviderChain } = await import(await BunProc.install("@aws-sdk/credential-providers"))

        // Build credential provider options (only pass profile if specified)
        const credentialProviderOptions = profile ? { profile } : {}

        providerOptions.credentialProvider = fromNodeProviderChain(credentialProviderOptions)
      }

      // Add custom endpoint if specified (endpoint takes precedence over baseURL)
      const endpoint = providerConfig?.options?.endpoint ?? providerConfig?.options?.baseURL
      if (endpoint) {
        providerOptions.baseURL = endpoint
      }

      return {
        autoload: true,
        options: providerOptions,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          // An id that already names an inference profile (`us.`, `eu.`,
          // `global.`, …) is sent as is; the catalog lists both forms, and
          // prefixing `us.anthropic.…` again produces an id Bedrock rejects.
          if (/^(?:global|us|eu|ap|apac|au|jp|ca|sa|us-gov)\./.test(modelID)) {
            return sdk.languageModel(modelID)
          }

          // Region resolution precedence (highest to lowest):
          // 1. options.region from openscience.json provider config
          // 2. defaultRegion from AWS_REGION environment variable
          // 3. Default "us-east-1" (baked into defaultRegion)
          const region = options?.region ?? defaultRegion

          let regionPrefix = region.split("-")[0]

          switch (regionPrefix) {
            case "us": {
              const modelRequiresPrefix = [
                "nova-micro",
                "nova-lite",
                "nova-pro",
                "nova-premier",
                "nova-2",
                "claude",
                "deepseek",
              ].some((m) => modelID.includes(m))
              const isGovCloud = region.startsWith("us-gov")
              if (modelRequiresPrefix && !isGovCloud) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "eu": {
              const regionRequiresPrefix = [
                "eu-west-1",
                "eu-west-2",
                "eu-west-3",
                "eu-north-1",
                "eu-central-1",
                "eu-south-1",
                "eu-south-2",
              ].some((r) => region.includes(r))
              const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "llama3", "pixtral"].some((m) =>
                modelID.includes(m),
              )
              if (regionRequiresPrefix && modelRequiresPrefix) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "ap": {
              const isAustraliaRegion = ["ap-southeast-2", "ap-southeast-4"].includes(region)
              const isTokyoRegion = region === "ap-northeast-1"
              if (
                isAustraliaRegion &&
                ["anthropic.claude-sonnet-4-6", "anthropic.claude-haiku"].some((m) => modelID.includes(m))
              ) {
                regionPrefix = "au"
                modelID = `${regionPrefix}.${modelID}`
              } else if (isTokyoRegion) {
                // Tokyo region uses jp. prefix for cross-region inference
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "jp"
                  modelID = `${regionPrefix}.${modelID}`
                }
              } else {
                // Other APAC regions use apac. prefix
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "apac"
                  modelID = `${regionPrefix}.${modelID}`
                }
              }
              break
            }
          }

          return sdk.languageModel(modelID)
        },
      }
    },
    openrouter: async () => {
      const headers = {
        "HTTP-Referer": "https://github.com/synthetic-sciences/OpenScience",
        "X-Title": "OpenScience",
      }
      const auth = await Auth.get("openrouter").catch(() => undefined)
      const authKey = auth?.type === "api" ? auth.key : undefined
      const envKey = Env.get("OPENROUTER_API_KEY")
      const mode = (await Config.get().catch(() => undefined))?.billing?.llm
      const ownKey =
        mode === "managed" ? undefined : isByokKey(authKey) ? authKey : isByokKey(envKey) ? envKey : undefined
      if (ownKey) {
        const envBase = Env.get("OPENROUTER_BASE_URL")
        const baseURL = envBase && !hasManagedProxyPath(envBase) ? envBase : "https://openrouter.ai/api/v1"
        return { autoload: false, options: { apiKey: ownKey, baseURL, headers } }
      }
      if (mode !== "byok") {
        const session = await OpenScience.getSession().catch(() => null)
        if (session?.api_key && Auth.isAtlasApiKey(session.api_key)) {
          return {
            // Account sync used to pre-register this provider. Ace now has no
            // sync dependency, so the saved session itself is the autoload seam.
            autoload: true,
            options: { apiKey: session.api_key, baseURL: managedOpenRouterBaseURL(), headers },
            source: "managed",
          }
        }
      }
      return { autoload: false, options: { headers } }
    },
    deepseek: async () => {
      // The official DeepSeek route is BYOK-only. Keep its credential and
      // endpoint independent from OpenRouter so an explicit OpenRouter model
      // remains an exact relay choice.
      const auth = await Auth.get("deepseek").catch(() => undefined)
      const authKey = auth?.type === "api" ? auth.key : undefined
      const envKey = Env.get("DEEPSEEK_API_KEY")
      const apiKey = isByokKey(authKey) ? authKey : isByokKey(envKey) ? envKey : undefined
      const configured = Env.get("DEEPSEEK_BASE_URL")
      const baseURL = configured && !hasManagedProxyPath(configured) ? configured : "https://api.deepseek.com"
      return {
        autoload: false,
        options: {
          ...(apiKey ? { apiKey } : {}),
          baseURL,
        },
      }
    },
    meta: async () => {
      // Meta is user-key-only in the client; stale proxy config is ignored.
      const auth = await Auth.get("meta").catch(() => undefined)
      const authKey = auth?.type === "api" ? auth.key : undefined
      const envKey = Env.get("META_MODEL_API_KEY")
      const ownKey = isByokKey(authKey) ? authKey : isByokKey(envKey) ? envKey : undefined
      if (ownKey) {
        const envBase = Env.get("META_MODEL_BASE_URL")
        const baseURL = envBase && !hasManagedProxyPath(envBase) ? envBase : "https://api.meta.ai/v1"
        return {
          autoload: false,
          options: { apiKey: ownKey, baseURL },
          getModel: async (sdk, modelID) => sdk.responses(modelID),
        }
      }

      return { autoload: false, getModel: async (sdk, modelID) => sdk.responses(modelID) }
    },
    vercel: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "http-referer": "https://github.com/synthetic-sciences/OpenScience",
            "x-title": "OpenScience",
          },
        },
      }
    },
    "google-vertex": async () => {
      const project = Env.get("GOOGLE_CLOUD_PROJECT") ?? Env.get("GCP_PROJECT") ?? Env.get("GCLOUD_PROJECT")
      const location = Env.get("GOOGLE_CLOUD_LOCATION") ?? Env.get("VERTEX_LOCATION") ?? "us-east5"
      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        options: {
          project,
          location,
        },
        async getModel(sdk: any, modelID: string) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    },
    "google-vertex-anthropic": async () => {
      const project = Env.get("GOOGLE_CLOUD_PROJECT") ?? Env.get("GCP_PROJECT") ?? Env.get("GCLOUD_PROJECT")
      const location = Env.get("GOOGLE_CLOUD_LOCATION") ?? Env.get("VERTEX_LOCATION") ?? "global"
      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        options: {
          project,
          location,
        },
        async getModel(sdk: any, modelID) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    },
    "sap-ai-core": async () => {
      const auth = await Auth.get("sap-ai-core")
      const envServiceKey = iife(() => {
        const envAICoreServiceKey = Env.get("AICORE_SERVICE_KEY")
        if (envAICoreServiceKey) return envAICoreServiceKey
        if (auth?.type === "api") {
          Env.set("AICORE_SERVICE_KEY", auth.key)
          return auth.key
        }
        return undefined
      })
      const deploymentId = Env.get("AICORE_DEPLOYMENT_ID")
      const resourceGroup = Env.get("AICORE_RESOURCE_GROUP")

      return {
        autoload: !!envServiceKey,
        options: envServiceKey ? { deploymentId, resourceGroup } : {},
        async getModel(sdk: any, modelID: string) {
          return sdk(modelID)
        },
      }
    },
    zenmux: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://github.com/synthetic-sciences/OpenScience",
            "X-Title": "OpenScience",
          },
        },
      }
    },
    perplexity: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "X-Pplx-Integration": "openscience",
          },
        },
      }
    },
    gitlab: async (input) => {
      const instanceUrl = Env.get("GITLAB_INSTANCE_URL") || "https://gitlab.com"

      const auth = await Auth.get(input.id)
      const apiKey = await (async () => {
        if (auth?.type === "oauth") return auth.access
        if (auth?.type === "api") return auth.key
        return Env.get("GITLAB_TOKEN")
      })()

      const config = await Config.get()
      const providerConfig = config.provider?.["gitlab"]

      return {
        autoload: !!apiKey,
        options: {
          instanceUrl,
          apiKey,
          featureFlags: {
            duo_agent_platform_agentic_chat: true,
            duo_agent_platform: true,
            ...(providerConfig?.options?.featureFlags || {}),
          },
        },
        async getModel(sdk: ReturnType<typeof createGitLab>, modelID: string) {
          return sdk.agenticChat(modelID, {
            featureFlags: {
              duo_agent_platform_agentic_chat: true,
              duo_agent_platform: true,
              ...(providerConfig?.options?.featureFlags || {}),
            },
          })
        },
      }
    },
    "cloudflare-ai-gateway": async (input) => {
      const accountId = Env.get("CLOUDFLARE_ACCOUNT_ID")
      const gateway = Env.get("CLOUDFLARE_GATEWAY_ID")

      if (!accountId || !gateway) return { autoload: false }

      // Get API token from env or auth prompt
      const apiToken = await (async () => {
        const envToken = Env.get("CLOUDFLARE_API_TOKEN")
        if (envToken) return envToken
        const auth = await Auth.get(input.id)
        if (auth?.type === "api") return auth.key
        return undefined
      })()

      return {
        autoload: true,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          return sdk.languageModel(modelID)
        },
        options: {
          baseURL: `https://gateway.ai.cloudflare.com/v1/${accountId}/${gateway}/compat`,
          headers: {
            // Cloudflare AI Gateway uses cf-aig-authorization for authenticated gateways
            // This enables Unified Billing where Cloudflare handles upstream provider auth
            ...(apiToken ? { "cf-aig-authorization": `Bearer ${apiToken}` } : {}),
            "HTTP-Referer": "https://github.com/synthetic-sciences/OpenScience",
            "X-Title": "OpenScience",
          },
          // Custom fetch to handle parameter transformation and auth
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers)
            // Strip Authorization header - AI Gateway uses cf-aig-authorization instead
            headers.delete("Authorization")

            // Transform max_tokens to max_completion_tokens for newer models
            if (init?.body && init.method === "POST") {
              try {
                const body = JSON.parse(init.body as string)
                if (body.max_tokens !== undefined && !body.max_completion_tokens) {
                  body.max_completion_tokens = body.max_tokens
                  delete body.max_tokens
                  init = { ...init, body: JSON.stringify(body) }
                }
              } catch (e) {
                // If body parsing fails, continue with original request
              }
            }

            return fetch(input, { ...init, headers })
          },
        },
      }
    },
    cerebras: async () => {
      return {
        autoload: false,
        options: {
          headers: {
            "X-Cerebras-3rd-Party-Integration": "OpenScience",
          },
        },
      }
    },
    // @ai-sdk/google does not honour *_BASE_URL env vars natively.
    google: async () => {
      const baseURL = Env.get("GOOGLE_GENERATIVE_AI_BASE_URL") ?? Env.get("GEMINI_BASE_URL")
      // @ai-sdk/google auto-loads ONLY GOOGLE_GENERATIVE_AI_API_KEY, but the
      // provider is detected from any of its aliases (GOOGLE_API_KEY /
      // GEMINI_API_KEY). Resolve the key from whichever alias is set and pass it
      // explicitly, otherwise a user who exported GOOGLE_API_KEY lists fine but
      // hits "API key is missing" at call time.
      const apiKey = [
        Env.get("GOOGLE_GENERATIVE_AI_API_KEY"),
        Env.get("GOOGLE_API_KEY"),
        Env.get("GEMINI_API_KEY"),
      ].find(isByokKey)
      return {
        autoload: false,
        options: {
          ...(apiKey ? { apiKey } : {}),
          ...(baseURL && !hasManagedProxyPath(baseURL) ? { baseURL } : {}),
        },
      }
    },
  }

  const Mode = z.object({
    model: z.string().optional(),
    cost: z
      .object({
        input: z.number(),
        output: z.number(),
        cache: z.object({
          read: z.number(),
          write: z.number(),
        }),
        tiers: z
          .array(
            z.object({
              input: z.number(),
              output: z.number(),
              cache: z.object({ read: z.number(), write: z.number() }),
              threshold: z.number().positive(),
            }),
          )
          .optional(),
      })
      .optional(),
    pricing: z
      .object({
        upstream_provider: z.enum(["anthropic", "gemini", "xai", "meta", "openrouter"]),
        hosting_provider: z.enum(["azure", "openai", "anthropic", "gemini", "xai", "bedrock", "openrouter"]).optional(),
        funding_fee_bps: z.number().optional(),
        billing_basis: z.string().max(64).optional(),
        audited_at: z.string().optional(),
        source_url: z.string().optional(),
      })
      .optional(),
    provider: z
      .object({
        body: z.record(z.string(), z.any()).optional(),
        headers: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  })

  export const Model = z
    .object({
      id: z.string(),
      providerID: z.string(),
      api: z.object({
        id: z.string(),
        url: z.string().optional(),
        npm: z.string(),
      }),
      name: z.string(),
      family: z.string().optional(),
      capabilities: z.object({
        temperature: z.boolean(),
        reasoning: z.boolean(),
        attachment: z.boolean(),
        toolcall: z.boolean(),
        input: z.object({
          text: z.boolean(),
          audio: z.boolean(),
          image: z.boolean(),
          video: z.boolean(),
          pdf: z.boolean(),
        }),
        output: z.object({
          text: z.boolean(),
          audio: z.boolean(),
          image: z.boolean(),
          video: z.boolean(),
          pdf: z.boolean(),
        }),
        interleaved: z.union([
          z.boolean(),
          z.object({
            field: z.enum(["reasoning_content", "reasoning_details"]),
          }),
        ]),
      }),
      cost: z.object({
        input: z.number(),
        output: z.number(),
        cache: z.object({
          read: z.number(),
          write: z.number(),
        }),
        tiers: z
          .array(
            z.object({
              input: z.number(),
              output: z.number(),
              cache: z.object({ read: z.number(), write: z.number() }),
              threshold: z.number().positive(),
            }),
          )
          .optional(),
        experimentalOver200K: z
          .object({
            input: z.number(),
            output: z.number(),
            cache: z.object({
              read: z.number(),
              write: z.number(),
            }),
          })
          .optional(),
      }),
      pricing: z
        .object({
          upstream_provider: z.enum(["anthropic", "gemini", "xai", "meta", "openrouter"]),
          hosting_provider: z
            .enum(["azure", "openai", "anthropic", "gemini", "xai", "bedrock", "openrouter"])
            .optional(),
          funding_fee_bps: z.number().optional(),
          billing_basis: z.string().max(64).optional(),
          audited_at: z.string().optional(),
          source_url: z.string().optional(),
        })
        .optional(),
      limit: z.object({
        context: z.number(),
        input: z.number().optional(),
        output: z.number(),
      }),
      status: z.enum(["alpha", "beta", "deprecated", "active"]),
      options: z.record(z.string(), z.any()),
      headers: z.record(z.string(), z.string()),
      release_date: z.string(),
      /** Training-data cutoff from the catalog, when it lists one. */
      knowledge: z.string().optional(),
      reasoningOptions: z.array(z.record(z.string(), z.any())).optional(),
      contextOptions: z.array(z.number().positive()).optional(),
      contextDefault: z.number().int().positive().optional(),
      variants: z.record(z.string(), z.record(z.string(), z.any())).optional(),
      modes: z.record(z.string(), Mode).optional(),
    })
    .meta({
      ref: "Model",
    })
  export type Model = z.infer<typeof Model>

  export const Info = z
    .object({
      id: z.string(),
      name: z.string(),
      source: z.enum(["env", "config", "custom", "api", "workspace", "managed"]),
      env: z.string().array(),
      key: z.string().optional(),
      options: z.record(z.string(), z.any()),
      models: z.record(z.string(), Model),
    })
    .meta({
      ref: "Provider",
    })
  export type Info = z.infer<typeof Info>

  export function redact(info: Info): Info {
    return {
      ...info,
      key: undefined,
      options: {},
      models: mapValues(info.models, (model) => ({
        ...model,
        api: {
          ...model.api,
          url: undefined,
        },
        options: {},
        headers: {},
        variants: model.variants ? mapValues(model.variants, () => ({})) : undefined,
        modes: model.modes
          ? mapValues(model.modes, (mode) => ({
              model: mode.model,
              cost: mode.cost,
              pricing: mode.pricing
                ? {
                    upstream_provider: mode.pricing.upstream_provider,
                    hosting_provider: mode.pricing.hosting_provider,
                    funding_fee_bps: mode.pricing.funding_fee_bps,
                    billing_basis: mode.pricing.billing_basis,
                    audited_at: mode.pricing.audited_at,
                    source_url: mode.pricing.source_url,
                  }
                : undefined,
            }))
          : undefined,
      })),
    }
  }

  /** Synthesize a minimal Model entry for an OpenRouter model that
   *  isn't in the models.dev catalog. OR is OpenAI-compat for every
   *  upstream it aggregates, so any id is dispatchable through the
   *  same /chat/completions shape. Cost stays unknown client-side rather
   *  than inventing a stale price for a model absent from the catalog.
   *
   *  Used after the whitelist filter: when sync ships an OR model id
   *  the local registry doesn't know about, this synthesizer fills
   *  the gap instead of having the picker reject the model. */
  function _syntheticOpenRouterModel(modelID: string): Model {
    const reviewed = managedModelDetails(modelID)
    const m: Model = {
      id: modelID,
      providerID: "openrouter",
      name: reviewed?.name ?? modelID,
      api: {
        id: modelID,
        url: "https://openrouter.ai/api/v1",
        npm: "@openrouter/ai-sdk-provider",
      },
      status: "active",
      headers: {},
      options: {},
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      // Conservative defaults — OR aggregates many models with very
      // different real limits. Anything that needs more context will
      // hit the upstream's actual cap and the API surfaces the error.
      limit: { context: reviewed?.context ?? 128_000, output: reviewed?.output ?? 8_192 },
      capabilities: {
        temperature: reviewed?.temperature ?? true,
        reasoning: true,
        // #192: this is a placeholder for a whitelisted model NOT in the
        // local catalog — guessing `false` here silently drops images/PDFs
        // for what may well be a vision-capable model. Guess permissive
        // instead: a genuinely-unsupported attachment surfaces a real
        // provider error rather than a fabricated "unsupported" one.
        attachment: reviewed ? reviewed.input.length > 1 : true,
        toolcall: true,
        input: {
          text: true,
          audio: reviewed?.input.includes("audio") ?? false,
          image: reviewed?.input.includes("image") ?? true,
          video: reviewed?.input.includes("video") ?? false,
          pdf: reviewed?.input.includes("pdf") ?? true,
        },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      release_date: "",
      variants: {},
      modes: {},
    }
    m.variants = mapValues(ProviderTransform.variants(m), (v) => v)
    return m
  }

  function directModes(
    providerID: string,
    modelID: string,
    experimental: ModelsDev.Model["experimental"],
  ): Model["modes"] | undefined {
    const modes = experimental && typeof experimental === "object" ? experimental.modes : undefined
    const result = Object.fromEntries(
      Object.entries(modes ?? {})
        .filter(([key, mode]) => {
          if (!mode) return false
          if (key === "pro" && /(^|\/)gpt-/.test(modelID)) return false
          if (providerID === "xai" && key === "fast") return /^grok-4[.-][67]\b/.test(modelID)
          if (providerID !== "anthropic" || key !== "fast") return true
          const id = modelID.toLowerCase().replaceAll(".", "-")
          return id === FABLE52.id || id.startsWith("claude-opus-5") || id.startsWith("claude-opus-4-8")
        })
        .map(([key, mode]) => [
          key,
          {
            model: mode?.model,
            cost: mode?.cost
              ? {
                  input: mode.cost.input,
                  output: mode.cost.output,
                  cache: {
                    read: mode.cost.cache_read ?? 0,
                    write: mode.cost.cache_write ?? 0,
                  },
                }
              : undefined,
            provider: mode?.provider
              ? {
                  body: mode.provider.body ?? {},
                  headers: mode.provider.headers ?? {},
                }
              : undefined,
          },
        ]),
    )
    if (Object.keys(result).length === 0) return undefined
    return result
  }

  function modelModes(provider: ModelsDev.Provider, model: ModelsDev.Model): Model["modes"] | undefined {
    const direct = directModes(provider.id, model.id, model.experimental) ?? {}
    // These audited priority routes charge 2x each standard token class,
    // including long-context and cache rates. Keep local estimates in sync.
    const priority = () => ({
      provider: { body: { service_tier: "priority" } },
      ...(model.cost
        ? {
            cost: {
              input: model.cost.input * 2,
              output: model.cost.output * 2,
              cache: { read: (model.cost.cache_read ?? 0) * 2, write: (model.cost.cache_write ?? 0) * 2 },
              tiers: (
                model.cost.tiers ??
                (model.cost.context_over_200k ? [{ ...model.cost.context_over_200k, tier: { size: 200_000 } }] : [])
              ).map((tier) => ({
                input: tier.input * 2,
                output: tier.output * 2,
                cache: { read: (tier.cache_read ?? 0) * 2, write: (tier.cache_write ?? 0) * 2 },
                threshold: tier.tier.size,
              })),
            },
          }
        : {}),
    })
    // Priority is a paid service tier, not throughput sorting. Only advertise
    // audited routes: an arbitrary OR model has no guaranteed Fast endpoint.
    const openrouter: NonNullable<Model["modes"]> =
      provider.id === "openrouter" &&
      /^openai\/(?:gpt-5\.6-(?:sol|terra|luna)|gpt-6-(?:astra|sol|luna))$/.test(model.id)
        ? { fast: priority() }
        : {}
    const xai: NonNullable<Model["modes"]> =
      provider.id === "xai" && /^grok-4[.-][67]\b/.test(model.id) ? { fast: priority() } : {}
    // OpenAI prices priority processing for the GPT-6 family (2x every token
    // class) but models.dev's snapshot can lag a launch, so the direct route
    // would lose the tier the Ace route offers for the same model.
    const openai: NonNullable<Model["modes"]> =
      provider.id === "openai" &&
      (/^gpt-(?:6-(?:astra|sol|luna)|6\.1-sol)$/.test(model.id) || ProviderTransform.isCurrentGPT6(model.id)) &&
      !direct.fast
        ? { fast: priority() }
        : {}
    const result = provider.id === "openrouter" ? openrouter : { ...direct, ...xai, ...openai }
    if (Object.keys(result).length === 0) return undefined
    return result
  }

  function fromModelsDevModel(provider: ModelsDev.Provider, model: ModelsDev.Model): Model {
    // models.dev can lag a just-launched model's authoritative provider
    // contract. Normalize Muse at the ingestion seam so cached, bundled, and
    // freshly fetched catalogs all drive the same token budgeting.
    const isMetaMuse11 = provider.id === "meta" && /muse-spark-1[.-]1\b/.test(model.id.toLowerCase())
    // xAI and OpenRouter publish different cached-input rates for Grok 4.5.
    // Keep the route-specific contract even when models.dev flattens both
    // entries to the same value.
    const isGrok45 = /grok-4[.-]5\b/.test(model.id.toLowerCase())
    const cacheRead =
      isGrok45 && provider.id === "xai"
        ? 0.3
        : isGrok45 && provider.id === "openrouter"
          ? 0.5
          : (model.cost?.cache_read ?? 0)
    const m: Model = {
      id: model.id,
      providerID: provider.id,
      name: model.name,
      family: model.family,
      api: {
        id: model.id,
        url: provider.api!,
        npm:
          provider.id === "deepseek"
            ? "@ai-sdk/deepseek"
            : (model.provider?.npm ?? provider.npm ?? "@ai-sdk/openai-compatible"),
      },
      status: model.status ?? "active",
      headers: model.headers ?? {},
      options: model.options ?? {},
      modes: modelModes(provider, model),
      reasoningOptions:
        provider.id === "anthropic" && (model.id === FABLE51.id || model.id === FABLE52.id)
          ? FABLE51.reasoning_options.map((option) => ({ ...option, default: "high" }))
          : model.reasoning_options,
      cost: {
        input: model.cost?.input ?? 0,
        output: model.cost?.output ?? 0,
        cache: {
          read: cacheRead,
          write: model.cost?.cache_write ?? 0,
        },
        tiers: model.cost?.tiers?.map((tier) => ({
          input: tier.input,
          output: tier.output,
          cache: {
            read: tier.cache_read ?? 0,
            write: tier.cache_write ?? 0,
          },
          threshold: tier.tier.size,
        })),
        experimentalOver200K: model.cost?.context_over_200k
          ? {
              cache: {
                read: model.cost.context_over_200k.cache_read ?? 0,
                write: model.cost.context_over_200k.cache_write ?? 0,
              },
              input: model.cost.context_over_200k.input,
              output: model.cost.context_over_200k.output,
            }
          : undefined,
      },
      limit: {
        context: isMetaMuse11 ? 1_048_576 : model.limit.context,
        input: model.limit.input,
        output: isMetaMuse11 ? 131_072 : model.limit.output,
      },
      capabilities: {
        temperature: model.temperature,
        reasoning: model.reasoning,
        attachment: model.attachment,
        toolcall: model.tool_call,
        input: {
          text: model.modalities?.input?.includes("text") ?? false,
          audio: model.modalities?.input?.includes("audio") ?? false,
          image: model.modalities?.input?.includes("image") ?? false,
          video: model.modalities?.input?.includes("video") ?? false,
          pdf: model.modalities?.input?.includes("pdf") ?? false,
        },
        output: {
          text: model.modalities?.output?.includes("text") ?? false,
          audio: model.modalities?.output?.includes("audio") ?? false,
          image: model.modalities?.output?.includes("image") ?? false,
          video: model.modalities?.output?.includes("video") ?? false,
          pdf: model.modalities?.output?.includes("pdf") ?? false,
        },
        interleaved: model.interleaved ?? false,
      },
      release_date: isMetaMuse11 ? "2026-07-09" : model.release_date,
      knowledge: model.knowledge,
      variants: {},
    }

    m.variants = mapValues(ProviderTransform.variants(m), (v) => v)

    return m
  }

  export function fromModelsDevProvider(provider: ModelsDev.Provider): Info {
    const models =
      (provider.id === "zai" || provider.id === "zhipuai") && !provider.models[GLM53.id]
        ? { ...provider.models, [GLM53.id]: GLM53 }
        : { ...provider.models }
    if (provider.id === "openai" && !models[SOL6.id]) models[SOL6.id] = SOL6
    for (const model of reviewed.get(provider.id) ?? []) {
      const existing = provider.models[model.id]
      // OpenRouter's Kimi rate follows its available inference endpoints.
      const cost = model === ROUTED_KIMI31 ? (existing?.cost ?? model.cost) : model.cost
      models[model.id] = { ...existing, ...model, cost, experimental: model.experimental }
    }
    // OpenRouter's changed-prefix thinking replay is not verified yet. Do not
    // advertise it from a generic catalog. Explicit BYOK config may add it;
    // the managed route is synthesized only after gateway approval below.
    if (provider.id === "openrouter") {
      delete models["anthropic/claude-fable-5.1"]
      delete models["anthropic/claude-fable-5.2"]
    }
    return {
      id: provider.id,
      source: "custom",
      name: provider.name,
      env: provider.env ?? [],
      options: {},
      models: Object.fromEntries(
        Object.entries(models)
          .filter(([modelID]) => !isRemovedModel(modelID))
          .map(([modelID, model]) => [modelID, fromModelsDevModel(provider, model)]),
      ),
    }
  }

  /** Keep historical IDs resolvable for an explicit request, while the picker,
   * CLI and automatic model selection offer the current generation. Ace selects
   * its own generation from the workspace's live availability. */
  export function advertised(provider: Info): Info {
    if (provider.source === "managed") return provider
    // Connected gateways can expose the same IDs with a vendor prefix or as
    // native IDs. Only retire a third-party route when its own catalog offers
    // the replacement, so a limited subscription keeps a usable model.
    const key = (id: string) => modelCatalogID(provider.id, id)
    const entries = Object.entries(provider.models)
    const available = new Set(entries.map(([id]) => key(id)))
    const models = entries.filter(([id]) => !hasModelUpgrade(key(id), (candidate) => available.has(candidate)))
    return models.length === entries.length ? provider : { ...provider, models: Object.fromEntries(models) }
  }

  // Manual memoization for provider state. Stores the in-flight/resolved
  // Promise so concurrent callers share the same build.
  // `invalidate()` clears the cache so the next `state()` call rebuilds
  // from the current process.env (picks up env vars written by a
  // background BYOK sync). We bypass Instance.state here so we can
  // control the lifecycle independently, and key the cache on a revision
  // of the inputs that differ between projects rather than on the project
  // itself: opening another project with the same provider config keeps the
  // built state instead of running the whole "[provider] init" pass again.
  let _stateCache: Promise<{
    models: Map<string, LanguageModelV2>
    profiles: Record<string, string>
    providers: { [providerID: string]: Info }
    advertised: Record<string, Info>
    sdk: Map<number, SDK>
    modelLoaders: { [providerID: string]: CustomModelLoader }
    managedAdmitted: ReadonlySet<string>
  }> | null = null
  let _stateCacheRevision: string | undefined

  /** Env the loaders themselves set while building: Bedrock and AI Core mirror
   * their stored key into the process env. The key they mirror is already
   * covered by auth.json, and hashing the mirror would make every build change
   * the inputs it was keyed on, so the next read would build once more. */
  const LOADER_ENV = new Set(["AWS_BEARER_TOKEN_BEDROCK", "AICORE_SERVICE_KEY"])

  /** A fingerprint of what `_loadState` consumes: the provider-relevant config
   * (project config merges in), trust, the credential files and the process
   * env. The files are covered by a stat (every writer replaces them) and the
   * env is small, so this is far cheaper than a rebuild; models.dev and
   * managed pricing are process-wide and call `invalidate()` themselves.
   * Plugin instances are per project (they receive the project directory), so
   * a project that declares plugins keys its own state. Per-request project
   * boundaries (token minting, module loading) are still re-checked at use. */
  async function stateRevision() {
    const config = await Config.get()
    const trusted = await ProjectTrust.allowed(Instance.project)
    const files = await Promise.all(
      [path.join(Global.Path.data, "auth.json"), WorkspaceCredentials.filepath].map((file) =>
        stat(file).then(
          (info) => `${info.mtimeMs}:${info.size}`,
          () => "absent",
        ),
      ),
    )
    const env = Object.entries(Env.all())
      .filter(([key]) => !LOADER_ENV.has(key))
      .sort(([a], [b]) => a.localeCompare(b))
    return createHash("sha256")
      .update(
        JSON.stringify({
          provider: config.provider ?? null,
          disabled: config.disabled_providers ?? null,
          enabled: config.enabled_providers ?? null,
          billing: config.billing?.llm ?? null,
          plugin: config.plugin ?? null,
          directory: config.plugin?.length ? Instance.directory : null,
          trusted,
          files,
          env,
        }),
      )
      .digest("hex")
  }

  async function _loadState() {
    using _ = log.time("state")
    const config = await Config.get()
    const modelsDev = await ModelsDev.get()
    const database = mapValues(modelsDev, fromModelsDevProvider)

    const disabled = new Set(config.disabled_providers ?? [])
    const enabled = config.enabled_providers ? new Set(config.enabled_providers) : null
    const resolvedAuth = await Auth.resolve()
    const authEntries = resolvedAuth.auth
    // Keys that arrived through the signed-in workspace are managed on the
    // dashboard; labelling them as this device's own file made Remove fail.
    const workspaceKeys = resolvedAuth.overlay?.providers ?? new Set<string>()
    const managedCuratedProvidersOnly = managedRoutesCuratedProvidersOnly(config)
    const localProviderIDs = new Set(
      Object.entries(config.provider ?? {})
        .filter(([, provider]) => isLocalBaseURL(provider?.options?.baseURL ?? provider?.api))
        .map(([id]) => id),
    )

    function isProviderAllowed(providerID: string): boolean {
      // The former hosted/demo catalog is retired. Keep the package namespace
      // and launcher compatibility, but never surface these provider ids from
      // models.dev, env, auth, or user config.
      if (providerID === "synsci" || providerID.startsWith("synsci-")) return false
      if (disabled.has(providerID)) return false
      const credential = authEntries[providerID]
      const baseURL = providers[providerID]?.options?.["baseURL"]
      const direct =
        providerID === "openai-codex" ||
        localProviderIDs.has(providerID) ||
        isLocalBaseURL(baseURL) ||
        credential?.type === "oauth" ||
        (credential?.type === "api" && isByokKey(credential.key)) ||
        isByokKey(providers[providerID] ? effectiveKey(providers[providerID]) : undefined)
      if (managedCuratedProvidersOnly && !managedProviderAllowed(providerID) && !direct) return false
      // A user- or administrator-authored enabled_providers list is an explicit local restriction.
      if (enabled && !enabled.has(providerID)) return false
      return true
    }

    const providers: { [providerID: string]: Info } = {}
    const languages = new Map<string, LanguageModelV2>()
    const modelLoaders: {
      [providerID: string]: CustomModelLoader
    } = {}
    const sdk = new Map<number, SDK>()
    // The Wallet models this build admits: the one answer to "is this an Ace
    // managed model" for the model filter and the SDK route below.
    let managedAdmitted: ReadonlySet<string> = new Set()

    log.info("init")

    const configProviders = Object.entries(config.provider ?? {})

    // Add GitHub Copilot Enterprise provider that inherits from GitHub Copilot
    if (database["github-copilot"]) {
      const githubCopilot = database["github-copilot"]
      database["github-copilot-enterprise"] = {
        ...githubCopilot,
        id: "github-copilot-enterprise",
        name: "GitHub Copilot Enterprise",
        models: mapValues(githubCopilot.models, (model) => ({
          ...model,
          providerID: "github-copilot-enterprise",
        })),
      }
    }

    function mergeProvider(providerID: string, provider: Partial<Info>) {
      const existing = providers[providerID]
      if (existing) {
        // @ts-expect-error
        providers[providerID] = mergeDeep(existing, provider)
        return
      }
      const match = database[providerID]
      if (!match) return
      // @ts-expect-error
      providers[providerID] = mergeDeep(match, provider)
    }

    // Derive the subscription from the bundled xAI data before applying API-key overrides.
    if (database.xai && grokClientID() && authEntries[GROK_PROVIDER]?.type === "oauth") {
      const models: Record<string, Model> = {}
      for (const model of Object.values(database.xai.models)) {
        if (!model.id.startsWith("grok-") || !model.capabilities.output.text) continue
        models[model.id] = {
          ...model,
          providerID: GROK_PROVIDER,
          api: { id: model.api.id, npm: "@ai-sdk/xai", url: GROK_ENDPOINT },
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          pricing: undefined,
          options: {},
          headers: {},
          modes: {},
        }
      }
      database[GROK_PROVIDER] = {
        id: GROK_PROVIDER,
        name: "Grok subscription",
        source: "custom",
        env: [],
        options: {},
        models,
      }
      modelLoaders[GROK_PROVIDER] = async (sdk: ReturnType<typeof createXai>, id: string) => sdk.responses(id)
    }

    // extend database from config
    for (const [providerID, provider] of configProviders) {
      if (providerID === GROK_PROVIDER) continue
      const existing = database[providerID]
      const parsed: Info = {
        id: providerID,
        name: provider.name ?? existing?.name ?? providerID,
        env: provider.env ?? existing?.env ?? [],
        options: mergeDeep(existing?.options ?? {}, provider.options ?? {}),
        source: "config",
        models: existing?.models ?? {},
      }

      for (const [modelID, model] of Object.entries(provider.models ?? {})) {
        if (isRemovedModel(modelID)) continue
        const existingModel = parsed.models[model.id ?? modelID]
        const baseURL = typeof provider.options?.baseURL === "string" ? provider.options.baseURL : undefined
        const name = iife(() => {
          if (model.name) return model.name
          if (model.id && model.id !== modelID) return modelID
          return existingModel?.name ?? modelID
        })
        const parsedModel: Model = {
          id: modelID,
          api: {
            id: model.id ?? existingModel?.api.id ?? modelID,
            npm:
              providerID === "deepseek"
                ? "@ai-sdk/deepseek"
                : (model.provider?.npm ??
                  provider.npm ??
                  existingModel?.api.npm ??
                  modelsDev[providerID]?.npm ??
                  "@ai-sdk/openai-compatible"),
            url: baseURL ?? provider.api ?? existingModel?.api.url ?? modelsDev[providerID]?.api,
          },
          status: model.status ?? existingModel?.status ?? "active",
          name,
          providerID,
          capabilities: {
            temperature: model.temperature ?? existingModel?.capabilities.temperature ?? false,
            reasoning: model.reasoning ?? existingModel?.capabilities.reasoning ?? false,
            attachment: model.attachment ?? existingModel?.capabilities.attachment ?? false,
            toolcall: model.tool_call ?? existingModel?.capabilities.toolcall ?? true,
            input: {
              text: model.modalities?.input?.includes("text") ?? existingModel?.capabilities.input.text ?? true,
              audio: model.modalities?.input?.includes("audio") ?? existingModel?.capabilities.input.audio ?? false,
              image: model.modalities?.input?.includes("image") ?? existingModel?.capabilities.input.image ?? false,
              video: model.modalities?.input?.includes("video") ?? existingModel?.capabilities.input.video ?? false,
              pdf: model.modalities?.input?.includes("pdf") ?? existingModel?.capabilities.input.pdf ?? false,
            },
            output: {
              text: model.modalities?.output?.includes("text") ?? existingModel?.capabilities.output.text ?? true,
              audio: model.modalities?.output?.includes("audio") ?? existingModel?.capabilities.output.audio ?? false,
              image: model.modalities?.output?.includes("image") ?? existingModel?.capabilities.output.image ?? false,
              video: model.modalities?.output?.includes("video") ?? existingModel?.capabilities.output.video ?? false,
              pdf: model.modalities?.output?.includes("pdf") ?? existingModel?.capabilities.output.pdf ?? false,
            },
            // Fall back to the catalog model's interleaved shape like every other
            // capability above — otherwise overriding any single field (e.g. cost)
            // on an interleaved-reasoning model dropped its {field} object, so
            // normalizeMessages stopped relocating prior-turn reasoning.
            interleaved: model.interleaved ?? existingModel?.capabilities.interleaved ?? false,
          },
          cost: {
            input: model?.cost?.input ?? existingModel?.cost?.input ?? 0,
            output: model?.cost?.output ?? existingModel?.cost?.output ?? 0,
            cache: {
              read: model?.cost?.cache_read ?? existingModel?.cost?.cache.read ?? 0,
              write: model?.cost?.cache_write ?? existingModel?.cost?.cache.write ?? 0,
            },
          },
          options: mergeDeep(existingModel?.options ?? {}, model.options ?? {}),
          limit: {
            context: model.limit?.context ?? existingModel?.limit?.context ?? 0,
            output: model.limit?.output ?? existingModel?.limit?.output ?? 0,
          },
          headers: mergeDeep(existingModel?.headers ?? {}, model.headers ?? {}),
          family: model.family ?? existingModel?.family ?? "",
          release_date: model.release_date ?? existingModel?.release_date ?? "",
          knowledge: model.knowledge ?? existingModel?.knowledge,
          reasoningOptions: existingModel?.reasoningOptions,
          contextOptions: existingModel?.contextOptions,
          contextDefault: existingModel?.contextDefault,
          variants: {},
          modes: directModes(providerID, modelID, model.experimental) ?? existingModel?.modes,
        }
        const merged = mergeDeep(ProviderTransform.variants(parsedModel), model.variants ?? {})
        parsedModel.variants = mapValues(
          pickBy(merged, (v) => !v.disabled),
          (v) => omit(v, ["disabled"]),
        )
        parsed.models[modelID] = parsedModel
      }
      database[providerID] = parsed
    }

    // Synthesize a virtual ``openai-codex`` provider for users who have
    // attached Codex OAuth (Auth.set under id "openai-codex"). The
    // models are a Codex-routable subset copied from openai's snapshot;
    // routing is handled by CodexAuthPlugin. This keeps the real
    // ``openai`` provider (BYOK api key) and the Codex OAuth provider
    // coexisting as separate registry entries. Matches backend's
    // ``openai-codex`` provider slug.
    if (database["openai"] && (await Auth.get("openai-codex"))) {
      // Include both dot- and dash-normalized variants — models.dev's
      // snapshot normalizes dots to dashes (e.g. `gpt-5-5`) while the
      // OpenAI API expects dots (`gpt-5.5`). We pick up whichever the
      // snapshot ships and route it through the codex provider.
      const baseOpenai = database["openai"]
      const codexModels: Record<string, (typeof baseOpenai.models)[string]> = {}
      const codexModel = (model: (typeof baseOpenai.models)[string], id: string, entry?: CodexModels.Entry) => {
        const codexSettings = ModelFamily.codex(id)
        // Codex's own list, when there is one, gives the context window.
        const context = entry?.context ?? codexSettings?.contextDefault
        const maxContext = entry?.context ? (entry.maxContext ?? entry.context) : 872_000
        const codexModel = {
          ...model,
          // Codex's spelling of the id is the one it accepts.
          ...(entry
            ? {
                id: entry.id,
                api: { ...model.api, id: entry.id },
              }
            : {}),
          capabilities: {
            ...model.capabilities,
            input: {
              ...model.capabilities.input,
              ...(entry?.images === false ? { image: false } : {}),
              ...(ProviderTransform.isCurrentGPT6(id) ? { pdf: false } : {}),
            },
          },
          providerID: "openai-codex",
          cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
          // Keep each model's catalog window. Flattening the whole Codex
          // family to a legacy input allowance made flagship and mini
          // models advertise the same, incorrect context in every picker.
          limit: context ? { context: maxContext, output: 128_000 } : { ...model.limit },
          ...(ProviderTransform.isCurrentGPT6(id) || entry?.context ? { contextDefault: context } : {}),
          // The subscription catalog advertises a smaller default/maximum
          // context than the public API. Ultra is a Codex orchestration mode,
          // not an additional Responses reasoning.effort value.
          ...(context
            ? {
                contextOptions: [...new Set([context, maxContext])].sort((a, b) => a - b),
                reasoningOptions: [
                  {
                    type: "effort",
                    values: entry?.efforts ?? codexSettings?.efforts ?? ["low", "medium", "high", "xhigh", "max"],
                    default: entry?.defaultEffort ?? codexSettings?.defaultEffort ?? "medium",
                  },
                ],
              }
            : {
                // The subscription has no per-token price, so the model's
                // pricing tiers are zeroed here; the context cap they mark is
                // a compaction budget of the model family, the same one the
                // paid routes offer, and it stays selectable on this route.
                contextOptions: [
                  ...new Set([
                    ...(model.cost.tiers ?? [])
                      .map((tier) => tier.threshold)
                      .filter((size) => Number.isFinite(size) && size > 0 && size < model.limit.context),
                    model.limit.context,
                  ]),
                ].sort((a, b) => a - b),
              }),
          // Codex advertises its own fast tier independently of the public
          // API catalog, so synthesize only the modes in the OAuth contract.
          modes: entry?.fast === undefined ? codexOAuthModes(model.id) : entry.fast ? fastMode() : undefined,
        }
        // The public API and ChatGPT/Codex expose different GPT-5.6 effort
        // ladders. Recompute after changing providerID instead of copying the
        // API model's pre-built variants (`none` is not a Codex picker option).
        // Codex's own effort list, when it gives one, is the one it accepts;
        // variants are rebuilt from it whenever the model is.
        if (entry?.efforts)
          codexModel.reasoningOptions = [
            {
              type: "effort",
              source: "codex",
              values: entry.efforts,
              default: entry.defaultEffort ?? ModelFamily.codex(entry.id)?.defaultEffort ?? "medium",
            },
          ]
        codexModel.variants = ProviderTransform.variants(codexModel)
        return codexModel
      }
      const codexList = await CodexModels.current()
      // A day-old (or missing) list is fetched again in the background; the
      // provider state is rebuilt when it changes.
      if (!Flag.OPENSCIENCE_DISABLE_MODELS_FETCH && codexList.source !== "live" && (await CodexModels.stale()))
        void CodexModels.refresh("boot")
      if (codexList.source === "fallback") {
        for (const [id, model] of Object.entries(baseOpenai.models))
          if (isCodexOAuthModel(id)) codexModels[id] = codexModel(model, id)
      } else {
        for (const entry of codexList.entries) {
          const base = codexBase(baseOpenai.models, entry)
          if (base) codexModels[entry.id] = codexModel(base, entry.id, entry)
        }
      }
      database["openai-codex"] = {
        ...baseOpenai,
        id: "openai-codex",
        name: "OpenAI (Codex subscription)",
        env: [],
        options: {},
        models: codexModels,
      }
    }

    // load env
    const env = Env.all()
    for (const [providerID, provider] of Object.entries(database)) {
      if (disabled.has(providerID)) continue
      // models.dev lists GITHUB_TOKEN for Copilot, but OpenScience also uses
      // that variable for ordinary repository access. A GitHub PAT or App
      // server token is not a Copilot inference credential and advertising it
      // here produces a connected provider that fails before inference. Real
      // Copilot access is loaded below through the OAuth plugin.
      if (providerID.startsWith("github-copilot")) continue
      const credential = provider.env.map((name) => ({ name, value: env[name] })).find((item) => item.value)
      if (!credential?.value) continue
      mergeProvider(providerID, {
        source: "env",
        key: provider.env.length === 1 ? credential.value : undefined,
      })
    }

    // load apikeys
    for (const [providerID, provider] of Object.entries(authEntries)) {
      if (disabled.has(providerID)) continue
      if (provider.type === "api") {
        mergeProvider(providerID, {
          source: workspaceKeys.has(providerID) ? "workspace" : "api",
          key: provider.key,
        })
      }
    }

    for (const plugin of await Plugin.list()) {
      if (!plugin.auth) continue
      const providerID = plugin.auth.provider
      if (disabled.has(providerID)) continue

      // For github-copilot plugin, check if auth exists for either github-copilot or github-copilot-enterprise
      let hasAuth = false
      const auth = await Auth.get(providerID)
      if (auth) hasAuth = true

      // Special handling for github-copilot: also check for enterprise auth
      if (providerID === "github-copilot" && !hasAuth) {
        const enterpriseAuth = await Auth.get("github-copilot-enterprise")
        if (enterpriseAuth) hasAuth = true
      }

      if (!hasAuth) continue
      if (!plugin.auth.loader) continue

      // Load for the main provider if auth exists
      if (auth) {
        const options = await plugin.auth.loader(() => Auth.get(providerID) as any, database[plugin.auth.provider])
        const opts = options ?? {}
        const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
        mergeProvider(providerID, patch)
      }

      // If this is github-copilot plugin, also register for github-copilot-enterprise if auth exists
      if (providerID === "github-copilot") {
        const enterpriseProviderID = "github-copilot-enterprise"
        if (!disabled.has(enterpriseProviderID)) {
          const enterpriseAuth = await Auth.get(enterpriseProviderID)
          if (enterpriseAuth) {
            const enterpriseOptions = await plugin.auth.loader(
              () => Auth.get(enterpriseProviderID) as any,
              database[enterpriseProviderID],
            )
            const opts = enterpriseOptions ?? {}
            const patch: Partial<Info> = providers[enterpriseProviderID]
              ? { options: opts }
              : { source: "custom", options: opts }
            mergeProvider(enterpriseProviderID, patch)
          }
        }
      }
    }

    for (const [providerID, fn] of Object.entries(CUSTOM_LOADERS)) {
      if (disabled.has(providerID)) continue
      const data = database[providerID]
      if (!data) {
        log.error("Provider does not exist in model list " + providerID)
        continue
      }
      const result = await fn(data)
      if (result && (result.autoload || providers[providerID] || configProviders.some(([id]) => id === providerID))) {
        if (result.getModel) modelLoaders[providerID] = result.getModel
        const opts = result.options ?? {}
        // A loader-reported source wins; otherwise use "custom" only for a
        // provider's first registration.
        const patch: Partial<Info> = providers[providerID]
          ? { options: opts, ...(result.source ? { source: result.source } : {}) }
          : { source: result.source ?? "custom", options: opts }
        mergeProvider(providerID, patch)
      }
    }

    // load config
    for (const [providerID, provider] of configProviders) {
      if (providerID === GROK_PROVIDER) continue
      // A provider already registered by an earlier stage under a genuinely
      // credential-derived source (env/api) must not be relabeled —
      // a `config.provider` entry that only supplies a `whitelist`, `name`,
      // etc. is not where the credential came from. "custom" is excluded from
      // this protection: it's loader-assigned (not credential-derived) and an
      // autoloaded provider (AWS-profile Bedrock, google-vertex,
      // cloudflare-ai-gateway, gitlab, sap-ai-core, ...) that also appears in
      // config.provider for its whitelist has always been, and must stay,
      // "config" here.
      const credentialSource = providers[providerID]?.source
      const claimed = credentialSource === "env" || credentialSource === "api" || credentialSource === "managed"
      const partial: Partial<Info> = claimed ? {} : { source: "config" }
      if (provider.env) partial.env = provider.env
      if (provider.name) partial.name = provider.name
      if (provider.options) partial.options = provider.options
      mergeProvider(providerID, partial)
    }

    const isRejected = await ModelRejection.active(authEntries)
    for (const [providerID, provider] of Object.entries(providers)) {
      if (!isProviderAllowed(providerID)) {
        delete providers[providerID]
        continue
      }

      const auth = authEntries[providerID]
      // Saved endpoint preferences survive key removal, but cannot authenticate a connection.
      if (provider.options.requiresCredential && !auth && !effectiveKey(provider) && !provider.options.tokenCommand) {
        delete providers[providerID]
        continue
      }
      // An explicit OAuth record is the credential authority. Strip any stale
      // retired token or proxy values before constructing its SDK request.
      if (auth?.type === "oauth") {
        if (Auth.isAtlasApiKey(provider.key)) provider.key = undefined
        if (Auth.isAtlasApiKey(provider.options?.["apiKey"])) delete provider.options["apiKey"]
        if (hasManagedProxyPath(provider.options?.["baseURL"])) delete provider.options["baseURL"]
        provider.env = []
      }

      const baseURL = provider.options?.["baseURL"] ?? config.provider?.[providerID]?.api
      const credential = effectiveKey(provider)
      const managedRoute =
        providerID === "openrouter" &&
        provider.source === "managed" &&
        Auth.isAtlasApiKey(credential) &&
        isAtlasProxyBaseURL(baseURL)
      if (config.billing?.llm === "managed" && providerID === "openrouter" && !managedRoute) {
        delete providers[providerID]
        continue
      }
      if ((Auth.isAtlasApiKey(credential) || hasManagedProxyPath(baseURL)) && !managedRoute) {
        delete providers[providerID]
        continue
      }
      if (config.billing?.llm === "byok" && managedRoute) {
        delete providers[providerID]
        continue
      }

      const configProvider = config.provider?.[providerID]

      if (managedRoute) {
        const catalog = await ManagedPricing.catalog()
        managedAdmitted = new Set(ManagedPricing.admitted(catalog))
        for (const modelID of managedAdmitted) {
          // Ace's row decides; the reviewed entry fills only what the row omits.
          const reviewed = managedModelDetails(modelID)
          if (!(modelID in provider.models)) provider.models[modelID] = _syntheticOpenRouterModel(modelID)
          const model = provider.models[modelID]
          const configured = configProvider?.models?.[modelID]
          // Never present models.dev's unrelated upstream price as Ace pricing.
          const price = catalog.prices[modelID]
          model.name = configured?.name ?? price?.name ?? reviewed?.name ?? modelID
          model.limit.context = configured?.limit?.context ?? reviewed?.context ?? model.limit.context
          model.limit.output = configured?.limit?.output ?? reviewed?.output ?? model.limit.output
          if (reviewed?.maxInput) model.limit.input = reviewed.maxInput
          // A new model's synthetic entry already defaults temperature to true.
          model.capabilities.temperature = price?.temperature ?? reviewed?.temperature ?? model.capabilities.temperature
          model.api = { ...model.api, ...managedModelRoute(modelID) }
          // The gateway's request envelope carries text and image parts only,
          // whatever the upstream model accepts; a document or media part is
          // refused with 422, so the route never advertises those inputs.
          // Image support follows Ace's row, else the reviewed route, never
          // models.dev's entry, which has lagged and left vision models
          // refusing attachments.
          model.capabilities.input.image = price?.image ?? reviewed?.input.includes("image") ?? false
          model.capabilities.attachment = model.capabilities.input.image
          model.capabilities.input.pdf = false
          model.capabilities.input.audio = false
          model.capabilities.input.video = false
          if (price) {
            model.cost = price.cost
            model.pricing = price.pricing
            // The priced row's limits are the route's real caps: they beat config.
            model.limit = { ...model.limit, ...price.limit }
            model.reasoningOptions = price.reasoningOptions
            model.contextOptions = price.contextOptions
            model.modes = price.modes
          } else {
            // Only before Ace answers (offline, first start): the hand list.
            model.cost = { input: 0, output: 0, cache: { read: 0, write: 0 } }
            delete model.pricing
            // Do not inherit unrelated BYOK capabilities or paid modes while
            // this workspace's route catalogue is unavailable.
            model.reasoningOptions = reviewed?.efforts
              ? [
                  {
                    type: "effort",
                    values: [...reviewed.efforts],
                    ...(reviewed.defaultEffort ? { default: reviewed.defaultEffort } : {}),
                  },
                ]
              : []
            model.contextOptions = [model.limit.context]
            model.modes = {}
          }
        }
      }

      for (const [modelID, model] of Object.entries(provider.models)) {
        model.api.id = model.api.id ?? model.id ?? modelID
        if (isRemovedModel(modelID)) delete provider.models[modelID]
        // This route answered "not served" for it recently (ModelRejection).
        if (isRejected(providerID, modelID)) delete provider.models[modelID]
        if (modelID === "gpt-5-chat-latest" || (providerID === "openrouter" && modelID === "openai/gpt-5-chat"))
          delete provider.models[modelID]
        if (model.status === "alpha" && !Flag.OPENSCIENCE_ENABLE_EXPERIMENTAL_MODELS) delete provider.models[modelID]
        if (model.status === "deprecated") delete provider.models[modelID]
        if (managedRoute && !managedAdmitted.has(modelID)) delete provider.models[modelID]
        if (
          (configProvider?.blacklist && configProvider.blacklist.includes(modelID)) ||
          (configProvider?.whitelist && !configProvider.whitelist.includes(modelID))
        )
          delete provider.models[modelID]

        model.variants = mapValues(ProviderTransform.variants(model), (v) => v)

        // Filter out disabled variants from config
        const configVariants = configProvider?.models?.[modelID]?.variants
        if (configVariants && model.variants) {
          const merged = mergeDeep(model.variants, configVariants)
          model.variants = mapValues(
            pickBy(merged, (v) => !v.disabled),
            (v) => omit(v, ["disabled"]),
          )
        }
      }

      // OpenRouter is OpenAI-compatible across upstreams, so a user-whitelisted
      // model missing from the registry can still be represented locally.
      if (providerID === "openrouter" && configProvider?.whitelist && !managedRoute) {
        for (const wlid of configProvider.whitelist) {
          if (isRemovedModel(wlid)) continue
          if (configProvider.blacklist?.includes(wlid)) continue
          if (!(wlid in provider.models)) {
            provider.models[wlid] = _syntheticOpenRouterModel(wlid)
          }
        }
      }

      // A mode that points at a dedicated catalog route is valid only while
      // that exact route remains available after status/config
      // filtering. Otherwise the UI would offer Fast and silently fall back to
      // the base model.
      for (const model of Object.values(provider.models)) {
        const fast = model.modes?.fast
        if (!fast?.model || provider.models[fast.model]) continue
        delete model.modes?.fast
        if (model.modes && Object.keys(model.modes).length === 0) model.modes = undefined
      }

      if (Object.keys(provider.models).length === 0) {
        delete providers[providerID]
        continue
      }

      log.info("found", { providerID })
    }

    return {
      models: languages,
      profiles: mapValues(authEntries, Auth.profileID),
      providers,
      advertised: mapValues(providers, advertised),
      sdk,
      modelLoaders,
      managedAdmitted,
    }
  }

  // Returns the memoised state, creating it on first call, after invalidate(),
  // or when the provider-relevant inputs changed since it was built.
  async function state() {
    await CredentialLifecycle.ensureFresh()
    const revision = await stateRevision()
    if (_stateCacheRevision !== revision) {
      _stateCache = null
      _stateCacheRevision = revision
    }
    if (_stateCache === null) {
      // A rejected load must not be memoised forever; drop it so the next
      // caller retries, unless a newer load already replaced it.
      const loading: ReturnType<typeof _loadState> = _loadState().catch((error) => {
        if (_stateCache === loading) _stateCache = null
        throw error
      })
      _stateCache = loading
    }
    return _stateCache
  }

  /**
   * Drop the cached provider state so the next `state()` call rebuilds
   * from the current process.env (which a background BYOK sync may have
   * just updated). Safe to call concurrently — the next caller races to
   * build a fresh Promise and wins.
   */
  export function invalidate(): void {
    _stateCache = null
    _stateCacheRevision = undefined
  }

  function resolveOpenRouterAlias(s: Awaited<ReturnType<typeof state>>, providerID: string, modelID: string) {
    const openrouter = s.providers["openrouter"]
    if (!openrouter) return undefined
    for (const alias of openrouterAliasCandidates(providerID, modelID)) {
      const model = openrouter.models[alias]
      if (model) return model
    }
  }

  function resolveAvailableModel(s: Awaited<ReturnType<typeof state>>, providerID: string, modelID: string) {
    const exact = s.providers[providerID]?.models[modelID]
    if (exact) return exact
    // ChatGPT sign-in lists dotted ids; a saved dashed one is the same model.
    if (providerID === "openai-codex") {
      const spelled = Object.values(s.providers[providerID]?.models ?? {}).find(
        (model) => ModelFamily.dotted(model.id) === ModelFamily.dotted(modelID),
      )
      if (spelled) return spelled
    }
    if (MODEL_SUCCESSORS.has(modelCatalogID(providerID, modelID))) return undefined
    return resolveOpenRouterAlias(s, providerID, modelID)
  }

  export async function list(options: { refresh?: boolean } = {}) {
    // An explicit refresh waits (bounded) for the pricing answer before the
    // state is read, so the list handed back already carries it.
    if (options.refresh) await ManagedPricing.current({ force: true })
    const s = await state()
    // Provider state can outlive the pricing cache, including a failed initial
    // fetch. Catalog reads must revalidate pricing so Refresh can recover;
    // keep this off getModel/getLanguage and never await a network response.
    if (Object.values(s.providers).some((provider) => provider.source === "managed")) await ManagedPricing.current()
    return s.advertised
  }

  // === tokenCommand: refreshing shell-command auth (#146) ===
  // Some providers sit behind a rotating/SSO-minted bearer token that a local
  // command prints on demand. `options.tokenCommand` runs that command and injects
  // its stdout as `Authorization: Bearer <token>`, re-minting shortly before the
  // token's JWT exp. Module-level so the cache + single-flight are shared across the
  // (memoized) SDK instances rather than re-run per request.
  type TokenScope = {
    projectID: string
    providerID: string
    command: string
    endpoint: string
  }
  type TokenCacheEntry = TokenScope & { token: string; expires: number }
  type TokenInflightEntry = TokenScope & { promise: Promise<string> }

  const tokenCache = new Map<string, TokenCacheEntry>()
  const tokenInflight = new Map<string, TokenInflightEntry>()
  let tokenGeneration = 0

  export function invalidateTokenCache(projectID?: string): void {
    // Advancing the generation prevents an already-running mint from
    // repopulating a cache that was invalidated while the helper was active.
    tokenGeneration++
    if (!projectID) {
      tokenCache.clear()
      tokenInflight.clear()
      return
    }
    for (const [key, entry] of tokenCache) {
      if (entry.projectID === projectID) tokenCache.delete(key)
    }
    for (const [key, entry] of tokenInflight) {
      if (entry.projectID === projectID) tokenInflight.delete(key)
    }
  }

  async function projectToken(model: Model, command: string) {
    return Config.projectControlsProviderToken(model.providerID, command)
  }

  async function projectModule(model: Model) {
    const configured = (config: Config.Info) => {
      const provider = config.provider?.[model.providerID]
      return provider?.models?.[model.id]?.provider?.npm ?? provider?.npm
    }
    const declared = configured(await Config.get())
    if (declared !== model.api.npm) return false
    return configured(await Config.getExecution()) !== model.api.npm
  }

  async function mintToken(model: Model, command: string, endpoint: string, projectDeclared: boolean): Promise<string> {
    // A token command is evaluated relative to the active project and its
    // result is sent to one provider endpoint. Command text alone is therefore
    // not an authority boundary: two projects may intentionally use the same
    // command while resolving different files from different working trees.
    const scope: TokenScope = {
      projectID: Instance.project.id,
      providerID: model.providerID,
      command,
      endpoint,
    }
    const key = JSON.stringify(scope)
    const cached = tokenCache.get(key)
    // Re-mint a minute early so an in-flight request never ships an expired token.
    if (cached && cached.expires > Date.now() + 60_000) return cached.token
    const pending = tokenInflight.get(key)
    if (pending) return pending.promise
    const generation = tokenGeneration
    const run = (async () => {
      const token = await ProviderTokenCommand.run({ command, projectDeclared })
      // Decode a JWT exp (seconds) so we can re-mint just before it lapses; a
      // non-JWT token has no exp, so expire it immediately (re-mint every request).
      const claims = token.split(".")
      let exp = 0
      if (claims.length === 3) {
        try {
          exp = JSON.parse(Buffer.from(claims[1], "base64url").toString()).exp ?? 0
        } catch {
          /* not a JWT — leave exp 0 */
        }
      }
      if (generation === tokenGeneration) {
        tokenCache.set(key, { ...scope, token, expires: exp ? exp * 1000 : 0 })
      }
      return token
    })().finally(() => {
      if (tokenInflight.get(key)?.promise === run) tokenInflight.delete(key)
    })
    tokenInflight.set(key, { ...scope, promise: run })
    return run
  }

  async function getSDK(model: Model) {
    try {
      using _ = log.time("getSDK", {
        providerID: model.providerID,
      })
      const s = await state()
      const provider = s.providers[model.providerID]
      const options = { ...provider.options }
      delete options.requiresCredential

      if (
        provider.source === "managed" &&
        Auth.isAtlasApiKey(effectiveKey(provider)) &&
        model.providerID === "openrouter" &&
        s.managedAdmitted.has(model.id)
      ) {
        const route = managedModelRoute(model.id)
        if (model.api.npm !== route.npm || model.api.id !== route.id) {
          throw new Error("The Ace model route changed. Refresh the model list and retry.")
        }
        options["baseURL"] = route.url
      }

      if (model.api.npm.includes("@ai-sdk/openai-compatible") && options["includeUsage"] !== false) {
        options["includeUsage"] = true
      }

      if (!options["baseURL"] && model.api.url) options["baseURL"] = model.api.url
      if (options["apiKey"] === undefined && provider.key) options["apiKey"] = provider.key
      // tokenCommand supplies the credential per-request via the fetch hook below;
      // give the SDK a non-empty placeholder so @ai-sdk/openai's loadApiKey doesn't
      // throw at construction (the real Bearer header is overwritten on each call).
      if (options["tokenCommand"] && options["apiKey"] === undefined) options["apiKey"] = "token-command"
      pinByokToPublicEndpoint(provider, options, model.api.url)
      requireAtlasProxyForManagedKey(provider, options)
      if (model.headers)
        options["headers"] = {
          ...options["headers"],
          ...model.headers,
        }

      const key = Bun.hash.xxHash32(JSON.stringify({ providerID: model.providerID, npm: model.api.npm, options }))
      const existing = s.sdk.get(key)
      if (existing) return existing

      const customFetch = options["fetch"]
      const tokenCommand = options["tokenCommand"] as string | undefined
      const idleTimeout =
        options["idleTimeout"] ??
        defaultIdleTimeout({ providerID: model.providerID, baseURL: options["baseURL"] ?? model.api.url })
      const connectTimeout =
        options["connectTimeout"] ??
        defaultConnectTimeout({ providerID: model.providerID, baseURL: options["baseURL"] ?? model.api.url })
      delete options["idleTimeout"]
      delete options["connectTimeout"]
      delete options["outputIdleTimeout"]
      // OpenScience-only: read by the session processor, never sent to the SDK.
      delete options["requireStreamCompletion"]

      options["fetch"] = async (input: any, init?: BunFetchRequestInit) => {
        // Preserve custom fetch if it exists, then add an activity watchdog.
        // A configured `timeout` is still an opt-in total wall-clock cap.
        const fetchFn = customFetch ?? fetchWithFreshConnection
        const opts = { ...(init ?? {}) }

        if (
          model.api.npm === "@openrouter/ai-sdk-provider" &&
          typeof opts.body === "string" &&
          opts.method === "POST"
        ) {
          opts.body = JSON.stringify(normalizeOpenRouterRequestBody(JSON.parse(opts.body)))
        }

        if (model.api.npm === "@ai-sdk/deepseek" && opts.body && opts.method === "POST") {
          const body = normalizeDeepSeekRequestBody(JSON.parse(opts.body as string))
          opts.body = JSON.stringify(body)
        }

        if (model.api.npm === "@ai-sdk/anthropic" && typeof opts.body === "string" && opts.method === "POST") {
          const body = JSON.parse(opts.body)
          if (boundClaude.has(body.model)) {
            opts.body = JSON.stringify(normalizeAnthropicThinking(body))
            const headers = new Headers(opts.headers as HeadersInit | undefined)
            const beta = new Set((headers.get("anthropic-beta") ?? "").split(",").filter(Boolean))
            beta.add("thinking-binding-controls-2026-08-01")
            headers.set("anthropic-beta", [...beta].join(","))
            opts.headers = headers
          }
        }

        // Strip openai itemId metadata following what codex does
        // Codex uses #[serde(skip_serializing)] on id fields for all item types:
        // Message, Reasoning, FunctionCall, LocalShellCall, CustomToolCall, WebSearchCall
        // IDs are only re-attached for Azure with store=true
        if (model.api.npm === "@ai-sdk/openai" && opts.body && opts.method === "POST") {
          const body = normalizeOpenAIReasoningRequestBody(JSON.parse(opts.body as string))
          const isAzure = model.providerID.includes("azure")
          const keepIds = isAzure && body.store === true
          if (!keepIds && Array.isArray(body.input)) {
            for (const item of body.input) {
              if ("id" in item) {
                delete item.id
              }
            }
          }
          opts.body = JSON.stringify(body)
        }

        // Mint (or reuse) the shell-command token and overwrite Authorization.
        // Headers.set is case-insensitive, so it replaces the placeholder key the
        // SDK attached at construction.
        if (tokenCommand) {
          const projectDeclared = await projectToken(model, tokenCommand)
          if (projectDeclared) {
            await ProjectTrust.require(Instance.project, "provider_token_command")
          }
          const endpoint = String(options["baseURL"] ?? model.api.url ?? "")
          const token = await mintToken(model, tokenCommand, endpoint, projectDeclared)
          const headers = new Headers(opts.headers as HeadersInit | undefined)
          headers.set("authorization", `Bearer ${token}`)
          opts.headers = headers
        }

        const apiKey = typeof options["apiKey"] === "string" ? options["apiKey"] : undefined
        const managed = isAtlasProxyBaseURL(options["baseURL"]) && Auth.isAtlasApiKey(apiKey)
        if ((Auth.isAtlasApiKey(apiKey) || hasManagedProxyPath(options["baseURL"])) && !managed) {
          throw new Error("Ace credentials are valid only on the managed gateway.")
        }
        if (managed) {
          const endpoint = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
          if (!isAtlasProxyBaseURL(endpoint)) throw new Error("Ace credentials cannot leave the managed gateway.")
          opts.redirect = "error"
        }
        const context = requestContext.getStore()
        if (model.providerID === "openai-codex" || model.providerID === "anthropic") {
          const owner = s.profiles[model.providerID] ?? "default"
          if (model.providerID === "anthropic" && provider.source === "api") {
            // A language object can outlive the provider cache that built it.
            const current = await Auth.get(model.providerID)
            if (current?.type !== "api" || current.key !== provider.key || Auth.profileID(current) !== owner)
              throw new Error("Anthropic connection changed. Retry with the current connection.")
          }
          context?.onProfile?.(owner)
        }
        const funding = managed ? await OpenScience.managedRequestSnapshot(apiKey, context?.funding) : undefined
        opts.headers = requestFundingHeaders({
          baseURL: options["baseURL"],
          apiKey,
          headers: opts.headers as HeadersInit | undefined,
          funding,
        })
        const sessionID = context?.sessionID ?? opts.headers.get("x-openscience-session")
        const messageID = context?.messageID ?? opts.headers.get("x-openscience-request")
        if (managed && sessionID && messageID && typeof opts.body === "string") {
          const endpoint = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
          opts.headers.set(
            "Idempotency-Key",
            managedIdempotencyKey({
              endpoint,
              body: opts.body,
              sessionID,
              messageID,
              operation: context?.resubmit ? `model:resubmit:${context.resubmit}` : "model",
            }),
          )
        }

        // Managed gateway calls may ride a reused, liveness-checked HTTP/2
        // connection (ManagedH2, behind OPENSCIENCE_MANAGED_H2); it falls back
        // to the fresh connection whenever it cannot carry the call.
        const transport = managed && !customFetch ? ManagedH2.fetch : fetchFn
        const request = () =>
          fetchWithIdleWatchdog(transport, input, opts, {
            providerID: model.providerID,
            modelID: model.id,
            idleTimeout: scaleIdleTimeout(idleTimeout, opts.body, managed),
            connectTimeout,
            totalTimeout: options["timeout"],
            managed,
          })
        const response = await request()
        const settled = await retryManagedPaymentRequired({
          response,
          managed,
          headers: opts.headers,
          signal: opts.signal,
          retry: request,
        })
        const resolved = await retryManagedConflict({
          response: settled,
          managed,
          headers: opts.headers,
          signal: opts.signal,
          retry: request,
          timing: {
            providerID: model.providerID,
            modelID: requestModel(opts.body) ?? context?.modelID ?? model.id,
            idleTimeoutMs: resolveIdleTimeout(idleTimeout),
          },
        })
        if (
          model.providerID === "anthropic" &&
          provider.source === "api" &&
          apiKey &&
          apiKey === provider.key &&
          !managed &&
          !options["tokenCommand"] &&
          opts.headers.get("x-api-key") === apiKey &&
          (resolved.ok || resolved.status === 429)
        ) {
          ProfileUsage.anthropic(s.profiles[model.providerID] ?? "default", apiKey, resolved.headers)
        }
        // A refused request (a 402 once the reload retry is spent) may mean
        // the balance is gone, so the cached one is dropped here. A served
        // request is charged only after its stream ends; the processor
        // announces that settlement, and a read at the headers would predate it.
        // A funding refusal (402, or 409 funding unavailable) means the cached
        // positive balance is wrong: drop it so the next check reads it fresh.
        if (managed && !resolved.ok) {
          if (resolved.status === 402 || resolved.status === 409) OpenScience.forgetBalance()
          else OpenScience.invalidateBalance()
        }
        return funding ? OpenScience.validateFundingResponse(resolved, funding) : resolved
      }

      // Special case: google-vertex-anthropic uses a subpath import
      const bundledKey =
        model.providerID === "google-vertex-anthropic" ? "@ai-sdk/google-vertex/anthropic" : model.api.npm
      const bundledFn = BUNDLED_PROVIDERS[bundledKey]
      if (bundledFn) {
        log.info("using bundled provider", { providerID: model.providerID, pkg: bundledKey })
        const loaded = bundledFn({
          name: model.providerID,
          ...options,
        })
        s.sdk.set(key, loaded)
        return loaded as SDK
      }

      if (await projectModule(model)) {
        await ProjectTrust.require(Instance.project, "provider_module")
      }
      let installedPath: string
      if (!model.api.npm.startsWith("file://")) {
        installedPath = await BunProc.install(model.api.npm, "latest")
      } else {
        log.info("loading local provider", { pkg: model.api.npm })
        installedPath = model.api.npm
      }

      const mod = await import(installedPath)

      const fn = mod[Object.keys(mod).find((key) => key.startsWith("create"))!]
      const loaded = fn({
        name: model.providerID,
        ...options,
      })
      s.sdk.set(key, loaded)
      return loaded as SDK
    } catch (e) {
      throw new InitError({ providerID: model.providerID }, { cause: e })
    }
  }

  export async function getProvider(providerID: string) {
    return state().then((s) => s.providers[providerID])
  }

  export async function getModel(providerID: string, modelID: string) {
    const s = await state()
    const resolved = resolveAvailableModel(s, providerID, modelID)
    if (resolved) return resolved

    const provider = s.providers[providerID]
    if (!provider) {
      const availableProviders = Object.keys(s.providers)
      const matches = fuzzysort.go(providerID, availableProviders, { limit: 3, threshold: -10000 })
      const suggestions = matches.map((m) => m.target)
      throw new ModelNotFoundError({ providerID, modelID, suggestions })
    }

    const availableModels = Object.keys(provider.models)
    const matches = fuzzysort.go(modelID, availableModels, { limit: 3, threshold: -10000 })
    const suggestions = matches.map((m) => m.target)
    // Nothing close (a retired model): suggest what replaced it on this route.
    if (!suggestions.length) {
      const replacement = await ModelRejection.replacement(providerID, modelID, provider.models).catch(() => undefined)
      if (replacement) suggestions.push(replacement)
    }
    throw new ModelNotFoundError({ providerID, modelID, suggestions })
  }

  export async function getLanguage(model: Model): Promise<LanguageModelV2> {
    const s = await state()
    const key = `${model.providerID}/${model.id}`
    if (s.models.has(key)) return s.models.get(key)!

    const provider = s.providers[model.providerID]
    const sdk = await getSDK(model)

    try {
      const language = s.modelLoaders[model.providerID]
        ? await s.modelLoaders[model.providerID](sdk, model.api.id, provider.options)
        : sdk.languageModel(model.api.id)
      s.models.set(key, language)
      return language
    } catch (e) {
      if (e instanceof NoSuchModelError)
        throw new ModelNotFoundError(
          {
            modelID: model.id,
            providerID: model.providerID,
          },
          { cause: e },
        )
      throw e
    }
  }

  export async function closest(providerID: string, query: string[]) {
    const s = await state()
    const provider = s.advertised[providerID]
    if (!provider) return undefined
    for (const item of query) {
      for (const modelID of Object.keys(provider.models)) {
        if (modelID.includes(item))
          return {
            providerID,
            modelID,
          }
      }
    }
  }

  export async function getSmallModel(providerID: string) {
    const cfg = await Config.get()

    if (cfg.small_model) {
      const parsed = parseModel(cfg.small_model)
      return getModel(parsed.providerID, parsed.modelID)
    }

    const provider = await state().then((state) => state.advertised[providerID])
    if (provider) {
      let priority = [
        "claude-haiku-5-5",
        "claude-haiku-5.5",
        "claude-haiku-4-5",
        "claude-haiku-4.5",
        "3-5-haiku",
        "3.5-haiku",
        "gemini-3-flash",
        "gemini-2.5-flash",
        "gpt-5-nano",
      ]
      if (providerID.startsWith("github-copilot")) {
        // prioritize free models for github copilot
        priority = ["gpt-5-mini", ...priority]
      }
      for (const item of priority) {
        for (const model of Object.keys(provider.models)) {
          if (model.includes(item)) return getModel(providerID, model)
        }
      }
    }

    return undefined
  }

  export const NO_PROVIDER_HINT =
    "No model providers are available. Sign in to Ace, add your own API key, or connect a local/subscription model in Customize → Models."

  /** Name fragments of the preferred default models, best first. */
  export const defaultPriority: readonly string[] = [
    "gpt-6.2-sol",
    "claude-sonnet-5",
    "claude-sonnet-4",
    "claude-opus-4",
    "gpt-6.3-astra",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-5",
    "gemini-3.1-pro",
    "gemini-3-pro",
  ]

  // A default has to run the research loop: call tools and answer in text.
  // Image, speech, video and embedding models share their chat siblings' names
  // ("gemini-3-pro-image-preview"), so a name match alone once made one the
  // default for a Google key. A model that does not describe itself stays in.
  export function agentic(model: Model) {
    const caps: Model["capabilities"] | undefined = model.capabilities
    if (!caps) return true
    return caps.toolcall && caps.output.text && !caps.output.image && !caps.output.audio && !caps.output.video
  }

  type Ranked = { model: Model; agentic: number; priority: number; latest: number; variant: number }

  /**
   * Each model's sort keys, computed once. A model is a variant when some
   * other model's id followed by "-" begins its id ("…-preview-customtools", a
   * dated snapshot of an alias). Checking each "-" position against a set of
   * ids is the same rule as scanning every other model, without the scan: the
   * scan ran inside every comparison, which made the catalog's defaults take
   * most of a second (O(n² log n) per provider, for every provider, on every
   * GET /provider).
   */
  function rank(models: Model[]): Ranked[] {
    const ids = new Set(models.map((model) => model.id))
    return models.map((model) => {
      const index = defaultPriority.findIndex((filter) => model.id.includes(filter))
      let variant = 0
      for (let at = model.id.indexOf("-"); at !== -1; at = model.id.indexOf("-", at + 1)) {
        if (ids.has(model.id.slice(0, at))) {
          variant = 1
          break
        }
      }
      return {
        model,
        agentic: agentic(model) ? 0 : 1,
        // Higher is better: a matched model scores (length - index), unmatched -1.
        priority: index >= 0 ? defaultPriority.length - index : -1,
        latest: model.id.includes("latest") ? 0 : 1,
        variant,
      }
    })
  }

  /** Negative when a comes first. Same comparisons as remeda's sortBy (`>` and `<`). */
  function compare(a: Ranked, b: Ranked) {
    if (a.agentic !== b.agentic) return a.agentic > b.agentic ? 1 : -1
    if (a.priority !== b.priority) return a.priority < b.priority ? 1 : -1
    if (a.latest !== b.latest) return a.latest > b.latest ? 1 : -1
    if (a.variant !== b.variant) return a.variant > b.variant ? 1 : -1
    // Descending by id.
    if (a.model.id < b.model.id) return 1
    if (a.model.id > b.model.id) return -1
    return 0
  }

  /**
   * Models in the order they are offered: models that can run the research
   * loop first, then the preferred families, "latest" aliases, a model before
   * its own variants, and finally by id, descending.
   */
  export function sort(models: Model[]) {
    // Array.prototype.sort is stable, so equal keys keep their input order.
    return rank(models)
      .sort(compare)
      .map((entry) => entry.model)
  }

  /** The model `sort` would put first, without sorting the rest. */
  function first(models: Model[]): Model | undefined {
    let best: Ranked | undefined
    for (const entry of rank(models)) {
      // Strictly better only: on a tie the earlier model stays, as a stable sort keeps it.
      if (!best || compare(entry, best) < 0) best = entry
    }
    return best?.model
  }

  export function defaults(providers: Record<string, Info>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(providers).flatMap(([id, provider]) => {
        const model = first(Object.values(provider.models))
        return model ? [[id, model.id]] : []
      }),
    )
  }

  export async function defaultModel() {
    const cfg = await Config.get()
    const available = await list()
    if (cfg.model) {
      // A retired model may still be available on the original connection.
      // Substituting another connection could charge a different account.
      const parsed = parseModel(cfg.model)
      const resolved = resolveAvailableModel(await state(), parsed.providerID, parsed.modelID)
      if (resolved) return { providerID: resolved.providerID, modelID: resolved.id }
      if (MODEL_SUCCESSORS.has(modelCatalogID(parsed.providerID, parsed.modelID)))
        throw new Error(
          `Configured model ${cfg.model} is unavailable on this connection. Run openscience models --flat to list available models.`,
        )
      log.warn("configured model is not available, falling back to default selection", parsed)
    }

    const providers = Object.values(available)
    const configured = (p: Info) =>
      !Object.keys(cfg.provider ?? {}).length || Object.keys(cfg.provider ?? {}).includes(p.id)
    const candidates =
      cfg.billing?.llm === "managed" ? providers.filter((p) => p.source === "managed") : providers.filter(configured)
    const provider = candidates.find((p) => Object.keys(p.models).length > 0) ?? candidates[0]
    if (!provider) throw new Error(NO_PROVIDER_HINT)
    const [model] = sort(Object.values(provider.models))
    if (!model) throw new Error(NO_PROVIDER_HINT)
    return {
      providerID: provider.id,
      modelID: model.id,
    }
  }

  export function parseModel(model: string) {
    const [providerID, ...rest] = model.split("/")
    return {
      providerID: providerID,
      modelID: rest.join("/"),
    }
  }

  export const ModelNotFoundError = NamedError.create(
    "ProviderModelNotFoundError",
    z.object({
      providerID: z.string(),
      modelID: z.string(),
      suggestions: z.array(z.string()).optional(),
    }),
  )

  export const InitError = NamedError.create(
    "ProviderInitError",
    z.object({
      providerID: z.string(),
    }),
  )
}

CredentialLifecycle.onRefresh(() => {
  Provider.invalidateTokenCache()
  Provider.invalidate()
})
