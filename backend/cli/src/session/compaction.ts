import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Session } from "."
import { Identifier } from "../id/id"
import { Instance } from "../project/instance"
import { Provider } from "../provider/provider"
import { MessageV2 } from "./message-v2"
import { SystemPrompt } from "./system"
import z from "zod"
import { SessionPrompt } from "./prompt"
import { Token } from "../util/token"
import { Log } from "../util/log"
import { SessionProcessor } from "./processor"
import { SessionTelemetry } from "./telemetry"
import { fn } from "@synsci/util/fn"
import { Agent } from "@/agent/agent"
import { PermissionNext } from "@/permission/next"
import { ToolVisibility } from "@/tool/visibility"
import { assertNotGitSettings } from "@/tool/external-directory"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import path from "node:path"
import fs from "node:fs/promises"
import { SessionFilesystem } from "./filesystem"
import { SafeFileIO } from "@/file/safe-io"
import { SessionLoopState } from "./loop-state"
import { resolveAccessRoute, type AccessRoute } from "./access-route"
import { TokenUsage } from "@synsci/util/token-usage"
import { NamedError } from "@synsci/util/error"
import { asSchema, jsonSchema, type Tool as AITool } from "ai"

export namespace SessionCompaction {
  const log = Log.create({ service: "session.compaction" })

  export const Event = {
    Compacted: BusEvent.define(
      "session.compacted",
      z.object({
        sessionID: z.string(),
      }),
    ),
  }

  const COMPACTION_BUFFER = 20_000

  // Assumed context window when a provider reports 0 (local / OpenAI-compatible
  // / Codex). Matches the existing unknown-model fallback at provider.ts:770.
  // Overridable via config.compaction.fallbackContext — a small local model
  // (e.g. an 8k Ollama build reporting context 0) should lower it, or proactive
  // compaction never fires until far past its real window.
  export const FALLBACK_CONTEXT = 128_000

  // How many of the most-recent images to keep in full in the model request. Older
  // images are replaced with a text placeholder (they stay on disk, re-readable) so a
  // session that reads many figures can't bloat the window with re-shipped base64.
  /** Images travel as images on every route now, at a few thousand tokens
   * each, so the window can hold a working set of figures; the previous cap of
   * one dated from when a figure's base64 was billed as prompt text. */
  export const KEEP_RECENT_IMAGES = 20

  /** `compaction.recentImages` widens that window for figure-heavy sessions on
   * models with room for it; the default is unchanged. */
  export function recentImages(config: Pick<Config.Info, "compaction">) {
    const value = config.compaction?.recentImages
    return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : KEEP_RECENT_IMAGES
  }

  /** Decoded image bytes one request may carry. The managed gateway sits
   * behind an edge proxy that drops request bodies past a few megabytes with
   * a bare 502, and a retry of the same body fails the same way; a provider's
   * own API takes tens of megabytes. Text is budgeted separately, so the
   * managed figure is what leaves a long transcript room beside the images. */
  /** Tool results are cut to this many characters on the reduced-fidelity
   * summarization attempt, the same bound OpenCode applies to every
   * summarizer input. */
  export const REDUCED_TOOL_OUTPUT_CHARS = 2_000

  export const IMAGE_BYTES_MANAGED = 2 * 1024 * 1024
  export const IMAGE_BYTES_DIRECT = 12 * 1024 * 1024

  export function imageBytes(route: AccessRoute | undefined) {
    return route === "managed" ? IMAGE_BYTES_MANAGED : IMAGE_BYTES_DIRECT
  }

  // Flat per-image token cost for pruning decisions. A tool output's TEXT is tiny but
  // its image attachments are ~1-2k tokens each; counting only text made image-heavy
  // outputs invisible to prune. Single source of truth is MessageV2.IMAGE_TOKENS (shared
  // with context-composition telemetry); re-exported here for the prune math.
  export const IMAGE_TOKEN_ESTIMATE = MessageV2.IMAGE_TOKENS

  // OpenCode's automatic budget: leave a response reserve, or a 20k buffer below
  // an explicit input cap. Unknown/small local model windows retain their fallback
  // and half-window clamp so missing metadata cannot cause compaction every turn.
  /** The context a turn budgets when the request names none. A catalog that
   * prices the window in tiers puts a cliff at the first boundary (Astra
   * doubles every input rate past 272K), and once a session crosses it, every
   * later step pays the higher rate on its whole prompt. Compacting a little
   * before the boundary keeps the session on the cheap side; a turn that
   * names the full window opts out. */
  export function defaultContext(model: Provider.Model, capacity: number): number {
    if (
      model.contextDefault &&
      model.contextDefault <= capacity &&
      model.contextOptions?.includes(model.contextDefault)
    )
      return model.contextDefault
    const base = model.cost
    const tiered = (base?.tiers ?? [])
      .filter(
        (tier) =>
          tier.threshold < capacity && (tier.input > (base?.input ?? 0) || tier.cache.read > (base?.cache?.read ?? 0)),
      )
      .map((tier) => tier.threshold)
    const legacy = base?.experimentalOver200K && capacity > 200_000 ? [200_000] : []
    const boundary = [...tiered, ...legacy].sort((a, b) => a - b)[0]
    return boundary ?? capacity
  }

  export function usableContext(
    model: Provider.Model,
    config: Config.Info,
    requestedContext?: number,
    options?: { tiers?: boolean },
  ): { context: number; usable: number } {
    const positive = (value: number | undefined) =>
      value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
    if (requestedContext !== undefined && positive(requestedContext) === undefined) {
      throw new Error("The selected context size must be a positive whole number of tokens.")
    }
    // Custom/OpenAI-compatible model metadata is less strict than per-turn
    // context input. Invalid limits must not enlarge a budget or make it zero.
    const capacity = positive(model.limit.context) ?? positive(config.compaction?.fallbackContext) ?? FALLBACK_CONTEXT
    // The pricing boundary is a budget for compaction, not a limit the model
    // has: a caller asking for the window itself (`tiers: false`) learns what
    // a single request may hold.
    const context = Math.min(
      capacity,
      requestedContext ?? (options?.tiers === false ? capacity : defaultContext(model, capacity)),
    )
    const maximum = positive(SessionPrompt.OUTPUT_TOKEN_MAX) ?? 32_000
    const cap = Math.min(positive(model.limit.output) ?? maximum, maximum)
    const output = Math.min(cap, Math.floor(context / 2))
    const inputLimit = positive(model.limit.input)
    const input = inputLimit ? Math.min(inputLimit, context) : undefined
    const usable = input
      ? Math.min(input - Math.min(COMPACTION_BUFFER, output, Math.floor(input / 2)), context - output)
      : context - output
    return { context, usable }
  }

  /** Room a turn keeps beside its PDFs, for instructions, tools and the work. */
  const DOCUMENT_ROOM = 40_000

  /** The PDFs a request replaces with a note. One that filled the window was
   * dropped by the compaction it caused and opened again after it, without end. */
  export function withheldDocuments(messages: MessageV2.WithParts[], model: Provider.Model, usable: number) {
    const hard = Math.floor(usable * SessionPrompt.CONTEXT_PREFLIGHT_MARGIN)
    return MessageV2.withheldDocuments(messages, model, Math.max(hard - DOCUMENT_ROOM, Math.floor(hard / 4)))
  }

  export async function isOverflow(input: {
    tokens: MessageV2.Assistant["tokens"]
    model: Provider.Model
    context?: number
  }) {
    const config = await Config.get()
    if (config.compaction?.auto === false) return false
    const { usable } = usableContext(input.model, config, input.context)
    return TokenUsage.total(input.tokens) >= usable
  }

  // Circuit breaker (P2.5). A compaction that reclaims less than this fraction of the
  // pre-compaction context is "ineffective" — fixed system+tool+summary overhead already
  // dominates the window, so re-compacting won't help. After this many consecutive
  // ineffective compactions we stop proactively compacting for the session and let the
  // reactive overflow-error path be the only backstop — a runaway session can't spin
  // burning tokens on doomed summaries.
  export const EFFECTIVE_COMPACTION_RATIO = 0.1
  export const CIRCUIT_BREAKER_LIMIT = 3

  const breakerState = Instance.state(() => ({}) as Record<string, number>)

  // Record a compaction's effectiveness. An unmeasurable `before` (0/undefined) leaves the
  // counter untouched — we don't punish what we can't judge. Returns whether the breaker
  // is now tripped.
  export function noteCompaction(input: { sessionID: string; before?: number; reclaimed: number }) {
    const state = breakerState()
    if (input.before && input.before > 0) {
      const effective = input.reclaimed / input.before >= EFFECTIVE_COMPACTION_RATIO
      state[input.sessionID] = effective ? 0 : (state[input.sessionID] ?? 0) + 1
    }
    return { tripped: (state[input.sessionID] ?? 0) >= CIRCUIT_BREAKER_LIMIT }
  }

  export function breakerTripped(sessionID: string) {
    return (breakerState()[sessionID] ?? 0) >= CIRCUIT_BREAKER_LIMIT
  }

  export function breakerCount(sessionID: string) {
    return breakerState()[sessionID] ?? 0
  }

  export function resetBreaker(sessionID: string) {
    const reset = (breakerState()[sessionID] ?? 0) > 0
    delete breakerState()[sessionID]
    return reset
  }

  /** Restore the compaction breaker after a backend restart from hidden,
   * ignored markers in the durable session transcript. */
  export function restoreBreaker(sessionID: string, messages: MessageV2.WithParts[]) {
    const count = SessionLoopState.breaker(messages, EFFECTIVE_COMPACTION_RATIO)
    if (count > 0) breakerState()[sessionID] = count
    if (count === 0) delete breakerState()[sessionID]
    return { count, tripped: count >= CIRCUIT_BREAKER_LIMIT }
  }

  /** Persist a breaker transition on a user message. Ignored user text is
   * neither rendered nor sent to the provider, but survives compaction and a
   * full backend restart with the rest of the transcript. */
  export async function persistBreaker(input: {
    sessionID: string
    messageID: string
    transaction: string
    before?: number
    reclaimed?: number
    reset?: boolean
  }) {
    await Session.updatePart({
      id: SessionLoopState.partID(input.transaction, input.reset ? "breaker-reset" : "breaker"),
      messageID: input.messageID,
      sessionID: input.sessionID,
      type: "text",
      text: "",
      synthetic: true,
      ignored: true,
      metadata: input.reset
        ? SessionLoopState.compactionReset(input.transaction)
        : SessionLoopState.compaction({
            transaction: input.transaction,
            before: input.before,
            reclaimed: input.reclaimed ?? 0,
          }),
    } satisfies MessageV2.TextPart)
  }

  /** Queue the turn that resumes after an automatic compaction. When the
   * person's newest request follows the handoff verbatim (it lay in the tail
   * the summary never saw), the resumed turn is that request's work, so it
   * is never told the objective may already be complete. */
  export async function continueAfter(user: MessageV2.User, options?: { live?: boolean }) {
    const trust =
      "Trust it as an accurate record — do not re-read files or re-verify completed work unless the immediate step actually requires it."
    const text = options?.live
      ? `Continue the user's newest request, which follows the handoff above verbatim, from the handoff's 'Next Move'. ${trust} Do NOT start new work, investigations, or analyses they did not ask for.`
      : `Continue from the 'Next Move' in the handoff above. ${trust} If the Objective is already complete, give the user your result and stop; do NOT start new work, investigations, or analyses they did not ask for.`
    const stored = await MessageV2.get({ sessionID: user.sessionID, messageID: user.id })
    if (stored.info.role !== "user" || stored.info.internal?.type !== "compaction") return
    const reserved = stored.info.internal.continuationID
    const id = reserved ?? (await MessageV2.nextMessageID(user.sessionID))
    if (!reserved) {
      stored.info.internal.continuationID = id
      await Session.updateMessage(stored.info)
    }
    const epoch = SessionLoopState.messageEpoch(stored.info) ?? stored.info.id
    const message = await Session.updateMessage({
      id,
      role: "user",
      sessionID: stored.info.sessionID,
      time: {
        created: Date.now(),
      },
      agent: stored.info.agent,
      model: stored.info.model,
      effort: MessageV2.resolveResearchEffort(stored.info.effort),
      ...SessionLoopState.controls(stored.info),
      internal: SessionLoopState.intent({ kind: "compaction", text, epoch, transaction: id }),
    })
    await Session.updatePart({
      id: SessionLoopState.partID(id, "continuation"),
      messageID: message.id,
      sessionID: stored.info.sessionID,
      type: "text",
      synthetic: true,
      metadata: SessionLoopState.continuation("compaction"),
      text,
      time: {
        start: Date.now(),
        end: Date.now(),
      },
    })
    return message
  }

  /** Complete the side effects of one durable compaction transaction. Handoff
   * writes are overwrite-idempotent, the finalization part has a deterministic
   * ID, and automatic continuation is queued only when recovery says it is
   * still required. */
  export async function recover(input: SessionLoopState.PendingCompaction) {
    const messages = await Session.messages({ sessionID: input.carrier.info.sessionID })
    const current = SessionLoopState.pendingCompaction(messages)
    if (
      !current ||
      current.carrier.info.id !== input.carrier.info.id ||
      current.summary.info.id !== input.summary.info.id
    )
      return
    const intent = current.carrier.info.internal
    if (intent?.type !== "compaction") return
    const transaction = intent.transaction || current.carrier.info.id
    const summary = current.summary.parts
      .filter((part) => part.type === "text")
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
      .trim()
    const truncated = current.summary.info.finish === "length"
    if (!summary || truncated) {
      const error = new NamedError.Unknown({
        message: truncated
          ? "Compaction reached the model output limit before the handoff was complete. OpenScience stopped this turn and preserved the original context. Retry /compact with a model that supports a larger output, shorten the request, or start a new session."
          : "Compaction finished without producing a usable summary. OpenScience stopped this turn and preserved the original context. Retry /compact with a different model, shorten the request, or start a new session.",
      }).toObject()
      current.summary.info.error = error
      current.summary.info.finish = "stop"
      current.summary.info.time.completed ??= Date.now()
      await Session.updateMessage(current.summary.info)
      Bus.publish(Session.Event.Error, { sessionID: current.carrier.info.sessionID, error })
      return "stop" as const
    }
    const before = intent.before ?? 0
    const requests = current.carrier.parts.find(
      (part): part is MessageV2.CompactionPart => part.type === "compaction",
    )?.requests
    const reclaimed = Math.max(
      0,
      (intent.headTokens ?? before) - Token.estimate(summary) - Token.estimate(requests ?? ""),
    )
    const trigger = intent.trigger ?? "manual"
    if (!current.finalized) {
      await persistHandoff({
        root: Instance.worktree,
        sessionID: current.carrier.info.sessionID,
        summary,
        file: intent.handoffFile,
      })
      await Session.updatePart({
        id: SessionLoopState.partID(transaction, "finalization"),
        messageID: current.carrier.info.id,
        sessionID: current.carrier.info.sessionID,
        type: "text",
        text: "",
        synthetic: true,
        ignored: true,
        metadata: SessionLoopState.compactionFinalized({
          transaction,
          summaryID: current.summary.info.id,
          trigger,
          before,
          reclaimed,
        }),
      } satisfies MessageV2.TextPart)
      SessionTelemetry.recordCompaction({
        sessionID: current.carrier.info.sessionID,
        trigger,
        mechanism: "summary",
        before,
        after: Math.max(0, before - reclaimed),
        reclaimed,
      })
      // The carrier's compaction part carries the sizes for the transcript.
      const carrierPart = current.carrier.parts.find(
        (part): part is MessageV2.CompactionPart => part.type === "compaction",
      )
      if (carrierPart) {
        await Session.updatePart({ ...carrierPart, before, after: Math.max(0, before - reclaimed) }).catch(
          () => undefined,
        )
      }
      if (trigger !== "manual") {
        noteCompaction({ sessionID: current.carrier.info.sessionID, before, reclaimed })
      }
    }
    if (current.continuation)
      await continueAfter(current.carrier.info, {
        live: tailRequests(messages, current.summary.info.tailStartId).length > 0,
      })
    return "continue" as const
  }

  /** A request the person typed (or a legacy message from before turns were
   * recorded): the instruction a turn works from. Runtime carriers, worker
   * wake-ups and compaction carriers have only synthetic text or none. */
  export function typed(message: MessageV2.WithParts): message is MessageV2.WithParts & { info: MessageV2.User } {
    if (message.info.role !== "user") return false
    const internal = message.info.internal
    if (internal && internal.type !== "prompt") return false
    return message.parts.some(
      (part) =>
        (part.type === "text" && !part.synthetic && !part.ignored && !!part.text.trim()) || part.type === "file",
    )
  }

  /** How much of a request the handoff instruction quotes. The summarizer
   * needs to know what was asked, not to re-read an attached dataset: an
   * oversized prompt is why a preflight compaction runs in the first place,
   * and quoting it whole would overflow the summary request too. */
  export const REQUEST_EXCERPT_CHARS = 2_000

  /** The text of a typed request as the person wrote it, bounded to an
   * excerpt that keeps the opening ask and the closing instructions. */
  export function requestText(message: MessageV2.WithParts, max = REQUEST_EXCERPT_CHARS) {
    if (max <= 0) return ""
    const text = message.parts
      .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : []))
      .join("\n")
      .trim()
    if (text.length <= max) return text
    const tail = Math.floor(max / 4)
    // The excerpt quotes a head and a tail, so counting only the head the marker
    // overstates the request by everything the tail keeps, and the trims drop the
    // whitespace on both cuts on top. This count is the summarizer's only evidence
    // of how large the request was, so it has to be the characters really gone.
    const head = text.slice(0, max - tail).trimEnd()
    const foot = tail > 0 ? text.slice(-tail).trimStart() : ""
    const omitted = text.length - head.length - foot.length
    return `${head}\n[… ${omitted.toLocaleString("en-US")} characters omitted …]\n${foot}`
  }

  /** The largest request a compaction pins verbatim. A pinned request rides
   * ahead of every later summary, so it must be an instruction, not an
   * attached dataset: a request rejected for size is what a preflight
   * compaction has to reduce, and pinning it would undo that reduction. */
  export const PIN_TOKENS_MAX = 8_000

  /** The newest typed request: the instruction the current turn works from,
   * which every compaction pins verbatim when it is small enough to pin. In
   * a session with several requests the older ones are history for the
   * handoff to record, not the task, so an oversized newest request pins
   * nothing rather than an older instruction. */
  export function rootUser(messages: MessageV2.WithParts[], max = PIN_TOKENS_MAX) {
    const newest = messages.findLast(typed)
    if (!newest || messageTokens(newest) > max) return
    return newest
  }

  /** The typed requests kept verbatim in the tail, oldest first. The summary
   * never sees them because they lie past the head, yet the newest is the
   * Objective the handoff must be written for, and several can be waiting
   * when prompts were queued during one provider turn. */
  export function tailRequests(messages: MessageV2.WithParts[], tailStartId?: string) {
    if (!tailStartId) return []
    const start = messages.findIndex((message) => message.info.id === tailStartId)
    if (start < 0) return []
    return messages.slice(start).filter(typed)
  }

  /** The share of the usable window that earlier messages may take. */
  export const REQUEST_RECORD_SHARE = 0.1
  /** What is left of a message, at each end, before the oldest are dropped. */
  const REQUEST_EDGE_MIN = 200

  /** What the person wrote in the messages a compaction folds away, word for
   * word. A summary sometimes keeps a rule and loses its correction, and the
   * agent cannot tell. Over the limit the largest messages lose their middle
   * first, so a pasted document never costs a one-line instruction; only then
   * are the oldest dropped. */
  export function requestRecord(
    messages: MessageV2.WithParts[],
    options: { limit: number; recall: boolean; followed: boolean },
  ): string | undefined {
    const texts = messages.flatMap((message) => {
      const files = message.parts.flatMap((part) =>
        part.type === "file" ? [`[attached: ${part.filename ?? part.mime}]`] : [],
      )
      const text = [requestText(message, Infinity), ...files].filter(Boolean).join("\n")
      return text ? [text] : []
    })
    if (!texts.length) return
    const count = (value: number) => value.toLocaleString("en-US")
    const shorten = (text: string, edge: number) => {
      if (text.length <= edge * 2) return text
      // A cut between the halves of a surrogate pair would leave neither readable.
      const head = text.slice(0, edge).replace(/[\uD800-\uDBFF]$/, "")
      const foot = text.slice(-edge).replace(/^[\uDC00-\uDFFF]/, "")
      const search = options.recall ? " Search this conversation with recall for words from it to find the rest." : ""
      const marker = `[… ${count(text.length - head.length - foot.length)} characters left out.${search}]`
      const short = `${head}\n${marker}\n${foot}`
      return short.length < text.length ? short : text
    }
    const entry = (text: string) => `<message>\n${text}\n</message>`
    const intro = (cut: boolean) =>
      [
        "What the person wrote earlier in this conversation, word for word, oldest first. Where the record that follows differs, these messages are right, and a later message overrides an earlier one.",
        ...(options.followed
          ? ["All of them came before the newest request, which is shown on its own and overrides them."]
          : []),
        ...(cut
          ? ["A message marked as shortened said more than is shown: the record that follows may hold what was cut."]
          : []),
      ].join(" ")
    const render = (edge: number, dropped: number) =>
      [
        intro(texts.slice(dropped).some((text) => shorten(text, edge) !== text)),
        ...(dropped
          ? [`[${count(dropped)} older messages left out${options.recall ? "; recall can search them" : ""}.]`]
          : []),
        ...texts.slice(dropped).map((text) => entry(shorten(text, edge))),
      ].join("\n\n")
    const fits = (edge: number, dropped = 0) => Token.estimate(render(edge, dropped)) <= options.limit
    /** The boundary between a value that holds and one that does not. */
    const bisect = (holds: number, fails: number, test: (value: number) => boolean): number => {
      if (Math.abs(fails - holds) <= 1) return holds
      const middle = Math.floor((holds + fails) / 2)
      return test(middle) ? bisect(middle, fails, test) : bisect(holds, middle, test)
    }
    const whole = Math.max(...texts.map((text) => text.length))
    if (fits(whole)) return render(whole, 0)
    if (fits(REQUEST_EDGE_MIN))
      return render(
        bisect(REQUEST_EDGE_MIN, whole, (edge) => fits(edge)),
        0,
      )
    const dropped = bisect(texts.length, 0, (value) => fits(REQUEST_EDGE_MIN, value))
    return dropped < texts.length ? render(REQUEST_EDGE_MIN, dropped) : undefined
  }

  // Newest prior handoff text in the transcript, or undefined if this session has never
  // been compacted before. Walking backwards finds the most recent summary message without
  // scanning the whole (potentially long) history once one is found.
  export function previousSummary(messages: MessageV2.WithParts[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messages[i].info
      if (
        info.role === "assistant" &&
        info.summary &&
        info.finish &&
        info.finish !== "compact" &&
        info.finish !== "length" &&
        !info.error
      ) {
        const text = messages[i].parts
          .filter((p) => p.type === "text")
          .map((p) => (p.type === "text" ? p.text : ""))
          .join("")
          .trim()
        if (text) return text
      }
    }
    return undefined
  }

  /** Approaches already tried and rejected. A summary keeps a conclusion and
   * loses the attempts behind it, and an agent that cannot see them tries them
   * again. Each item says what would make the approach worth another try, so a
   * failure caused by a bug does not close it for good. */
  export const RULED_OUT_SECTION = `## Ruled out
- [each approach that was tried and rejected, and each hypothesis that was disproved: what was tried, the result with its number, why it was rejected, what would make it worth trying again, and words to search with recall for the details]`

  const HANDOFF_STRUCTURE = `## Objective
- [the user's EXPLICIT request — what THEY actually asked for, verbatim if short. NOT tangents, hunches, anomalies you noticed, or follow-up ideas you had while working]

## Deliverables (verbatim)
- [every output the request or its specification names, copied exactly: paths, formats, columns/keys, units, rounding, naming, exclusions, method constraints; mark each done / pending / blocked. Write "(none specified)" if the request names no outputs]

## User's facts & standing rules
- [every fact, name, value, preference and lasting instruction the user stated in any earlier message, in their words, even when unrelated to the Objective: the user will expect it to be remembered. A rule about every reply stays in force until the user withdraws it. Leave out what applied to one finished request only]

## Constraints & Decisions
- [rules/preferences that must hold, decisions made and WHY, key assumptions — the things a fresh agent would otherwise get wrong]

## Findings so far
- [each result with its number, units and uncertainty, the command or file it came from, and whether it is verified; distinguish observed from inferred]

${RULED_OUT_SECTION}

## Work State
### Done (verified)
- [completed & verified work with the concrete result, so it need not be re-checked]
### In progress
- [what is partially done and exactly where it stands]
### Blocked / open
- [blockers, failing checks, unresolved questions]

### Delegated evidence
- [child session/profile — outcome; decisive findings and evidence; exact artifact/file references; material limitation. Preserve this even when the original Task output was reduced. Write "(none)" if no child work informed the result]

## Next Move
1. [the next action REQUIRED to fulfill the Objective — nothing else. Do NOT introduce new goals, investigations, files, or analyses the user did not explicitly ask for. If the Objective is already satisfied, write exactly: "Objective complete — report the result to the user and stop."]
2. [the action after that, only if it too is required by the Objective]

## Key Files & Artifacts
- [path — what it holds and why it matters; read it ONLY if the Next Move needs it]`

  const HANDOFF_RULES = `Preserve exact file paths, commands, identifiers, error strings, and numeric results verbatim. Use terse bullets, not prose. Do not mention that context was compacted or that you are summarizing. Do not ask questions. Do NOT invent work the user did not request — a handoff that adds goals beyond the Objective sends the next agent off-task.`

  // The summary IS a handoff: it becomes the ONLY context the resumed (or a fresh) agent
  // has. When a prior handoff already exists (this session has been compacted before), we
  // UPDATE it rather than regenerate from scratch — regenerating from the full transcript
  // every time lets still-true facts drift or get dropped, and costs a full re-summarization
  // pass. Anchoring on the previous handoff keeps it stable across repeated compactions.
  export function buildHandoffPrompt(opts: { previousSummary?: string; focus?: string; requests?: string[] }): string {
    const focus = opts.focus?.trim()
      ? `\n\nThe next session will focus on: ${opts.focus.trim()}. Tailor the handoff toward that.`
      : ""
    // The head ends before the newest request when that request and the work
    // on it are kept verbatim after the handoff. Without seeing it, the
    // summarizer would write the Objective for the previous request and tell
    // the next agent that it is complete.
    const quoted = (opts.requests ?? []).map((text) => text.trim()).filter(Boolean)
    const request = quoted.length
      ? `\n\nThe transcript continues after this handoff with the user's ${quoted.length === 1 ? "newest request" : `${quoted.length} newest requests`} and the work on ${quoted.length === 1 ? "it" : "them"} so far, all kept verbatim. They are not part of what you summarize, but the Objective IS the newest request (replace any earlier Objective with it; the earlier request's work belongs under Done (verified)):\n\n${quoted.map((text) => `<newest-request>\n${text}\n</newest-request>`).join("\n\n")}\n\nRecord the earlier work under Findings and Work State as context for it. Next Move is the next action toward the newest request; do not write "Objective complete" for the earlier request.`
      : ""
    const head = opts.previousSummary
      ? `You are UPDATING an existing handoff, not writing a new one. New conversation turns have happened since it was written; fold them in.

Update the handoff below. PRESERVE still-true items verbatim; move \`In progress\` items to \`Done (verified)\` once completed; move resolved blockers out of \`Blocked / open\`; drop stale detail, but keep each Ruled out item until the approach is tried again; append genuinely new facts. Never drop an item from User's facts & standing rules unless the user withdrew or corrected it. Keep the Objective bound to the user's EXPLICIT request — do not broaden it. Re-emit the exact same Markdown structure below (keep every section; write "(none)" when empty).

<previous-summary>
${opts.previousSummary}
</previous-summary>`
      : `Write a self-contained handoff so another agent can continue this work WITHOUT re-reading the files or re-deriving state. This handoff is the ONLY context that agent will have — capture everything needed to act and everything the user asked or expects to be remembered, and nothing more.

Output exactly this Markdown structure, keeping every section (write "(none)" when a section is empty).`
    return `${head}${request}\n\n${HANDOFF_STRUCTURE}\n\n${HANDOFF_RULES}${focus}`
  }

  /**
   * Persist a handoff only when the caller carries an explicit `/handoff`
   * marker. An empty `file` is intentional: it selects the managed per-session
   * destination, while `undefined` means ordinary manual or automatic
   * compaction and must leave the user's repository untouched.
   */
  export async function persistHandoff(input: { root: string; sessionID: string; summary: string; file?: string }) {
    if (input.file === undefined) return
    const root = path.resolve(input.root)
    const custom = input.file.trim()
    const fallback = path.resolve(root, ".openscience", "handoffs", `${input.sessionID}.md`)
    // Confine a user-supplied /handoff path to the worktree (no absolute / ".."
    // escape); on escape, fall back to the managed per-session file.
    const resolved = custom ? path.resolve(root, custom) : fallback
    const target = resolved.startsWith(root + path.sep) ? resolved : fallback
    const approved = await SessionFilesystem.authorize({
      sessionID: input.sessionID,
      path: target,
      access: "write",
    })
    const ignore = !custom
      ? await SessionFilesystem.authorize({
          sessionID: input.sessionID,
          path: path.join(path.dirname(fallback), ".gitignore"),
          access: "write",
        })
      : undefined
    for (const item of [approved, ignore]) if (item) await assertNotGitSettings(input.sessionID, item.path)
    // Follows no link: a command still running could put one there after the check.
    const save = async (file: string, content: string) =>
      SafeFileIO.write(file, content, await SafeFileIO.optional(file))
    await fs.mkdir(path.dirname(approved.path), { recursive: true })
    // The managed destination stays out of git status. This write is part of
    // the explicit `/handoff` action; compaction alone never creates it.
    if (ignore) await save(ignore.path, "*\n")
    await save(approved.path, input.summary.trimEnd() + "\n")
  }

  // How many recent turns (user message + its following assistant/tool messages) to
  // keep verbatim during compaction, and the token budget that bounds them. A turn is
  // always kept even when it alone exceeds tailTokens — see selectTail's force-last-user
  // guarantee. Overridable via config.compaction.tailTurns / tailTokens.
  export const TAIL_TURNS = 2
  export const TAIL_TOKENS_MIN = 8_000
  export const TAIL_TOKENS_MAX = 32_000

  // Token estimate for one message, mirroring what toModelMessages actually SHIPS so
  // selectTail sizes the verbatim tail against reality: a compacted tool call counts its
  // 1-line summary + reduced args (Task assignments remain exact), images are the flat estimate,
  // and NON-image file/attachment payloads (a PDF's base64) are counted by size instead of
  // silently 0 — a huge PDF turn must not look tiny to the tail budget. (Superseded/dedupe
  // is cross-message state selectTail doesn't have; the tail is recent, where a part is the
  // kept first copy, not a later duplicate — so ignoring it only rarely over-counts.)
  export function messageTokens(
    msg: MessageV2.WithParts,
    options: { model?: Provider.Model; withheld?: ReadonlySet<string> } = {},
  ): number {
    const document = (file: { mime: string; url: string; filename?: string }) => {
      const note = MessageV2.pdfNote(file, options)
      return note ? Token.estimate(note) : MessageV2.documentTokens(file.mime, file.url, options.model)
    }
    let total = 0
    for (const part of msg.parts) {
      if (part.type === "text") {
        if (!part.ignored) total += Token.estimate(part.text)
        continue
      }
      if (part.type === "reasoning") {
        total += Token.estimate(part.text)
        continue
      }
      if (part.type === "file") {
        // text/plain + directory files are folded into text upstream, not shipped as files.
        if (part.mime === "text/plain" || part.mime === "application/x-directory") continue
        total += part.mime.startsWith("image/")
          ? MessageV2.imageTokens(part.url)
          : part.mime === "application/pdf"
            ? Token.estimate(MessageV2.attachedPdfNote(part.filename))
            : document(part)
        continue
      }
      if (part.type === "tool") {
        const compacted = part.state.status === "completed" && !!part.state.time.compacted
        total += Token.estimate(
          JSON.stringify(MessageV2.compactToolInput(part.tool, part.state.input, compacted) ?? {}),
        )
        if (part.state.status === "completed") {
          total += Token.estimate(compacted ? MessageV2.toolSummary(part.tool, part.state) : part.state.output)
          if (!compacted)
            for (const a of part.state.attachments ?? [])
              total += a.mime.startsWith("image/") ? MessageV2.imageTokens(a.url) : document(a)
        }
        if (part.state.status === "error") total += Token.estimate(part.state.error)
      }
    }
    return total
  }

  /** Return the transcript span that still belongs to the active, unanswered
   * turn. Multiple ordinary user messages can arrive while a provider call is
   * running; none of them are reducible history until a terminal assistant
   * response has observed them. Tool, output-limit, and overflow turns are
   * deliberately non-terminal because their follow-up still depends on the
   * original request. */
  export function protectedContext(messages: MessageV2.WithParts[], currentID: string) {
    const current = messages.findIndex((message) => message.info.id === currentID && message.info.role === "user")
    if (current < 0) return []
    const terminal = (message: MessageV2.WithParts) => {
      if (message.info.role !== "assistant") return false
      if (message.info.error) return true
      const finish = message.info.finish
      if (!finish || finish === "compact" || finish === "length") return false
      const tool = MessageV2.hasLocalToolResult(message.parts)
      return !MessageV2.isContinuingTurn(finish, tool)
    }
    const answered = new Set(
      messages.flatMap((message) =>
        terminal(message) && message.info.role === "assistant" ? [message.info.parentID] : [],
      ),
    )
    const summary = messages.findLast(
      (message) =>
        message.info.role === "assistant" &&
        message.info.summary === true &&
        terminal(message) &&
        message.parts.some((part) => part.type === "text" && part.text.trim()),
    )
    const compacted = (message: MessageV2.WithParts) => {
      if (!summary || message.info.id >= summary.info.id) return false
      if (summary.info.role !== "assistant" || !summary.info.tailStartId) return true
      return message.info.id < summary.info.tailStartId
    }
    // Everything through the newest terminal or compacted user turn is closed
    // history. Starting from the first still-open user after that boundary
    // avoids pinning the tail to an old request that a later retry superseded.
    const boundary = messages.findLastIndex((message, index) => {
      if (index > current || message.info.role !== "user") return false
      return answered.has(message.info.id) || compacted(message)
    })
    // The continuation after a size rejection closes the span it rejected. The
    // rejection itself hangs off the person's request, so a later span, opened
    // by a compaction's own continuation, has no other record of being closed.
    const recovery = messages.findLastIndex(
      (message, index) =>
        index <= current && message.info.role === "user" && SessionLoopState.messageKind(message.info) === "context",
    )
    const start = messages.findIndex(
      (message, index) => index > boundary && index >= recovery && index <= current && message.info.role === "user",
    )
    if (start < 0) return []
    return messages.slice(start)
  }

  // Split the history into a verbatim recent tail + a head to summarize. Returns the id of
  // the user message the tail begins at. Keeps whole turns (a user message + its following
  // assistant/tool messages) newest-first up to tailTurns, trimmed to the tailTokens budget
  // but never below one turn — so the current request is always kept verbatim. Returns {}
  // when the tail would cover everything or there is nothing older to summarize.
  export function selectTail(
    messages: MessageV2.WithParts[],
    opts: { tailTurns: number; tailTokens: number; model?: Provider.Model; withheld?: ReadonlySet<string> },
  ): { tailStartId?: string } {
    // A turn begins where the person typed. Harness continuations, worker
    // wake-ups and the compaction carrier extend the turn before them: two
    // study reminders are not two turns of verbatim history. The recovery
    // continuation after a request rejected for size is the exception: it
    // starts the tail, so the oversized request itself is reducible history,
    // which is the reason that compaction runs at all.
    const recovery = (m: MessageV2.WithParts) =>
      m.info.role === "user" && m.info.internal?.type === "continuation" && m.info.internal.kind === "context"
    const turnStarts = messages.flatMap((m, i) => (typed(m) || recovery(m) ? [i] : []))
    if (turnStarts.length < 2) return {}
    const turnSize = (start: number, end: number) => {
      let sum = 0
      for (let i = start; i < end; i++) sum += messageTokens(messages[i], opts)
      return sum
    }
    let tokens = 0
    let cut = messages.length // start index of the oldest kept turn
    let content = 0 // turns with real content kept so far (a bare compaction carrier scores 0)
    for (let t = turnStarts.length - 1; t >= 0; t--) {
      const start = turnStarts[t]
      const end = t + 1 < turnStarts.length ? turnStarts[t + 1] : messages.length
      const size = turnSize(start, end)
      // Keep at least one CONTENT turn — an empty compaction carrier must not consume the
      // exemption, or a large last real turn would be summarized away. Then keep more only
      // within budget and up to tailTurns.
      if (content >= 1 && (content >= opts.tailTurns || tokens + size > opts.tailTokens)) break
      tokens += size
      cut = start
      if (size > 0) content++
    }
    // `tailTurns` and `tailTokens` bound answered history, never still-unanswered
    // input. If several messages were queued during one provider turn, keep that
    // whole active span verbatim so compaction cannot silently turn one of the
    // user's requests into lossy summary prose before the model has seen it.
    const current = messages.findLast((m) => m.info.role === "user")!.info.id
    const protectedID = protectedContext(messages, current)[0]?.info.id
    const protectedStart = protectedID ? messages.findIndex((message) => message.info.id === protectedID) : -1
    if (protectedStart >= 0) cut = Math.min(cut, protectedStart)
    if (cut <= 0 || cut >= messages.length) return {} // tail covers everything / nothing kept
    return { tailStartId: messages[cut].info.id }
  }

  /** The exact system blocks, tools and agent of a session's newest provider
   * request. A summary request built from the same parts shares the cached
   * prefix of the conversation it summarizes, so a 240K-token compaction reads
   * at the cache rate instead of paying the full rate for its own prompt. */
  type Assembly = {
    system: string[]
    /** This session's facts, sent at the start of the first user message. */
    sessionContext?: string
    tools: Record<string, AITool>
    agent: Agent.Info
    model: { providerID: string; id: string }
  }

  const assemblies = Instance.state(() => new Map<string, Assembly>())

  /** The summary offers the tools but cannot call them, so only what the provider
   * is sent stays. `execute` and the schema's validator hold every message and file
   * of the conversation. */
  export function remember(sessionID: string, assembly: Assembly) {
    const tools = Object.fromEntries(
      Object.entries(assembly.tools).map(([id, tool]) => [
        id,
        { ...tool, execute: undefined, inputSchema: jsonSchema(asSchema(tool.inputSchema).jsonSchema) } as AITool,
      ]),
    )
    assemblies().set(sessionID, { ...assembly, tools })
  }

  export function forget(sessionID: string) {
    assemblies().delete(sessionID)
  }

  /** How the summary request introduces itself when it rides the conversation
   * under the agent's own header rather than the compaction agent's. */
  export const HANDOFF_PREAMBLE = [
    "Pause the task. This message is a context handoff request from the harness, not part of the work.",
    "Produce the structured handoff below so another agent can continue without re-reading the transcript. Do not call tools, do not continue the conversation, and do not answer questions from it.",
    "Follow the exact output structure requested. Keep every section, preserve exact file paths, identifiers, commands and numeric results, copy deliverables verbatim, and prefer terse bullets over paragraphs. Respond in the language of the conversation.",
  ].join(" ")

  export const PRUNE_MINIMUM = 20_000
  export const PRUNE_PROTECT = 40_000
  /** Mid-turn, a routine prune waits until the old tool output it would clear
   * is this share of the context. Clearing T tokens from a context of C
   * rewrites the remaining C - T once at the cache-write price and then saves
   * T at the cache-read price on every later step; with writes about twelve
   * times reads, a third of the context pays for itself within some
   * twenty-five steps, and a lead that runs for hours takes hundreds. */
  export const PRUNE_SHARE = 1 / 3

  // Skill loads, Results and the deliverables checklist are never pruned:
  // each is small and the model steers by them.
  const PRUNE_PROTECTED_TOOLS = ["skill", "artifact", "todowrite"]

  // Walks the transcript backwards, keeps the newest 40k tokens of tool
  // output, and clears the tool outputs older than that. Old results are the
  // context's dead weight; the model steers by what it did recently.
  //
  // A provider's cached prefix ends at the first cleared part, and everything
  // after it is re-read at full price. With no `target` the prune is total.
  // With a `target` (the tokens the budget needs back), the prune clears only
  // that much, newest-eligible first, so the invalidated prefix is as short as
  // the shortfall allows. `floor` raises the least worth clearing above
  // PRUNE_MINIMUM: nothing is touched unless at least that much would go.
  export async function prune(input: { sessionID: string; target?: number; floor?: number }) {
    const config = await Config.get()
    if (config.compaction?.prune === false) return 0
    log.info("pruning", { target: input.target })
    const msgs = await Session.messages({ sessionID: input.sessionID })
    let total = 0
    let pruned = 0
    const toPrune = []
    const wanted = input.target === undefined ? undefined : Math.max(input.target, PRUNE_MINIMUM)

    loop: for (let msgIndex = msgs.length - 1; msgIndex >= 0; msgIndex--) {
      const msg = msgs[msgIndex]
      if (msg.info.role === "assistant" && msg.info.summary) break loop
      for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
        const part = msg.parts[partIndex]
        if (part.type === "tool")
          if (part.state.status === "completed") {
            if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue

            if (part.state.time.compacted) break loop
            const images = (part.state.attachments ?? [])
              .filter((attachment) => attachment.mime.startsWith("image/"))
              .reduce((sum, attachment) => sum + MessageV2.imageTokens(attachment.url), 0)
            const estimate = Token.estimate(part.state.output) + images
            total += estimate
            if (total > PRUNE_PROTECT) {
              if (wanted !== undefined && pruned >= wanted) break loop
              pruned += estimate
              toPrune.push(part)
            }
          }
      }
    }
    log.info("found", { pruned, total })
    if (pruned > Math.max(PRUNE_MINIMUM, input.floor ?? 0)) {
      for (const part of toPrune) {
        if (part.state.status === "completed") {
          part.state.time.compacted = Date.now()
          await Session.updatePart(part)
        }
      }
      log.info("pruned", { count: toPrune.length, targeted: wanted !== undefined })
      return pruned
    }
    return 0
  }

  export async function process(input: {
    parentID: string
    messages: MessageV2.WithParts[]
    sessionID: string
    abort: AbortSignal
    auto: boolean
    focus?: string
    handoffFile?: string
    trigger?: "proactive" | "overflow" | "manual"
    step: number
  }) {
    const userMessage = input.messages.findLast((m) => m.info.id === input.parentID)!.info as MessageV2.User
    const agent = await Agent.get("compaction")
    const model = agent.model
      ? await Provider.getModel(agent.model.providerID, agent.model.modelID)
      : await Provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
    // Split the transcript into a verbatim recent tail + a head to summarize (P3.2). The
    // tail is kept in the CONVERSATION and re-rendered to the conversation's model on the
    // next turn — so size it against THAT model's window, not the compaction agent's (which
    // may be a different, distinctly-configured model). They coincide unless a custom
    // compaction agent.model is set.
    const cfg = await Config.get()
    const convModel = agent.model
      ? await Provider.getModel(userMessage.model.providerID, userMessage.model.modelID)
      : model
    const { usable } = usableContext(convModel, cfg, userMessage.context)
    const tailTurns = cfg.compaction?.tailTurns ?? TAIL_TURNS
    const tailTokens =
      cfg.compaction?.tailTokens ?? Math.min(TAIL_TOKENS_MAX, Math.max(TAIL_TOKENS_MIN, Math.floor(usable * 0.2)))
    const withheld = withheldDocuments(input.messages, convModel, usable)
    const { tailStartId } = selectTail(input.messages, { tailTurns, tailTokens, model: convModel, withheld })
    const tailIdx = tailStartId ? input.messages.findIndex((m) => m.info.id === tailStartId) : -1
    const head = tailIdx > 0 ? input.messages.slice(0, tailIdx) : input.messages
    // The newest request lies in the tail when the head ends before it; the
    // summarizer is told about it, or it would hand off the previous request.
    const live = tailIdx > 0 ? tailRequests(input.messages, tailStartId) : []
    if (userMessage.internal?.type === "compaction") {
      userMessage.internal.before = MessageV2.composition(input.messages, { model: convModel, withheld }).total
      userMessage.internal.headTokens = MessageV2.composition(head, { model: convModel, withheld }).total
      await Session.updateMessage(userMessage)
    }
    const carrier = input.messages
      .find((message) => message.info.id === input.parentID)
      ?.parts.find((part): part is MessageV2.CompactionPart => part.type === "compaction")
    if (carrier) {
      const spoken = await Agent.get(userMessage.agent)
      const recall = ToolVisibility.enabled("recall", {
        permission: PermissionNext.merge(
          spoken?.permission ?? [],
          (await Session.get(input.sessionID)).permission ?? [],
        ),
        tools: userMessage.tools,
      })
      const requests = requestRecord(
        (await Session.messages({ sessionID: input.sessionID })).filter(
          (message) =>
            typed(message) &&
            message.info.id < input.parentID &&
            message.info.id !== carrier.rootID &&
            !live.some((kept) => kept.info.id === message.info.id),
        ),
        {
          limit: Math.floor(usable * REQUEST_RECORD_SHARE),
          recall,
          followed: !!carrier.rootID || live.length > 0,
        },
      )
      // Stored, not derived on every read: the prefix a provider caches must
      // not move when an older message is edited or the window changes.
      await Session.updatePart({ ...carrier, requests, recall })
    }
    // When the conversation's newest request is known and the summary runs on
    // the same model, the summary rides that request's exact prefix: same
    // header, system blocks, tools (offered, not callable) and rendering, so
    // the provider serves the head from its cache. A configured compaction
    // model, or a process that has not sent a request yet, takes the
    // standalone path.
    const remembered = assemblies().get(input.sessionID)
    const sharedAssembly =
      remembered && remembered.model.providerID === model.providerID && remembered.model.id === model.id
        ? remembered
        : undefined
    const config = await Config.get()
    // Allow plugins to inject context or replace compaction prompt
    const compacting = await Plugin.trigger(
      "experimental.session.compacting",
      { sessionID: input.sessionID },
      { context: [], prompt: undefined },
    )
    const route = await resolveAccessRoute(model.providerID, model.id)
    /** One summarization attempt. The full attempt rides the conversation's
     * cached prefix when it can; the reduced attempt is standalone, strips
     * media and caps every tool result, so a transcript whose head alone
     * overflowed the window still yields a handoff instead of a dead turn. */
    const summarize = async (reduced: boolean) => {
      const shared = reduced ? undefined : sharedAssembly
      const msg = (await Session.updateMessage({
        id: await MessageV2.nextMessageID(input.sessionID),
        role: "assistant",
        parentID: input.parentID,
        sessionID: input.sessionID,
        // The record names the agent whose header produced the handoff: on the
        // shared path that is the conversation's own agent, not `compaction`.
        mode: shared ? shared.agent.mode : "compaction",
        agent: shared ? shared.agent.name : agent.name,
        summary: true,
        ...(tailStartId ? { tailStartId } : {}),
        path: {
          cwd: Instance.directory,
          root: Instance.worktree,
        },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: model.id,
        providerID: model.providerID,
        internal: { step: input.step },
        time: {
          created: Date.now(),
        },
      })) as MessageV2.Assistant
      const processor = SessionProcessor.create({
        assistantMessage: msg,
        sessionID: input.sessionID,
        model,
        abort: input.abort,
        busyStatus: "compacting",
      })
      // The summary IS a handoff: it becomes the ONLY context the resumed (or a fresh)
      // agent has. It must be self-contained enough to CONTINUE from without re-reading
      // files or re-deriving state — otherwise the agent burns its whole fresh window
      // catching up and immediately overflows again. A concrete "Next Move" and inline
      // verified results are what let it act instead of re-exploring. When this session has
      // been compacted before, anchor on that prior handoff (update it) instead of
      // regenerating from scratch every time (P3.1).
      const promptText =
        compacting.prompt ??
        [
          buildHandoffPrompt({
            previousSummary: previousSummary(input.messages),
            focus: input.focus,
            requests: live.map((message) => requestText(message)),
          }),
          ...compacting.context,
        ].join("\n\n")
      const result = await processor.process({
        // The standalone call is isolated: preserve the source system controls on
        // the durable carrier for the resumed main turn, but do not replay them
        // into the compaction agent where child/custom guidance can conflict with
        // the handoff contract. The shared call keeps them, as its prefix must.
        user: shared ? userMessage : { ...userMessage, system: undefined },
        agent: shared ? shared.agent : agent,
        abort: input.abort,
        sessionID: input.sessionID,
        tools: shared ? shared.tools : {},
        ...(shared ? { toolChoice: "none" as const } : {}),
        system: shared ? shared.system : [],
        messages: [
          // Summarize only the head (P3.2): the tail is kept verbatim in the
          // transcript and re-spliced after the summary via tailStartId /
          // filterCompacted. The head is rendered against the whole
          // conversation, so its reasoning boundary and image budget are the
          // ones the cached prefix was written with; rendered alone, the
          // boundary would move to the head's newest request and every later
          // message would replay its reasoning, missing the cache and paying
          // for thinking the summarizer never needed. The standalone call
          // strips media the summarizer never needs.
          ...SystemPrompt.withSessionContext(
            await MessageV2.toModelMessages(
              head,
              model,
              shared
                ? {
                    keepRecentImages: recentImages(config),
                    imageBytes: imageBytes(route),
                    conversation: input.messages,
                    withheld,
                  }
                : {
                    stripMedia: true,
                    conversation: input.messages,
                    withheld,
                    ...(reduced ? { toolOutputMaxChars: REDUCED_TOOL_OUTPUT_CHARS } : {}),
                  },
            ),
            // The shared summary keeps the turn's exact prefix, session facts included.
            shared?.sessionContext,
          ),
          {
            role: "user",
            content: [
              {
                type: "text",
                text: shared ? [HANDOFF_PREAMBLE, promptText].join("\n\n") : promptText,
              },
            ],
          },
        ],
        model,
      })

      return { result, message: processor.message }
    }

    // A head whose own estimate already exceeds the window cannot ride the
    // cached prefix; that request would only come back as an overflow, so it
    // starts at reduced fidelity.
    const headTokens = MessageV2.composition(head, { model, withheld }).total
    const full = headTokens > usable ? undefined : await summarize(false)
    // The summarization request itself exceeded the context window: no summary
    // was produced. Try once more with every tool result capped and media
    // stripped; only if that also overflows is the turn too large to compact.
    const attempt =
      !full || full.result === "overflow"
        ? await (
            full
              ? Session.removeMessage({ sessionID: input.sessionID, messageID: full.message.id }).catch(() => undefined)
              : Promise.resolve()
          ).then(() => summarize(true))
        : full
    if (attempt.result === "overflow") {
      // Nothing usable was produced; the text-less record would only confuse a
      // reader of the transcript.
      await Session.removeMessage({ sessionID: input.sessionID, messageID: attempt.message.id }).catch(() => undefined)
      return "overflow"
    }
    // A pause for restart (or any other stop) leaves the summary unfinished:
    // nothing was compacted, and saying so would fire listeners for a fold
    // that did not happen.
    if (attempt.result === "stop") return "stop"

    if (attempt.result === "continue") {
      const pending = SessionLoopState.pendingCompaction(await Session.messages({ sessionID: input.sessionID }))
      if (pending && (await recover(pending)) === "stop") return "stop"
    }
    if (attempt.message.error) return "stop"
    Bus.publish(Event.Compacted, { sessionID: input.sessionID })
    return "continue"
  }

  export const create = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      agent: z.string(),
      model: z.object({
        providerID: z.string(),
        modelID: z.string(),
      }),
      effort: MessageV2.ResearchEffort.optional(),
      delegation: z.boolean().optional(),
      delegationSettings: MessageV2.DelegationSettings.optional(),
      auto: z.boolean(),
      focus: z.string().optional(),
      handoffFile: z.string().optional(),
      trigger: z.enum(["proactive", "overflow", "manual"]).optional(),
      recovery: z
        .object({
          type: z.literal("preflight"),
          continuationID: Identifier.schema("message"),
        })
        .optional(),
      epoch: z.string().optional(),
    }),
    async (input) => {
      const messages = await Session.messages({ sessionID: input.sessionID })
      const previous = messages.findLast(
        (message): message is MessageV2.WithParts & { info: MessageV2.User } => message.info.role === "user",
      )
      const id = await MessageV2.nextMessageID(input.sessionID)
      const epoch = input.epoch ?? (input.auto ? (SessionLoopState.currentEpoch(messages) ?? id) : id)
      const msg = await Session.updateMessage({
        id,
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        effort: input.effort ?? "normal",
        ...(previous ? SessionLoopState.controls(previous.info) : {}),
        delegation: input.delegation ?? previous?.info.delegation,
        delegationSettings: input.delegationSettings ?? previous?.info.delegationSettings,
        internal: {
          type: "compaction",
          auto: input.auto,
          epoch,
          transaction: id,
          focus: input.focus,
          handoffFile: input.handoffFile,
          trigger: input.trigger,
          recovery: input.recovery,
        },
        time: {
          created: Date.now(),
        },
      })
      await Session.updatePart({
        id: SessionLoopState.partID(id, "carrier"),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        focus: input.focus,
        handoffFile: input.handoffFile,
        trigger: input.trigger,
        rootID: rootUser(messages)?.info.id,
      })
    },
  )
}
