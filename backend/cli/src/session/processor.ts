import { MessageV2 } from "./message-v2"
import { ModelRejection } from "../provider/model-rejection"
import { iife } from "@synsci/util/iife"
import { Log } from "@/util/log"
import { Identifier } from "@/id/id"
import { Session } from "."
import { Snapshot } from "@/snapshot"
import { SessionSummary } from "./summary"
import { Bus } from "@/bus"
import { SessionRetry } from "./retry"
import { SessionStatus } from "./status"
import { SessionTelemetry } from "./telemetry"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { LLM } from "./llm"
import { Config } from "@/config/config"
import { HarnessState } from "@/harness/state"
import { SessionCompaction } from "./compaction"
import { PermissionNext } from "@/permission/next"
import { Question } from "@/question"
import { accessRoute, resolveCredentialSource } from "./access-route"
import { requiresWalletBalance } from "./access-route"
import { ManagedH2 } from "@/provider/managed-h2"
import type { CredentialSource } from "./access-route"
import { OpenScience, type FundingSnapshot } from "@/openscience"
import { ManagedPricing } from "@/provider/managed-pricing"
import { CallLink } from "@/provider/call-link"
import { UsageLogging } from "./usage-logging"
import { SessionTraceStore } from "./trace-store"
import type { NamedError } from "@synsci/util/error"
import { ToolRetryGuard } from "./tool-retry-guard"
import { SearchDedupe } from "./search-dedupe"
import { SessionLoopState } from "./loop-state"
import type { Tool } from "@/tool/tool"
import { InvalidCall } from "@/tool/invalid-call"
import { CredentialRevocation } from "@/credentials/revocation"
import { SessionRestart } from "./restart"
import { abortedToolPart } from "./tool-outcome"
import { outputWatchdog, watchOutput } from "./output-watchdog"
import { defer } from "@/util/defer"
import { WorkerRecord } from "./worker-record"
import { WorkerLimit } from "./worker-limit"

export namespace SessionProcessor {
  const DOOM_LOOP_THRESHOLD = 3
  // Hard ceiling on transient-error retries within a single message generation.
  // The retry loop is otherwise unbounded, and retry.ts classifies any JSON
  // body carrying an `error` field as retryable — so a persistently-failing
  // provider (or a permanent error arriving as JSON) looped forever. Five
  // attempts under the capped backoff in retry.ts surface a dead provider in
  // about two minutes instead of most of an hour.
  const MAX_RETRY_ATTEMPTS = 5
  /** How long execute() waits for the consumer to record a call's streamed
   * placeholder before it registers the call itself. */
  const ARRIVAL_GRACE_MS = 1_000
  const log = Log.create({ service: "session.processor" })

  /** Provider reasoning can contain a private-payload placeholder, including
   * split across deltas. Only text that can be shown counts as output. */
  export function readableReasoning(text: string, delta: string) {
    const marker = "[REDACTED]"
    const tail = text.slice(-(marker.length - 1))
    const start = tail.lastIndexOf("[")
    const pending = start >= 0 && marker.startsWith(tail.slice(start)) ? tail.slice(start) : ""
    // Inspect only a possible split marker and the new delta; rescanning a
    // growing reasoning block for every token would itself add latency.
    const clean = (pending + delta).replaceAll(marker, "")
    const end = clean.lastIndexOf("[")
    return (end >= 0 && marker.startsWith(clean.slice(end)) ? clean.slice(0, end) : clean).trim().length > 0
  }

  /** What the model reads when a tool throws. A NamedError built without a
   * message carries its facts only in `data`, and `error.message` is then the
   * class name: that bare name is all a worker got for a refused write, and it
   * thought for seven minutes before trying the same write again. Render the
   * facts instead, so the failure names what happened. */
  export function errorText(error: unknown): string {
    if (!(error instanceof Error)) return String(error)
    const named = error as Error & { toObject?: () => { name: string; data: unknown } }
    if (error.message !== error.name || typeof named.toObject !== "function") return error.message
    const data = named.toObject().data
    if (!data || typeof data !== "object") return error.message
    const facts = Object.entries(data as Record<string, unknown>)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([field, value]) => {
        if (typeof value === "object") {
          const inner = value as Record<string, unknown>
          if (typeof inner.message === "string") return `${field}: ${inner.message}`
          return `${field}: ${JSON.stringify(value)}`
        }
        return `${field}: ${String(value)}`
      })
    if (facts.length === 0) return error.message
    const text = `${error.name}: ${facts.join("; ")}`
    return text.length > 600 ? `${text.slice(0, 597)}...` : text
  }

  /**
   * When the route answered that it doesn't serve this model, the model is
   * hidden on that route (ModelRejection) and the turn ends with what to use
   * instead, not the provider's raw text. Not retryable: the same request
   * can only be refused again. Any other error is returned unchanged.
   */
  export async function rejection<E extends ReturnType<NamedError["toObject"]>>(
    model: { providerID: string; id: string },
    cause: unknown,
    error: E,
    profile?: string,
  ): Promise<E | ReturnType<InstanceType<typeof MessageV2.APIError>["toObject"]>> {
    if (error.name !== "APIError") return error
    const notice = await ModelRejection.handle(model.providerID, model.id, cause, profile)
    if (!notice) return error
    const data = error.data as { statusCode?: number; responseBody?: string; metadata?: Record<string, string> }
    return new MessageV2.APIError({
      message: notice,
      statusCode: data.statusCode,
      isRetryable: false,
      responseBody: data.responseBody,
      metadata: { ...data.metadata, model_rejected: "true" },
    }).toObject()
  }

  export function managedPauseError(message: string, code?: string) {
    return new MessageV2.APIError({
      message,
      statusCode: 503,
      isRetryable: true,
      metadata: { openscience_state: "paused", action: "retry", ...(code ? { code } : {}) },
    })
  }

  /** Get the managed route ready as soon as a turn is submitted. The turn no
   * longer reads the client's balance (Ace decides every call against the
   * real Wallet), so this only warms the gateway connection. Never throws. */
  export function warmFunding(model: { providerID: string; modelID: string }): void {
    void resolveCredentialSource(model.providerID, model.modelID)
      .then(async (source) => {
        if (!requiresWalletBalance(source)) return
        // Open the gateway connection while the prompt is assembled, so the
        // model call finds it ready (a no-op unless ManagedH2 is switched on).
        const base = (await Provider.getProvider(model.providerID))?.options?.["baseURL"]
        if (Provider.isAtlasProxyBaseURL(base)) ManagedH2.warm(base)
      })
      .catch(() => undefined)
  }

  /** What a managed turn checks on the client before dispatch: only that a
   * funding snapshot exists (otherwise the device needs to sign in again).
   * Funds are not checked here. The client's balance copy can disagree with
   * the Wallet (a top-up seconds ago, funds held by this account's own
   * requests in flight, auto reload that would refill it, a failed balance
   * read while the gateway works); Ace reserves a hold against the real
   * Wallet before every call and answers with the precise contract: 402 with
   * add-funds, wait-for-in-flight or reload recovery, monthly limits, or 409
   * for funding that is no longer active. */
  export function managedPreflight(funding: FundingSnapshot | undefined): asserts funding is FundingSnapshot {
    if (!funding)
      throw managedPauseError(
        "Ace is paused because OpenScience could not snapshot the connected funding account. Sign in again or switch to a direct provider or local model.",
      )
  }

  /** The funding choice for one managed turn. A scoped session needs no
   * account read here; the balance check and the gateway's funding echo prove
   * authorization before anything is charged. */
  export async function fundingSnapshot(source: CredentialSource) {
    if (!requiresWalletBalance(source)) return
    return (await OpenScience.getRequestSnapshot()) ?? undefined
  }

  /** True when the last `threshold` TOOL calls are the same tool with the same
   *  input, ignoring reasoning/text/step parts interleaved between them. A naive
   *  "last N raw parts" check was defeated by reasoning models, which emit a
   *  reasoning part before each tool call, so the doom-loop guard never fired. */
  export function isDoomLoop(
    parts: MessageV2.Part[],
    toolName: string,
    input: unknown,
    threshold = DOOM_LOOP_THRESHOLD,
  ): boolean {
    const tools = parts.filter((p): p is MessageV2.ToolPart => p.type === "tool")
    const last = tools.slice(-threshold)
    if (last.length < threshold) return false
    return last.every(
      (p) =>
        p.tool === toolName && p.state.status !== "pending" && JSON.stringify(p.state.input) === JSON.stringify(input),
    )
  }

  export function isMalformedLoop(parts: MessageV2.Part[], input: unknown, threshold = 2) {
    const calls = parts.filter(
      (part): part is MessageV2.ToolPart =>
        part.type === "tool" && part.tool === "invalid" && part.state.status !== "pending",
    )
    const last = calls.slice(-threshold)
    if (last.length < threshold) return false
    const signature = InvalidCall.signature(input)
    return last.every((part) => InvalidCall.signature(part.state.input) === signature)
  }

  function toolErrorSignature(error: string, toolName: string) {
    // Guidance is display text added by this processor, not a new failure cause.
    // Strip only our exact suffix so persisted annotated errors keep their identity.
    const guidance = `\n\n${toolErrorGuidance(toolName)}`
    const cause = error.endsWith(guidance) ? error.slice(0, -guidance.length) : error
    return (
      cause
        .toLowerCase()
        .replace(/\b(?:artifact-path|artifact|tool-call|tool):[^\s,;]+/g, "$ref")
        // A bare `ses_` (an invented placeholder) normalizes like a full id.
        .replace(/\b(?:ses|msg|prt|call|job|lesson)[_-][a-z0-9_-]*\b/g, "$id")
        .replace(/\b\d+(?:\.\d+)?\b/g, "#")
        .replace(/\s+/g, " ")
        .trim()
    )
  }

  export function isToolErrorLoop(parts: MessageV2.Part[], toolName: string, threshold = 2) {
    const calls = parts.filter(
      (part): part is MessageV2.ToolPart & { state: MessageV2.ToolStateError } =>
        part.type === "tool" && part.tool === toolName && part.state.status === "error",
    )
    const last = calls.slice(-threshold)
    if (last.length < threshold) return false
    const signature = toolErrorSignature(last.at(-1)!.state.error, toolName)
    return last.every((part) => toolErrorSignature(part.state.error, toolName) === signature)
  }

  export const TOOL_ERROR_GUIDANCE_AT = 2
  export const TOOL_ERROR_STOP_AT = 3

  /** Count the trailing run of same-signature errors for `toolName`, treating a
   * completed call of that tool as a reset. Unlike `isDoomLoop` (identical input
   * JSON), this keys on the normalized error, so a model that reworded prompts
   * around the same failure is still recognized. */
  export function toolErrorLoopCount(parts: MessageV2.Part[], toolName: string): number {
    const calls = parts.filter(
      (part): part is MessageV2.ToolPart =>
        part.type === "tool" &&
        part.tool === toolName &&
        (part.state.status === "error" || part.state.status === "completed"),
    )
    const last = calls.at(-1)
    if (!last || last.state.status !== "error") return 0
    const signature = toolErrorSignature(last.state.error, toolName)
    let count = 0
    for (let index = calls.length - 1; index >= 0; index--) {
      const state = calls[index].state
      if (state.status !== "error" || toolErrorSignature(state.error, toolName) !== signature) break
      count++
    }
    return count
  }

  export type ToolErrorLoopAction = "none" | "guide" | "stop"

  /** Decide what the turn should do about a repeated tool error. Independent of
   * permission/access settings: it is purely a convergence guard. */
  export function toolErrorLoopAction(parts: MessageV2.Part[], toolName: string): ToolErrorLoopAction {
    const count = toolErrorLoopCount(parts, toolName)
    if (count >= TOOL_ERROR_STOP_AT) return "stop"
    if (count >= TOOL_ERROR_GUIDANCE_AT) return "guide"
    return "none"
  }

  export function toolErrorGuidance(toolName: string) {
    return `OpenScience noticed repeated ${toolName} failures with the same cause this turn. Re-read the error text above and change your approach — fix the exact reported problem, use a different tool, or ask for what you are missing. Do not resubmit a reworded version of the same failing call.`
  }

  export function toolErrorStopMessage(toolName: string) {
    return `OpenScience stopped this turn after three consecutive ${toolName} failures with the same cause. No further ${toolName} calls were attempted. Address the reported problem before retrying, or take a different approach.`
  }

  /** Collect all assistant parts produced for one user request. The prompt loop
   * creates a new assistant message after every tool step, so checking only the
   * current message misses the most common repeated-call failure mode. */
  export function turnMessages(
    messages: MessageV2.WithParts[],
    parentID: string,
  ): (MessageV2.WithParts & { info: MessageV2.Assistant })[] {
    const users = new Map(
      messages
        .filter((message): message is MessageV2.WithParts & { info: MessageV2.User } => message.info.role === "user")
        .map((message) => [message.info.id, message] as const),
    )
    const parent = users.get(parentID)
    const epoch = parent
      ? (SessionLoopState.messageEpoch(parent.info) ?? (SessionLoopState.external(parent) ? parent.info.id : undefined))
      : undefined
    return messages
      .filter((message): message is MessageV2.WithParts & { info: MessageV2.Assistant } => {
        if (message.info.role !== "assistant") return false
        if (!epoch) return message.info.parentID === parentID
        const owner = users.get(message.info.parentID)
        if (!owner) return false
        return SessionLoopState.messageEpoch(owner.info) === epoch || owner.info.id === epoch
      })
      .sort((left, right) => left.info.id.localeCompare(right.info.id))
  }

  export function turnParts(messages: MessageV2.WithParts[], parentID: string): MessageV2.Part[] {
    return turnMessages(messages, parentID).flatMap((message) => message.parts)
  }

  /** An assistant turn's own visible text, normalized for repetition checks:
   * lowercased, whitespace-collapsed, synthetic and hidden parts excluded. */
  export function turnText(turn: MessageV2.WithParts) {
    return turn.parts
      .filter((part): part is MessageV2.TextPart => part.type === "text" && !part.synthetic && !part.ignored)
      .map((part) => part.text)
      .join("\n")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
  }

  /** Finished turns of one request that can still show non-convergence. A
   * terminal error record in the epoch is a trip already taken, so the turns
   * before it cannot fire a guard again; compaction summaries are not the
   * model's answer and never count. */
  export function convergenceWindow(turns: MessageV2.WithParts[]) {
    const tripped = turns.findLastIndex((turn) => turn.info.role === "assistant" && !!turn.info.error)
    return turns
      .slice(tripped + 1)
      .filter((turn) => turn.info.role === "assistant" && !!turn.info.finish && !turn.info.summary)
  }

  /** Trailing continuation turns that ended at the output limit without a
   * completed tool result or text beyond the previous truncated turn. The
   * first truncation always earns a continuation; only what the continuations
   * produce afterwards counts, and any other finish ends the chain. */
  export function outputStall(turns: MessageV2.WithParts[], prefix = 300): number {
    let stalled = 0
    let previous: string | undefined
    for (const turn of turns) {
      if (turn.info.role !== "assistant" || !turn.info.finish || turn.info.summary) continue
      if (turn.info.finish !== "length") {
        stalled = 0
        previous = undefined
        continue
      }
      const text = turnText(turn)
      const completed = turn.parts.some(
        (part) => part.type === "tool" && part.state.status === "completed" && part.metadata?.providerExecuted !== true,
      )
      const repeated = previous !== undefined && (text === previous || sharedPrefixLen(previous, text) >= prefix)
      const progressed = completed || (text.length > 0 && !repeated)
      stalled = previous === undefined || progressed ? 0 : stalled + 1
      previous = text
    }
    return stalled
  }

  function sharedPrefixLen(a: string, b: string): number {
    const n = Math.min(a.length, b.length)
    let i = 0
    while (i < n && a[i] === b[i]) i++
    return i
  }

  /** True when the last 3 finished assistant turns are long AND share a large
   *  identical leading block — the repeated "continuity summary" a weak/local
   *  model emits instead of converging on a final answer (#176). The tool-call
   *  isDoomLoop guard can't see this: the TEXT repeats, not the tool calls. Inputs
   *  are already-normalized turn texts (lowercased, whitespace-collapsed). Kept
   *  conservative — 3 substantial near-identical turns in a row is a signal that
   *  legitimate progress does not produce. */
  export function isTextLoop(turns: string[], minLen = 400, prefix = 300): boolean {
    if (turns.length < 3) return false
    const last = turns.slice(-3)
    const lengths = last.map((t) => t.length)
    if (Math.min(...lengths) < minLen) return false
    if (Math.max(...lengths) / Math.max(1, Math.min(...lengths)) > 1.25) return false
    return sharedPrefixLen(last[0], last[1]) >= prefix && sharedPrefixLen(last[1], last[2]) >= prefix
  }

  /** No tool execution does not mean no inference charge. A timed-out model
   * request has an unknown upstream outcome and must never replay itself. */
  export function retryableProviderError(error: unknown, normalized: ReturnType<NamedError["toObject"]>) {
    return Provider.isRequestTimeoutError(error) ? undefined : SessionRetry.retryable(normalized)
  }

  export function providerFailureAction(
    error: unknown,
    normalized: ReturnType<NamedError["toObject"]>,
    toolStarted: boolean,
  ) {
    if (Provider.isRequestTimeoutError(error)) return { type: "terminal" as const }
    const message = retryableProviderError(error, normalized)
    if (message === undefined) return { type: "terminal" as const }
    if (toolStarted) return { type: "drain" as const, message }
    return { type: "retry" as const, message }
  }

  export type ProviderRetryState = {
    attempt: number
    transientRetries: number
    /** When the step first started waiting for the Wallet (a managed 402 the gateway marked retryable). */
    waitingSince?: number
  }

  /** How long a step may wait for this Wallet's own requests in flight (or a
   * reload), or for the connection its balance check needs, before giving
   * up. Nothing was dispatched in either case, so the wait costs nothing but
   * time; five fixed retries ended real turns on small Wallets while their
   * workers were still finishing, and paused one after a minute offline. */
  export const WALLET_WAIT_BUDGET_MS = 10 * 60_000

  export function consumeProviderRetry(
    state: ProviderRetryState,
    options: { wait?: boolean; now?: number } = {},
  ): ProviderRetryState | undefined {
    if (options.wait) {
      const now = options.now ?? Date.now()
      const since = state.waitingSince ?? now
      if (now - since >= WALLET_WAIT_BUDGET_MS) return
      return { ...state, attempt: state.attempt + 1, waitingSince: since }
    }
    if (state.transientRetries >= MAX_RETRY_ATTEMPTS) return
    return { ...state, attempt: state.attempt + 1, transientRetries: state.transientRetries + 1 }
  }

  /** Raised when a model stream ends without the provider's final event. */
  export class StreamIncompleteError extends Error {
    /** @param withheld why the tools the reply asked for did not run: its end
     * was not confirmed, or the provider reported an error. */
    constructor(readonly withheld?: "unconfirmed" | "error") {
      super("The model's reply ended before the provider finished it")
      this.name = "StreamIncompleteError"
    }
  }

  /** A step that ended without the provider's final event (checked for
   * Ace-managed calls and providers with requireStreamCompletion): no finish reason
   * (the SDK reports "unknown" or, for OpenRouter, "other" until one arrives)
   * and no usage. Every compliant provider stream ends with a finish reason
   * in its last event, so this means the reply was cut off, whatever the
   * transport (HTTP/1.1, HTTP/2) or runtime reported. */
  export function incompleteStep(step: {
    finishReason: string
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
  }) {
    if (step.finishReason !== "unknown" && step.finishReason !== "other") return false
    const usage = step.usage
    const counted = [usage?.inputTokens, usage?.outputTokens, usage?.totalTokens].some(
      (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
    )
    return !counted
  }

  export function incompleteError(error: unknown) {
    if (!(error instanceof StreamIncompleteError)) return
    return new MessageV2.APIError({
      message:
        error.withheld === "error"
          ? "The provider ended the model's reply with an error, so the tool it asked for did not run. Resubmitting starts a new request."
          : error.withheld
            ? "The model asked for a tool, but the provider did not confirm that the reply was complete, so the tool did not run. The connection was probably lost; resubmitting starts a new request. If this provider never sends a finish reason, set `requireStreamCompletion` to `false` in its options."
            : "The model's reply ended before the provider finished it (the connection was probably lost). Partial output and completed tool results are kept; resubmitting starts a new request.",
      isRetryable: false,
      metadata: {
        code: "provider_stream_incomplete",
        openscience_state: "stopped",
        action: "resubmit",
      },
    }).toObject()
  }

  export function timeoutError(error: unknown) {
    const timeout = Provider.requestTimeout(error)
    if (!timeout) return
    return new MessageV2.APIError({
      message: `${timeout.message} Partial output and completed tool results are kept. OpenScience stopped waiting and did not retry automatically. The provider may still bill this request; resubmitting starts a new request.`,
      isRetryable: false,
      metadata: {
        code: "provider_request_timeout",
        openscience_state: "stopped",
        dispatch_state: "outcome_unknown",
        action: "resubmit",
        phase: timeout.phase,
      },
    }).toObject()
  }

  /** File snapshots protect tool side effects. A model that cannot call any
   * advertised tool cannot mutate the workspace, so two Git index passes add
   * latency and contention without creating a useful revert boundary. */
  export function tracks(input: { tools: Record<string, unknown>; toolcall: boolean }) {
    return input.toolcall && Object.keys(input.tools).length > 0
  }

  /** Close a streamed part without replacing its first-output timestamp. */
  export function finishTime(time: { start: number; end?: number } | undefined, end = Date.now()) {
    return {
      start: time?.start ?? end,
      end,
    }
  }

  export const WITHHELD_NOTE =
    "[image withheld: the provider's content filter rejected the request while it was attached; work from the file through code instead of viewing it]"

  /** Remove the images from the tool results the provider refused to look
   * at, most recent first: the current turn's own results, and when it has
   * none left, every result in the session. The note left in the output says
   * why the image is gone, so the model turns to the pixels through code
   * rather than reading the file again. Returns how many were withheld. */
  export async function withholdImages(sessionID: string, messageID: string) {
    const isImage = (attachment: { mime: string }) => attachment.mime.startsWith("image/")
    const scrub = async (parts: MessageV2.Part[]) => {
      let withheld = 0
      for (const part of parts) {
        if (part.type !== "tool" || part.state.status !== "completed") continue
        const attachments = part.state.attachments ?? []
        const images = attachments.filter(isImage)
        if (!images.length) continue
        withheld += images.length
        const kept = attachments.filter((attachment) => !isImage(attachment))
        await Session.updatePart({
          ...part,
          state: {
            ...part.state,
            attachments: kept,
            output: `${part.state.output}\n${images.map(() => WITHHELD_NOTE).join("\n")}`,
          },
        })
      }
      return withheld
    }
    const own = await scrub(await MessageV2.parts(messageID))
    if (own > 0) return own
    let total = 0
    for await (const message of MessageV2.stream(sessionID)) {
      if (message.info.role !== "assistant") continue
      total += await scrub(message.parts)
    }
    return total
  }

  /** A provider policy finish is terminal, but tool side effects are not a
   * textual handoff. Preserve the finish reason while giving every client a
   * retryable error whenever the provider filters the final answer, including
   * turns where one or more tools already ran. */
  export function contentFilterError(finish: string | undefined, parts: MessageV2.Part[]) {
    if (finish !== "content-filter") return
    const hasText = parts.some((part) => part.type === "text" && !part.ignored && part.text.trim().length > 0)
    return new MessageV2.APIError({
      message: hasText
        ? "The provider blocked this response with its content filter after returning partial content. The partial response is preserved. Inspect any completed actions before retrying or choosing another model."
        : "The provider blocked this response with its content filter and returned no content or textual handoff. Retry the request or choose another model.",
      isRetryable: true,
      metadata: {
        action: "retry",
        provider_finish_reason: "content-filter",
      },
    })
  }

  export type Info = Awaited<ReturnType<typeof create>>
  export type Result = Awaited<ReturnType<Info["process"]>>

  type ToolExecutionOutput = {
    title: string
    output: string
    metadata?: Record<string, unknown>
    attachments?: MessageV2.FilePart[]
  }

  type ToolMetadataUpdate = {
    title?: string
    metadata?: Record<string, unknown>
  }

  export class ToolCallConflictError extends Error {
    constructor() {
      super("Provider reused a tool call ID with different input. No duplicate action was taken.")
      this.name = "ToolCallConflictError"
    }
  }

  /**
   * Correlate the AI SDK's stream events with the actual execute promise.
   *
   * A provider may omit `tool-result`, and a fast execute promise may settle
   * before its `tool-call` stream event is observed. Keeping these two channels
   * in one small coordinator makes either ordering durable and lets the
   * processor drain work that has started before it finalizes the turn.
   */
  export function createToolOutcomeCoordinator(input: {
    abort: AbortSignal
    updatePart: (part: MessageV2.ToolPart) => Promise<unknown>
    identity?: { messageID: string; sessionID: string }
    onRejected?: (error: unknown) => void
    onActive?: (active: boolean) => void
  }) {
    const toolcalls: Record<string, MessageV2.ToolPart> = {}
    const outcomes = new Map<
      string,
      | { status: "completed"; input: unknown; output: ToolExecutionOutput; startedAt?: number; endedAt: number }
      | { status: "error"; input: unknown; error: unknown; startedAt?: number; endedAt: number }
    >()
    const active = new Map<string, Promise<void>>()
    const executions = new Map<string, { signature: string; promise: Promise<ToolExecutionOutput> }>()
    const metadataWrites = new Map<string, Promise<void>>()
    const pendingWrites = new Map<string, Promise<void>>()
    const terminalParts = new Map<string, MessageV2.ToolPart>()
    const names = new Map<string, string>()
    const applying = new Set<string>()
    const settled = new Set<string>()
    // The SDK can schedule execute() before the consumer records the streamed
    // placeholder. Reuse its ID so a fast call stays after the reasoning
    // that produced it when the next request replays the transcript.
    const arrivals = new Map<string, { promise: Promise<void>; resolve: () => void }>()
    function arrival(callID: string) {
      const existing = arrivals.get(callID)
      if (existing) return existing
      let resolve = () => {}
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      const created = { promise, resolve }
      arrivals.set(callID, created)
      return created
    }

    async function apply(callID: string) {
      const outcome = outcomes.get(callID)
      if (!outcome || settled.has(callID) || applying.has(callID)) {
        return false
      }
      const initial = toolcalls[callID]
      if (!initial || initial.state.status !== "running") return false
      applying.add(callID)
      try {
        // Tool.Context.metadata() is intentionally fire-and-forget for tool
        // authors. Serialize those writes before the terminal result so a slow
        // progress update can never restore an already-completed part to
        // `running` after execute() returns.
        await pendingWrites.get(callID)
        await metadataWrites.get(callID)
        const match = toolcalls[callID]
        if (!match || match.state.status !== "running" || settled.has(callID)) return false
        const startedAt = outcome.startedAt ?? Math.min(match.state.time.start, outcome.endedAt)
        const time = { start: startedAt, end: Math.max(startedAt, outcome.endedAt) }
        let terminal: MessageV2.ToolPart
        if (outcome.status === "completed") {
          terminal = {
            ...match,
            state: {
              status: "completed",
              input: outcome.input ?? match.state.input,
              ...(match.state.raw ? { raw: match.state.raw } : {}),
              output: outcome.output.output,
              metadata: outcome.output.metadata ?? {},
              title: outcome.output.title,
              time,
              attachments: outcome.output.attachments,
            },
          }
        } else {
          const metadata = ToolRetryGuard.errorMetadata(outcome.error)
          terminal = {
            ...match,
            state: {
              status: "error",
              input: outcome.input ?? match.state.input,
              ...(match.state.raw ? { raw: match.state.raw } : {}),
              error: errorText(outcome.error),
              ...(metadata ? { metadata } : {}),
              time,
            },
          }
        }
        await input.updatePart(terminal)
        terminalParts.set(callID, terminal)
        if (outcome.status === "error") {
          input.onRejected?.(outcome.error)
        }
        settled.add(callID)
        delete toolcalls[callID]
        outcomes.delete(callID)
        return true
      } finally {
        applying.delete(callID)
      }
    }

    async function complete(callID: string, args: unknown, output: ToolExecutionOutput, startedAt?: number) {
      if (settled.has(callID)) return
      outcomes.set(callID, { status: "completed", input: args, output, startedAt, endedAt: Date.now() })
      await apply(callID)
    }

    async function fail(callID: string, args: unknown, error: unknown, startedAt?: number) {
      if (settled.has(callID)) return
      outcomes.set(callID, { status: "error", input: args, error, startedAt, endedAt: Date.now() })
      await apply(callID)
    }

    const coordinator = {
      part(callID: string) {
        return toolcalls[callID]
      },
      /** A recorded call that no execution has picked up. */
      unstarted() {
        return Object.values(toolcalls).some((part) => part.state.status === "pending")
      },
      claim(callID: string, name: string) {
        const canonical = InvalidCall.tool(name)
        const existing = names.get(callID)
        if (existing && existing !== canonical) throw new ToolCallConflictError()
        names.set(callID, canonical)
      },
      closed(callID: string) {
        return settled.has(callID)
      },
      pending(part: MessageV2.ToolPart, write?: () => Promise<unknown>) {
        arrival(part.callID).resolve()
        // The provider SDK invokes execute() on its own schedule, so the call
        // may already be registered as running (or settled) by the time the
        // consumer reaches its tool-input-start event. A second registration
        // would leave an orphan part stuck in `running` forever and send two
        // tool results for one call ID on the next request.
        const existing = toolcalls[part.callID]
        if (settled.has(part.callID) || (existing && existing.state.status !== "pending")) return
        toolcalls[part.callID] = part
        if (!write) return Promise.resolve()
        const persisted = write().then(
          () => undefined,
          () => undefined,
        )
        pendingWrites.set(part.callID, persisted)
        return persisted
      },
      async delta(callID: string, delta: string) {
        const match = toolcalls[callID]
        if (!match || match.state.status !== "pending") return
        const updated: MessageV2.ToolPart = {
          ...match,
          state: {
            ...match.state,
            raw: match.state.raw + delta,
          },
        }
        toolcalls[callID] = updated
        // Keep streamed arguments in memory until the provider closes or
        // materializes the call. Persisting the full, ever-growing `raw` value
        // for every tiny delta creates quadratic disk/event traffic (a 95 KB
        // malformed call previously generated ~75 MB of duplicate events and
        // starved the local server). Pending input is not actionable in the UI;
        // one durable write at the boundary preserves the complete audit bytes.
      },
      async flush(callID: string) {
        const match = toolcalls[callID]
        if (!match || match.state.status !== "pending") return
        await input.updatePart(match)
      },
      async running(part: MessageV2.ToolPart) {
        if (settled.has(part.callID)) {
          const terminal = terminalParts.get(part.callID)
          if (terminal) await input.updatePart(terminal)
          return false
        }
        toolcalls[part.callID] = part
        await apply(part.callID)
        return true
      },
      metadata(callID: string, args: unknown, value: ToolMetadataUpdate) {
        const previous = metadataWrites.get(callID) ?? Promise.resolve()
        const write = previous
          .catch(() => undefined)
          .then(async () => {
            if (settled.has(callID)) return
            const match = toolcalls[callID]
            if (!match || match.state.status !== "running") return
            const updated: MessageV2.ToolPart = {
              ...match,
              state: {
                ...match.state,
                title: value.title,
                metadata: value.metadata ?? {},
                input: (args ?? match.state.input) as Record<string, any>,
                time: {
                  start: match.state.time.start,
                },
              },
            }
            toolcalls[callID] = updated
            await input.updatePart(updated)
          })
          .catch((error) => {
            input.onRejected?.(error)
          })
        metadataWrites.set(callID, write)
        void write.finally(() => {
          if (metadataWrites.get(callID) === write && settled.has(callID)) metadataWrites.delete(callID)
        })
      },
      async result(callID: string, args: unknown, output: ToolExecutionOutput, startedAt?: number) {
        if (executions.has(callID)) return
        await complete(callID, args, output, startedAt)
      },
      async error(callID: string, args: unknown, error: unknown, startedAt?: number) {
        if (executions.has(callID)) return
        await fail(callID, args, error, startedAt)
      },
      execute<T extends ToolExecutionOutput>(callID: string, args: unknown, run: () => Promise<T>, name?: string) {
        if (name) coordinator.claim(callID, name)
        const signature = SearchDedupe.signature(args)
        const existing = executions.get(callID)
        if (existing) {
          if (existing.signature !== signature) throw new ToolCallConflictError()
          return existing.promise as Promise<T>
        }
        const startedAt = Date.now()
        const canonical = names.get(callID)
        const register = (async () => {
          if (!canonical || !input.identity) return
          if (!toolcalls[callID]) {
            await Promise.race([arrival(callID).promise, Bun.sleep(ARRIVAL_GRACE_MS)])
          }
          const previous = toolcalls[callID]
          if (previous?.state.status === "running") return
          // Reuse the streamed placeholder's identity and wait for its write so
          // the running receipt cannot be overtaken by the pending one.
          const placeholder = pendingWrites.get(callID) ?? Promise.resolve()
          const part: MessageV2.ToolPart = {
            id: previous?.id ?? Identifier.ascending("part"),
            messageID: input.identity.messageID,
            sessionID: input.identity.sessionID,
            type: "tool",
            callID,
            tool: canonical,
            metadata: previous?.metadata,
            state: {
              status: "running",
              input: args as Record<string, unknown>,
              ...(previous?.state.status === "pending" && previous.state.raw ? { raw: previous.state.raw } : {}),
              time: { start: startedAt },
            },
          }
          toolcalls[callID] = part
          await placeholder
          await input.updatePart(part)
        })()
        const execution = Promise.resolve()
          .then(() => register)
          .then(run)
          .then(
            async (output) => {
              await complete(callID, args, output, startedAt)
              return output
            },
            async (error) => {
              await fail(callID, args, error, startedAt)
              throw error
            },
          )
        executions.set(callID, { signature, promise: execution })
        const drained = execution.then(
          () => undefined,
          () => undefined,
        )
        active.set(callID, drained)
        input.onActive?.(true)
        void drained.finally(() => {
          if (active.get(callID) === drained) active.delete(callID)
          input.onActive?.(active.size > 0)
        })
        return execution
      },
      started() {
        return executions.size > 0
      },
      active() {
        return active.size > 0
      },
      async drain() {
        const pending = [...active.entries()]
        if (!pending.length) return
        const tasks = pending
          .filter(([callID]) => toolcalls[callID]?.tool === "task" || names.get(callID) === "task")
          .map(([, execution]) => execution)
        // Task owns an abort-aware child loop and always resolves its durable
        // partial receipt after cancellation. Wait for that local finalization
        // so the parent cannot replace completed child work with a generic
        // aborted-tool error. Other tools may ignore cancellation, so they must
        // never hold Stop open.
        if (input.abort.aborted) {
          await Promise.all(tasks)
          return
        }
        const aborted = Promise.withResolvers<void>()
        const onAbort = () => aborted.resolve()
        input.abort.addEventListener("abort", onAbort, { once: true })
        try {
          await Promise.race([Promise.all(pending.map(([, execution]) => execution)), aborted.promise])
          if (input.abort.aborted) await Promise.all(tasks)
        } finally {
          input.abort.removeEventListener("abort", onAbort)
        }
      },
      async reconcile(part: MessageV2.ToolPart) {
        const terminal = terminalParts.get(part.callID)
        if (terminal) {
          await input.updatePart(terminal)
          return true
        }
        return apply(part.callID)
      },
      /** Forget the calls that a failed attempt only announced. Returns their parts. */
      async withdraw() {
        const parts = Object.values(toolcalls).filter((part) => part.state.status === "pending")
        for (const part of parts) {
          await pendingWrites.get(part.callID)
          delete toolcalls[part.callID]
          pendingWrites.delete(part.callID)
          arrivals.delete(part.callID)
          names.delete(part.callID)
        }
        return parts.map((part) => part.id)
      },
      abandon(callID: string) {
        settled.add(callID)
        delete toolcalls[callID]
        outcomes.delete(callID)
      },
    }
    return coordinator
  }

  export function create(input: {
    assistantMessage: MessageV2.Assistant
    sessionID: string
    model: Provider.Model
    abort: AbortSignal
    // Status published while this processor is streaming. Compaction turns pass
    // "compacting" so the UI can show a distinct loader.
    busyStatus?: "busy" | "compacting"
    // Called each time a model request is handed to the transport.
    onDispatch?: () => void
  }) {
    let snapshot: string | undefined
    let blocked = false
    let guardTrip: { kind: "tool_errors" | "repeated_call"; tool: string } | undefined
    let shouldBreakOnDeny = true
    let attempt = 0
    let transientRetries = 0
    let waitingSince: number | undefined
    let resubmits = 0
    let output: ReturnType<typeof outputWatchdog> | undefined
    let needsCompaction = false
    let overflow = false
    let withheld = false

    const toolOutcomes = createToolOutcomeCoordinator({
      abort: input.abort,
      updatePart: Session.updatePart,
      identity: { messageID: input.assistantMessage.id, sessionID: input.assistantMessage.sessionID },
      onActive: (active) => output?.pause(active),
      onRejected(error) {
        if (error instanceof InvalidCall.RepeatedError) {
          blocked = true
          return
        }
        if (error instanceof PermissionNext.RejectedError || error instanceof Question.RejectedError) {
          blocked = shouldBreakOnDeny
        }
      },
    })

    // The doom-loop guards need this request's earlier tool calls. Read the
    // epoch once per step instead of streaming the whole session from disk on
    // every tool call; a part change elsewhere in the session drops the copy.
    let epochHistory: Promise<MessageV2.WithParts[]> | undefined
    const history = () =>
      (epochHistory ??= MessageV2.epoch(input.sessionID, input.assistantMessage.parentID).then(
        (messages) => messages.filter((message) => message.info.id !== input.assistantMessage.id),
        (error: unknown) => {
          // A failed read must not stick to every later tool call of the step.
          epochHistory = undefined
          throw error
        },
      ))
    const invalidate = (sessionID: string, messageID: string) => {
      if (sessionID === input.sessionID && messageID !== input.assistantMessage.id) epochHistory = undefined
    }

    const turnPartsNow = async () =>
      turnParts(
        [
          ...(await history()),
          { info: input.assistantMessage, parts: await MessageV2.parts(input.assistantMessage.id) },
        ],
        input.assistantMessage.parentID,
      )

    const result = {
      get message() {
        return input.assistantMessage
      },
      /** The repetition guard this step tripped, when `process` returned "guard". */
      get guard() {
        return guardTrip
      },
      /** No unit redirected the trip: end the turn the way the guard always did. */
      async stopOnGuard(trip: { kind: "tool_errors" | "repeated_call"; tool: string }) {
        // A repeated incomplete call was announced when it was caught.
        if (trip.kind === "repeated_call") return
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: input.assistantMessage.id,
          sessionID: input.sessionID,
          type: "text",
          synthetic: true,
          text: toolErrorStopMessage(trip.tool),
          time: { start: Date.now(), end: Date.now() },
        } satisfies MessageV2.TextPart)
      },
      partFromToolCall(toolCallID: string) {
        return toolOutcomes.part(toolCallID)
      },
      /**
       * Ask before the same call runs a third time. The SDK can call execute()
       * before the processor consumes the call event. The execution envelope
       * can prevent the action regardless of stream ordering.
       */
      async guardRepeat(toolCallID: string, toolName: string, args: unknown, ask: Tool.Context["ask"]) {
        if (toolName === "invalid") return
        // Tools start at the provider finish, when the step's later calls are
        // already recorded. Judge this call by the ones before it only.
        const parts = await turnPartsNow()
        const position = parts.findLastIndex((part) => part.type === "tool" && part.callID === toolCallID)
        if (!isDoomLoop(position < 0 ? parts : parts.slice(0, position + 1), toolName, args)) return
        await ask({
          permission: "doom_loop",
          patterns: [toolName],
          always: [toolName],
          metadata: { tool: toolName, input: args },
        })
      },
      executeTool<T extends ToolExecutionOutput>(
        toolCallID: string,
        toolName: string,
        args: unknown,
        run: () => Promise<T>,
      ) {
        return toolOutcomes.execute(toolCallID, args, run, toolName)
      },
      async toolResult(toolCallID: string, args: unknown, output: ToolExecutionOutput) {
        await toolOutcomes.result(toolCallID, args, output)
      },
      async toolError(toolCallID: string, args: unknown, error: unknown) {
        await toolOutcomes.error(toolCallID, args, error)
      },
      toolMetadata(toolCallID: string, args: unknown, value: ToolMetadataUpdate) {
        toolOutcomes.metadata(toolCallID, args, value)
      },
      async process(streamInput: LLM.StreamInput) {
        log.info("process")
        const watchers = [
          Bus.subscribe(MessageV2.Event.PartUpdated, (event) =>
            invalidate(event.properties.part.sessionID, event.properties.part.messageID),
          ),
          Bus.subscribe(MessageV2.Event.PartRemoved, (event) =>
            invalidate(event.properties.sessionID, event.properties.messageID),
          ),
          Bus.subscribe(MessageV2.Event.Removed, (event) =>
            invalidate(event.properties.sessionID, event.properties.messageID),
          ),
        ]
        using _watchers = defer(() => watchers.forEach((stop) => stop()))
        const progress = (phase: SessionTelemetry.RequestPhase) =>
          SessionTelemetry.recordProgress({
            sessionID: input.sessionID,
            messageID: input.assistantMessage.id,
            attempt: attempt + 1,
            agent: input.assistantMessage.agent,
            providerID: input.model.providerID,
            modelID: input.model.id,
            phase,
          })
        progress("preparing")
        const prepared = await (async () => {
          // Resolve the transport before touching Atlas. BYOK and subscription
          // turns stay independent from an unrelated saved Ace session.
          const source = await resolveCredentialSource(input.model.providerID, input.model.id)
          // One immutable funding choice spans preflight and every retry/step.
          const funding = await fundingSnapshot(source)
          const config = await Config.get()
          const shouldBreak =
            config.experimental?.continue_loop_on_deny !== true && !HarnessState.continueOnDeny(config, input.sessionID)
          return { source, funding, shouldBreak }
        })().catch((error) => {
          progress("error")
          throw error
        })
        const credentialSource = prepared.source
        const funding = prepared.funding
        const tracking = tracks({ tools: streamInput.tools, toolcall: input.model.capabilities.toolcall })
        needsCompaction = false
        overflow = false
        withheld = false
        shouldBreakOnDeny = prepared.shouldBreak
        let traceRoute = "custom"
        // A worker started from the Deep/Fast lists stops at a usage limit
        // instead of retrying, and a sibling's limit on the same cooldown key
        // stops it too. Every other session has no record and keeps today's path.
        const listWorker = await WorkerRecord.read(input.sessionID).catch(() => undefined)
        const limitStop = listWorker ? new AbortController() : undefined
        let liveTransport: AbortController | undefined
        using _limit = listWorker
          ? await WorkerLimit.register(input.sessionID, listWorker, (limit) => {
              const reason = new WorkerLimit.StopError(limit)
              limitStop!.abort(reason)
              liveTransport?.abort(reason)
            })
          : undefined
        while (true) {
          // This signal cancels only the provider transport. Tools already
          // executing retain their original user-controlled abort signal.
          const transport = new AbortController()
          liveTransport = transport
          // Parts this attempt streamed. A transient failure retries the
          // whole request, so they are withdrawn before the next attempt
          // rather than left in front of the answer that replaces them.
          const attemptParts: string[] = []
          // Whether this attempt produced readable model output; a stream
          // that died before any may be sent once more as a new request.
          let produced = false
          let profile: string | undefined
          try {
            limitStop?.signal.throwIfAborted()
            progress("preparing")
            traceRoute = accessRoute(credentialSource, input.model)

            if (requiresWalletBalance(credentialSource)) managedPreflight(funding)

            const provider = await Provider.getProvider(input.model.providerID)
            // Ace-managed streams always end with a finish reason and usage;
            // other providers opt in (some local OpenAI-compatible servers
            // end complete replies without either). Unset, only a reply with
            // tool calls needs a finish reason; false waives that too.
            const requireCompletion =
              requiresWalletBalance(credentialSource) || provider?.options?.["requireStreamCompletion"] === true
            const deadline = Provider.resolveOutputIdleTimeout(provider.options.outputIdleTimeout)
            output = outputWatchdog({
              timeout: deadline,
              signal: input.abort,
              expire: () => new Provider.RequestTimeoutError("output", deadline || 0),
              onTimeout: (error) => transport.abort(error),
            })
            output.pause(toolOutcomes.active())
            const requestContext = {
              sessionID: input.sessionID,
              messageID: input.assistantMessage.id,
              attempt: attempt + 1,
              resubmit: resubmits,
              agent: streamInput.agent.name,
              modelID: input.model.id,
              abort: transport.signal,
              onProfile: (id: string) => {
                profile = id
              },
              onRequest: () => {
                output?.start()
                progress("connecting")
                input.onDispatch?.()
              },
              ...(credentialSource === "managed" && funding ? { funding } : {}),
            }
            const resolved = { model: input.model }
            const request = streamInput
            const stream = await Provider.withRequestContext(requestContext, () =>
              LLM.stream({
                ...request,
                route: traceRoute,
                trace: { messageID: input.assistantMessage.id, attempt: attempt + 1 },
                allowUnknownFinish: !requireCompletion && provider?.options?.["requireStreamCompletion"] === false,
                onResponse: () => progress("waiting_first_token"),
                onModelResolved: (model) => {
                  resolved.model = model
                },
                onReasoningEffortResolved: async (effort) => {
                  if (input.assistantMessage.reasoningEffort === effort) return
                  input.assistantMessage.reasoningEffort = effort
                  await Session.updateMessage(input.assistantMessage)
                },
              }),
            )
            let currentText: MessageV2.TextPart | undefined
            let reasoningMap: Record<string, MessageV2.ReasoningPart> = {}

            for await (const value of watchOutput(
              output,
              Provider.withRequestContextIterable(requestContext, stream.fullStream),
            )) {
              input.abort.throwIfAborted()
              // First content is the honest first-output timestamp. A role-only
              // delta or an SSE keepalive comment never reaches this branch, and
              // later content refreshes the throttled activity timestamp.
              if (
                (value.type === "text-delta" && value.text.trim().length > 0) ||
                (value.type === "reasoning-delta" &&
                  readableReasoning(reasoningMap[value.id]?.text ?? "", value.text)) ||
                (value.type === "tool-input-delta" && value.delta.trim().length > 0) ||
                value.type === "tool-call"
              ) {
                output.progress()
                progress("streaming")
                produced = true
              }
              switch (value.type) {
                case "start":
                  SessionStatus.set(input.sessionID, { type: input.busyStatus ?? "busy" })
                  break

                case "reasoning-start":
                  if (value.id in reasoningMap) {
                    continue
                  }
                  reasoningMap[value.id] = {
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "reasoning",
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  attemptParts.push(reasoningMap[value.id].id)
                  break

                case "reasoning-delta":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    part.text += value.text
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    if (part.text) await Session.updatePart({ part, delta: value.text })
                  }
                  break

                case "reasoning-end":
                  if (value.id in reasoningMap) {
                    const part = reasoningMap[value.id]
                    // A provider signature authenticates the exact thinking bytes.
                    // Trimming even one trailing byte makes the next turn invalid.
                    part.time = finishTime(part.time)
                    if (value.providerMetadata) part.metadata = value.providerMetadata
                    await Session.updatePart(part)
                    delete reasoningMap[value.id]
                  }
                  break

                case "tool-input-start": {
                  if (toolOutcomes.closed(value.id)) break
                  const known = toolOutcomes.part(value.id)
                  if (known && known.state.status !== "pending") break
                  const part: MessageV2.ToolPart = {
                    id: known?.id ?? Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "tool",
                    tool: value.toolName,
                    callID: value.id,
                    state: {
                      status: "pending",
                      input: {},
                      raw: "",
                    },
                  }
                  // Register before the first await: execute() can start while
                  // this write is in flight and must find this part, not open a
                  // second one for the same call.
                  await toolOutcomes.pending(part, () => Session.updatePart(part))
                  break
                }

                case "tool-input-delta":
                  await toolOutcomes.delta(value.id, value.delta)
                  break

                case "tool-input-end":
                  await toolOutcomes.flush(value.id)
                  break

                case "tool-call": {
                  toolOutcomes.claim(value.toolCallId, value.toolName)
                  const match = toolOutcomes.part(value.toolCallId)
                  if (match && !toolOutcomes.closed(value.toolCallId)) {
                    const metadata = value.providerExecuted
                      ? { ...value.providerMetadata, providerExecuted: true }
                      : value.providerMetadata
                    if (
                      match.state.status === "pending" &&
                      request.tools[value.toolName]?.execute &&
                      !value.providerExecuted &&
                      !value.invalid
                    ) {
                      // The SDK may still reject execution at the provider finish.
                      // The execution envelope owns the transition to running.
                      const part: MessageV2.ToolPart = {
                        ...match,
                        tool: value.toolName,
                        metadata,
                        state: { ...match.state, input: value.input },
                      }
                      await toolOutcomes.pending(part, () => Session.updatePart(part))
                    } else {
                      const part = await Session.updatePart({
                        ...match,
                        tool: value.toolName,
                        state: {
                          status: "running",
                          input: value.input,
                          ...(match.state.raw ? { raw: match.state.raw } : {}),
                          time: { start: match.state.status === "running" ? match.state.time.start : Date.now() },
                        },
                        metadata,
                      })
                      // Some providers omit the terminal tool-result event.
                      // Apply an outcome that settled before this part existed.
                      await toolOutcomes.running(part as MessageV2.ToolPart)
                    }
                  }

                  // The repeated-call guard for executing tools lives in the
                  // execution envelope (guardRepeat), where an ask can still
                  // stop the call. Only the harmless `invalid` placeholder,
                  // which executes nothing, is judged from the stream here.
                  // The trip is a guard like the others: the loop lets a unit
                  // redirect it, and the units that speak before a finish
                  // speak; a dead stop here once ended an unattended run at
                  // step six with nothing delivered.
                  if (value.toolName === "invalid") {
                    const parts = await turnPartsNow()
                    if (isMalformedLoop(parts, value.input)) {
                      const source = InvalidCall.signature(value.input).split(":", 1)[0]
                      guardTrip = { kind: "repeated_call", tool: source }
                      await Session.updatePart({
                        id: Identifier.ascending("part"),
                        messageID: input.assistantMessage.id,
                        sessionID: input.sessionID,
                        type: "text",
                        synthetic: true,
                        text: `OpenScience stopped two repeated incomplete ${source} calls before execution. No action was taken.`,
                        time: { start: Date.now(), end: Date.now() },
                      } satisfies MessageV2.TextPart)
                    }
                  }
                  break
                }
                case "tool-result": {
                  await result.toolResult(value.toolCallId, value.input, value.output)
                  break
                }

                case "tool-error": {
                  await result.toolError(value.toolCallId, value.input, value.error)
                  break
                }
                case "error":
                  throw value.error

                case "start-step": {
                  snapshot = tracking ? await Snapshot.track() : undefined
                  const step = await Session.updatePart({
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.sessionID,
                    snapshot,
                    type: "step-start",
                  })
                  attemptParts.push(step.id)
                  break
                }

                case "finish-step":
                  // A reply cut off before the provider's final event must not
                  // pass as a complete answer.
                  if (requireCompletion && incompleteStep(value)) throw new StreamIncompleteError()
                  // The call and hold travel on this step's own response: in
                  // a multi-step tool stream the SDK may already be fetching
                  // the next step, so shared request state would name it.
                  const stepCall = CallLink.fromResponse(value.response?.headers, value.response?.id)
                  const funded = requiresWalletBalance(credentialSource)
                  const usage = Session.getUsage({
                    model: resolved.model,
                    tier: streamInput.user.tier,
                    usage: value.usage,
                    metadata: value.providerMetadata,
                    fundingFeeBps: funded
                      ? ManagedPricing.fundingFeeBps(resolved.model, streamInput.user.tier)
                      : undefined,
                  })
                  // Each step is one gateway request the Wallet settles a
                  // moment after its stream ends; announce it here rather than
                  // at the response headers, which predate the charge.
                  if (funded) OpenScience.noteManagedSpend()
                  const observation = UsageLogging.reported(
                    value.usage,
                    value.providerMetadata,
                    resolved.model.providerID,
                  )
                  const route = accessRoute(credentialSource, resolved.model)
                  const subscription = route === "chatgpt" || route === "subscription"
                  const stepPartID = Identifier.ascending("part")
                  input.assistantMessage.finish = value.finishReason
                  input.assistantMessage.modelID = resolved.model.id
                  input.assistantMessage.tier = usage.tier
                  input.assistantMessage.cost += usage.cost
                  input.assistantMessage.tokens = usage.tokens
                  await Session.updatePart({
                    id: stepPartID,
                    reason: value.finishReason,
                    snapshot: tracking ? await Snapshot.track() : undefined,
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "step-finish",
                    usage: {
                      route,
                      reported: observation.usage,
                      reportedCostUSD: observation.cost_usd,
                      cost: {
                        source: subscription ? "subscription" : usage.costSource,
                        amountUSD: subscription || usage.costSource === "unknown" ? null : usage.cost,
                      },
                      provider: resolved.model.providerID,
                      model: resolved.model.id,
                      time: Date.now(),
                      ...(stepCall && {
                        call: stepCall.id,
                        ...(stepCall.hold && { hold: stepCall.hold }),
                        ...(stepCall.providerRequest && { providerRequest: stepCall.providerRequest }),
                      }),
                    },
                    tier: usage.tier,
                    tokens: usage.tokens,
                    cost: usage.cost,
                  })
                  await Session.updateMessage(input.assistantMessage)
                  if (snapshot) {
                    const patch = await Snapshot.patch(snapshot)
                    if (patch.files.length) {
                      await Session.updatePart({
                        id: Identifier.ascending("part"),
                        messageID: input.assistantMessage.id,
                        sessionID: input.sessionID,
                        type: "patch",
                        hash: patch.hash,
                        files: patch.files,
                      })
                    }
                    snapshot = undefined
                  }
                  SessionSummary.summarize({
                    sessionID: input.sessionID,
                    messageID: input.assistantMessage.parentID,
                  }).catch((error) => log.error("failed to summarize session", { sessionID: input.sessionID, error }))
                  // Only compact MID-TASK — when the agent is still going (more tool calls).
                  // On a completed answer (finish "stop"/"length"/…) we must NOT compact here:
                  // that would auto-resume a finished request and make the agent invent
                  // unrequested work. Instead the turn just ends and yields; the NEXT user
                  // message trips the proactive start-of-turn check (claude-code's model).
                  // Also skip the summary turn itself: its input IS the over-threshold history
                  // being compacted, so it would always trip isOverflow.
                  if (
                    !input.assistantMessage.summary &&
                    MessageV2.isContinuing(value.finishReason) &&
                    (await SessionCompaction.isOverflow({
                      tokens: usage.tokens,
                      model: input.model,
                      // The start-of-turn check honours the turn's own context
                      // limit; judging mid-task against the full window would
                      // let a smaller configured window overflow.
                      context: streamInput.user.context,
                    }))
                  ) {
                    needsCompaction = true
                  }
                  // A "length" finish with an over-threshold token count is NOT a
                  // finished answer — the turn was truncated mid-thought (often right
                  // before a tool call, leaving a pending tool part). isContinuing()
                  // excludes "length", so the block above skips it. Treat it as a
                  // context overflow: compact history and re-run the SAME user message
                  // against the summary. A genuine max-output truncation (small input)
                  // has isOverflow=false; the outer prompt loop recovers it with a
                  // bounded synthetic continuation so partial file writes are not
                  // mistaken for task completion.
                  if (
                    !input.assistantMessage.summary &&
                    value.finishReason === "length" &&
                    (await SessionCompaction.isOverflow({
                      tokens: usage.tokens,
                      model: input.model,
                      // The start-of-turn check honours the turn's own context
                      // limit; judging mid-task against the full window would
                      // let a smaller configured window overflow.
                      context: streamInput.user.context,
                    }))
                  ) {
                    overflow = true
                    input.assistantMessage.finish = "compact"
                  }
                  // The SDK runs no local call without a confirmed finish. Say so
                  // instead of ending the turn as if the model had answered.
                  if ((value.finishReason === "other" || value.finishReason === "error") && toolOutcomes.unstarted())
                    throw new StreamIncompleteError(value.finishReason === "error" ? "error" : "unconfirmed")
                  break

                case "text-start":
                  currentText = {
                    id: Identifier.ascending("part"),
                    messageID: input.assistantMessage.id,
                    sessionID: input.assistantMessage.sessionID,
                    type: "text",
                    text: "",
                    time: {
                      start: Date.now(),
                    },
                    metadata: value.providerMetadata,
                  }
                  attemptParts.push(currentText.id)
                  break

                case "text-delta":
                  if (currentText) {
                    currentText.text += value.text
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    if (currentText.text)
                      await Session.updatePart({
                        part: currentText,
                        delta: value.text,
                      })
                  }
                  break

                case "text-end":
                  if (currentText) {
                    currentText.text = currentText.text.trimEnd()
                    const textOutput = await Plugin.trigger(
                      "experimental.text.complete",
                      {
                        sessionID: input.sessionID,
                        messageID: input.assistantMessage.id,
                        partID: currentText.id,
                      },
                      { text: currentText.text },
                    )
                    currentText.text = textOutput.text
                    currentText.time = finishTime(currentText.time)
                    if (value.providerMetadata) currentText.metadata = value.providerMetadata
                    await Session.updatePart(currentText)
                  }
                  currentText = undefined
                  break

                case "finish":
                  break

                default:
                  log.info("unhandled", {
                    ...value,
                  })
                  continue
              }
              if (needsCompaction || overflow) break
            }
            transport.signal.throwIfAborted()

            const filtered = contentFilterError(
              input.assistantMessage.finish,
              await MessageV2.parts(input.assistantMessage.id),
            )
            if (filtered) {
              const error = MessageV2.fromError(filtered, { providerID: input.model.providerID })
              input.assistantMessage.error = error
              Bus.publish(Session.Event.Error, {
                sessionID: input.assistantMessage.sessionID,
                error,
              })
            }
          } catch (e: any) {
            // A credential revision that cancelled this turn carries its cause
            // on the controller. Record that cause, not the SDK's generic
            // "operation was aborted", but only when `e` is that abort: an
            // unrelated failure thrown after the abort keeps its own identity.
            const cause = CredentialRevocation.cancelled(e, input.abort) ?? transport.signal.reason ?? e
            log.error("process", {
              error: cause,
              ...(cause !== e ? { thrown: e } : {}),
              stack: JSON.stringify(e.stack),
            })
            const error =
              timeoutError(cause) ??
              incompleteError(cause) ??
              (await rejection(
                input.model,
                cause,
                MessageV2.fromError(cause, { providerID: input.model.providerID }),
                profile,
              ))
            // A context-window overflow is deterministic — retrying the same
            // oversized input can only fail again. Signal the outer loop (via the
            // "overflow" return below) to compact + resume instead of burning
            // retries or surfacing an error. Checked BEFORE retryable() so it
            // isn't swallowed by the generic "Provider Server Error" bucket.
            overflow = SessionRetry.isContextOverflow(error)
            if (overflow) {
              log.info("context overflow — compacting instead of retrying", { sessionID: input.sessionID })
              // Mark the turn finished so it isn't persisted as a blank, statusless
              // assistant bubble; the outer loop compacts it away and resumes.
              input.assistantMessage.finish = "compact"
            }
            // An image the provider's content filter refuses is refused on
            // every retry, so the same request is never resent: the images are
            // withheld from the results that carried them and the outer loop
            // runs the step again on the amended transcript. Only when there is
            // no image left to withhold is the refusal the turn's error.
            if (!overflow && SessionRetry.isInputContentPolicy(error)) {
              const count = await withholdImages(input.sessionID, input.assistantMessage.id).catch(() => 0)
              if (count > 0) {
                log.info("provider refused an image; withheld and retrying", { sessionID: input.sessionID, count })
                // No finish reason: a finish would read as a final answer to
                // the loop, and "compact" would start a compaction. The step's
                // tool calls and their amended results stay; the next step
                // continues from them.
                withheld = true
              }
            }
            if (!overflow && !withheld) {
              // A silent provider retrying ten times at the same idle deadline
              // recreates the original 50-minute failure. Idle expiry is a
              // terminal, actionable outcome; other transient failures retain
              // the existing retry policy.
              const action = iife(() => {
                const decided = providerFailureAction(cause, error, toolOutcomes.started())
                if (decided.type !== "terminal" || toolOutcomes.started()) return decided
                if (resubmits >= 1 || !SessionRetry.resubmittable(error, { output: produced })) return decided
                resubmits += 1
                return {
                  type: "retry" as const,
                  message: "The request got no response; resubmitting it once as a new request",
                }
              })
              const limit = listWorker
                ? await WorkerLimit.detect({
                    sessionID: input.sessionID,
                    info: listWorker,
                    error,
                    stopped: limitStop?.signal,
                  })
                : undefined
              if (!limit && action.type === "retry") {
                const retry = consumeProviderRetry(
                  { attempt, transientRetries, waitingSince },
                  { wait: SessionRetry.walletWait(error) || SessionRetry.balanceWait(error) },
                )
                if (retry) {
                  attempt = retry.attempt
                  transientRetries = retry.transientRetries
                  waitingSince = retry.waitingSince
                  const delay = SessionRetry.delay(attempt, error.name === "APIError" ? error : undefined)
                  await SessionTraceStore.recordRetry({
                    sessionID: input.sessionID,
                    messageID: input.assistantMessage.id,
                    attempt,
                    message: action.message,
                    delayMs: delay,
                  })
                  SessionStatus.set(input.sessionID, {
                    type: "retry",
                    attempt,
                    message: action.message,
                    next: Date.now() + delay,
                  })
                  // No tool ran (that would have been a drain), so nothing of
                  // this attempt is authoritative; the retry starts clean.
                  for (const partID of [...attemptParts, ...(await toolOutcomes.withdraw())]) {
                    await Session.removePart({
                      sessionID: input.sessionID,
                      messageID: input.assistantMessage.id,
                      partID,
                    }).catch(() => undefined)
                  }
                  // A sibling's limit also ends a list worker's wait.
                  const wake = limitStop ? AbortSignal.any([input.abort, limitStop.signal]) : input.abort
                  await SessionRetry.sleep(delay, wake).catch(() => {})
                  continue
                }
              }
              if (!limit && action.type === "drain") {
                log.warn("provider stream ended after tool execution started; draining authoritative tool outcome", {
                  sessionID: input.sessionID,
                  error: error.name,
                })
              }
              // A list worker at a limit stops with no retry and no wait: the
              // main agent may resume it on the next entry of its list.
              if (limit) input.assistantMessage.error = WorkerLimit.error(limit)
              else if (action.type !== "drain") input.assistantMessage.error = SessionRetry.terminal(error)
              // A user-initiated abort is a clean cancellation, not a failure —
              // record it on the message but don't fire the session Error event.
              if (!limit && action.type !== "drain" && !MessageV2.AbortedError.isInstance(error)) {
                Bus.publish(Session.Event.Error, {
                  sessionID: input.assistantMessage.sessionID,
                  error: input.assistantMessage.error,
                })
              }
            }
          } finally {
            output?.dispose()
            output = undefined
            transport.abort(new DOMException("Provider stream closed", "AbortError"))
          }
          // `fullStream` can close without a terminal tool-result even though
          // the SDK already started execute(). Do not publish a completed
          // assistant turn until those authoritative execute promises settle.
          await toolOutcomes.drain()
          if (snapshot) {
            const patch = await Snapshot.patch(snapshot)
            if (patch.files.length) {
              await Session.updatePart({
                id: Identifier.ascending("part"),
                messageID: input.assistantMessage.id,
                sessionID: input.sessionID,
                type: "patch",
                hash: patch.hash,
                files: patch.files,
              })
            }
            snapshot = undefined
          }
          await Session.flushPendingParts(input.sessionID)
          const p = await MessageV2.parts(input.assistantMessage.id)
          const interruption =
            CredentialRevocation.interruption(input.abort.reason) ?? SessionRestart.interruption(input.abort.reason)
          for (const part of p) {
            // A terminated stream may omit text/reasoning end events. Preserve
            // the exact partial bytes, but stop every live duration clock.
            if ((part.type === "reasoning" || part.type === "text") && part.time && !part.time.end) {
              await Session.updatePart({ ...part, time: finishTime(part.time) })
            }
            if (part.type === "tool" && part.state.status !== "completed" && part.state.status !== "error") {
              if (await toolOutcomes.reconcile(part)) continue
              await Session.updatePart(
                overflow
                  ? abortedToolPart(
                      part,
                      "Model output was truncated before the tool call completed (context limit); no action was taken. Compacting and retrying.",
                      { explain: false },
                    )
                  : abortedToolPart(part, interruption?.message ?? "Tool execution aborted"),
              )
              toolOutcomes.abandon(part.callID)
            }
          }
          // Repeated same-signature tool errors that the input-based doom-loop
          // guard cannot see (the model reworded its arguments each time). On the
          // second such error, append corrective guidance to the tool result the
          // model will read next; on the third, stop the turn.
          if (!overflow && !withheld && !needsCompaction && !blocked && !input.assistantMessage.error) {
            const lastError = p.findLast(
              (part): part is MessageV2.ToolPart => part.type === "tool" && part.state.status === "error",
            )
            if (lastError && lastError.state.status === "error") {
              const all = await Array.fromAsync(MessageV2.stream(input.sessionID))
              // A harness redirect opens a fresh window: failures before it were
              // already answered, so only those after it count toward the next trip.
              const redirect = all.find(
                (message) => message.info.role === "user" && SessionLoopState.messageKind(message.info) === "harness",
              )
              const scoped = redirect ? all.filter((message) => message.info.id > redirect.info.id) : all
              const history = turnParts(scoped, input.assistantMessage.parentID)
              const action = toolErrorLoopAction(history, lastError.tool)
              if (action !== "none" && !lastError.state.error.includes(toolErrorGuidance(lastError.tool))) {
                await Session.updatePart({
                  ...lastError,
                  state: {
                    ...lastError.state,
                    error: `${lastError.state.error}\n\n${toolErrorGuidance(lastError.tool)}`,
                  },
                })
              }
              // The loop decides what a tripped guard means: a harness unit may
              // redirect the model instead of ending the turn.
              if (action === "stop") guardTrip = { kind: "tool_errors", tool: lastError.tool }
            }
          }
          // A turn paused for a restart is left unfinished on purpose: no error,
          // no completion time. That is the shape of a turn the process died
          // under, and the next process's resumeInterrupted continues it.
          if (SessionRestart.interruption(input.abort.reason)) {
            input.assistantMessage.error = undefined
            await Session.updateMessage(input.assistantMessage)
            progress("done")
            return "stop"
          }
          input.assistantMessage.time.completed = Date.now()
          await Session.updateMessage(input.assistantMessage)
          progress(input.assistantMessage.error ? "error" : "done")
          if (overflow) return "overflow"
          if (withheld) return "withheld"
          if (needsCompaction) return "compact"
          if (guardTrip) return "guard"
          if (blocked) return "stop"
          if (input.assistantMessage.error) return "stop"
          return "continue"
        }
      },
    }
    return result
  }
}
