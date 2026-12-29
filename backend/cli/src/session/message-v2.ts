import { SubagentResult } from "./subagent-result"
import { BusEvent } from "@/bus/bus-event"
import z from "zod"
import { NamedError } from "@synsci/util/error"
import { APICallError, convertToModelMessages, LoadAPIKeyError, type ModelMessage, type UIMessage } from "ai"
import { Identifier } from "../id/id"
import { LSP } from "../lsp"
import { Snapshot } from "@/snapshot"
import { fn } from "@synsci/util/fn"
import { Storage } from "@/storage/storage"
import { ProviderTransform } from "@/provider/transform"
import { STATUS_CODES } from "http"
import { iife } from "@synsci/util/iife"
import { type SystemError } from "bun"
import type { Provider } from "@/provider/provider"
import { correctImageMimeFromBase64 } from "@/util/image"
import { Lock } from "@/util/lock"
import { Token } from "@/util/token"
import { Inference } from "@/provider/inference"
import { CredentialRevocation } from "@/credentials/revocation"
import { UsageEvidence } from "./usage-evidence"
import { SessionRestart } from "./restart"
import { PayloadIntegrity } from "@/tool/payload-integrity"
import { Log } from "@/util/log"

export namespace MessageV2 {
  const log = Log.create({ service: "session.message" })
  export const ResearchEffort = z.enum(["normal", "ultra"]).meta({
    ref: "ResearchEffort",
  })
  export type ResearchEffort = z.infer<typeof ResearchEffort>

  export const DelegationLevel = z.enum(["off", "light", "standard", "high"])
  export type DelegationLevel = z.infer<typeof DelegationLevel>
  export const DelegationAutonomy = z.enum(["interactive", "balanced", "autonomous"])
  export const DelegationSettings = z.object({
    level: DelegationLevel.default("standard"),
    workerModel: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    workerModelOverride: z.boolean().optional().describe("Explicit user model override for this run"),
    autonomy: DelegationAutonomy.default("balanced"),
  })
  export type DelegationSettings = z.infer<typeof DelegationSettings>

  /** Historical messages predate Research effort and therefore resolve to Normal. */
  export function resolveResearchEffort(value: unknown): ResearchEffort {
    return ResearchEffort.safeParse(value).data ?? "normal"
  }

  export function resolveDelegationSettings(
    value: unknown,
    fallback?: { effort?: unknown; enabled?: boolean },
  ): DelegationSettings {
    const parsed = DelegationSettings.safeParse(value)
    if (parsed.success) return parsed.data
    const level =
      fallback?.enabled === false ? "off" : resolveResearchEffort(fallback?.effort) === "ultra" ? "high" : "standard"
    return DelegationSettings.parse({ level })
  }

  export const OutputLengthError = NamedError.create("MessageOutputLengthError", z.object({}))
  export const ContextWindowError = NamedError.create("MessageContextWindowError", z.object({ message: z.string() }))
  export const AbortedError = NamedError.create("MessageAbortedError", z.object({ message: z.string() }))
  export const AuthError = NamedError.create(
    "ProviderAuthError",
    z.object({
      providerID: z.string(),
      message: z.string(),
    }),
  )
  export const APIError = NamedError.create(
    "APIError",
    z.object({
      message: z.string(),
      statusCode: z.number().optional(),
      isRetryable: z.boolean(),
      responseHeaders: z.record(z.string(), z.string()).optional(),
      responseBody: z.string().optional(),
      metadata: z.record(z.string(), z.string()).optional(),
    }),
  )
  export type APIError = z.infer<typeof APIError.Schema>

  const PartBase = z.object({
    id: z.string(),
    sessionID: z.string(),
    messageID: z.string(),
  })

  export const SnapshotPart = PartBase.extend({
    type: z.literal("snapshot"),
    snapshot: z.string(),
  }).meta({
    ref: "SnapshotPart",
  })
  export type SnapshotPart = z.infer<typeof SnapshotPart>

  export const PatchPart = PartBase.extend({
    type: z.literal("patch"),
    hash: z.string(),
    files: z.string().array(),
  }).meta({
    ref: "PatchPart",
  })
  export type PatchPart = z.infer<typeof PatchPart>

  export const TextPart = PartBase.extend({
    type: z.literal("text"),
    text: z.string(),
    synthetic: z.boolean().optional(),
    ignored: z.boolean().optional(),
    time: z
      .object({
        start: z.number(),
        end: z.number().optional(),
      })
      .optional(),
    metadata: z.record(z.string(), z.any()).optional(),
  }).meta({
    ref: "TextPart",
  })
  export type TextPart = z.infer<typeof TextPart>

  export const ReasoningPart = PartBase.extend({
    type: z.literal("reasoning"),
    text: z.string(),
    metadata: z.record(z.string(), z.any()).optional(),
    time: z.object({
      start: z.number(),
      end: z.number().optional(),
    }),
  }).meta({
    ref: "ReasoningPart",
  })
  export type ReasoningPart = z.infer<typeof ReasoningPart>

  const FilePartSourceBase = z.object({
    text: z
      .object({
        value: z.string(),
        start: z.number().int(),
        end: z.number().int(),
      })
      .meta({
        ref: "FilePartSourceText",
      }),
  })

  export const FileSource = FilePartSourceBase.extend({
    type: z.literal("file"),
    path: z.string(),
  }).meta({
    ref: "FileSource",
  })

  export const SymbolSource = FilePartSourceBase.extend({
    type: z.literal("symbol"),
    path: z.string(),
    range: LSP.Range,
    name: z.string(),
    kind: z.number().int(),
  }).meta({
    ref: "SymbolSource",
  })

  export const ResourceSource = FilePartSourceBase.extend({
    type: z.literal("resource"),
    clientName: z.string(),
    uri: z.string(),
  }).meta({
    ref: "ResourceSource",
  })

  export const FilePartSource = z.discriminatedUnion("type", [FileSource, SymbolSource, ResourceSource]).meta({
    ref: "FilePartSource",
  })

  export const FilePart = PartBase.extend({
    type: z.literal("file"),
    mime: z.string(),
    filename: z.string().optional(),
    url: z.string(),
    source: FilePartSource.optional(),
  }).meta({
    ref: "FilePart",
  })
  export type FilePart = z.infer<typeof FilePart>

  export const AgentPart = PartBase.extend({
    type: z.literal("agent"),
    name: z.string(),
    source: z
      .object({
        value: z.string(),
        start: z.number().int(),
        end: z.number().int(),
      })
      .optional(),
  }).meta({
    ref: "AgentPart",
  })
  export type AgentPart = z.infer<typeof AgentPart>

  export const ConversationPart = PartBase.extend({
    type: z.literal("conversation"),
    sourceSessionID: Identifier.schema("session"),
    throughMessageID: Identifier.schema("message"),
    snapshotID: z.string().min(1),
    label: z.string().min(1).max(160),
    /** Immutable, bounded transcript materialized when the reference is attached. */
    text: z.string(),
  }).meta({
    ref: "ConversationPart",
  })
  export type ConversationPart = z.infer<typeof ConversationPart>

  export const CompactionPart = PartBase.extend({
    type: z.literal("compaction"),
    auto: z.boolean(),
    focus: z.string().optional(),
    handoffFile: z.string().optional(),
    // What asked for this compaction — carried through to summary telemetry so we can
    // tell proactive (0.75 threshold) from reactive (overflow backstop) from manual.
    trigger: z.enum(["proactive", "overflow", "manual"]).optional(),
    /** The session's root user message, pinned verbatim ahead of the summary
     * in every compacted view so the original instruction survives. */
    rootID: z.string().optional(),
    /** What the person wrote before that, word for word within a limit,
     * rebuilt from the stored messages at every compaction. */
    requests: z.string().optional(),
    /** The agent may search this conversation: the summary is followed by a
     * reminder to do so. */
    recall: z.boolean().optional(),
    /** Tokens in the context before the fold and in the handoff that replaced
     * the folded head, written when the summary is accepted; the trace shows
     * the reader what the compaction did. */
    before: z.number().int().nonnegative().optional(),
    after: z.number().int().nonnegative().optional(),
  }).meta({
    ref: "CompactionPart",
  })
  export type CompactionPart = z.infer<typeof CompactionPart>

  export const SubtaskAttachment = FilePart.omit({ id: true, messageID: true, sessionID: true }).meta({
    ref: "SubtaskAttachment",
  })
  export type SubtaskAttachment = z.infer<typeof SubtaskAttachment>

  export const SubtaskPart = PartBase.extend({
    type: z.literal("subtask"),
    background: z.literal(true).optional(),
    prompt: z.string(),
    description: z.string(),
    agent: z.string(),
    model: z
      .object({
        providerID: z.string(),
        modelID: z.string(),
      })
      .optional(),
    command: z.string().optional(),
    attachments: SubtaskAttachment.array().optional(),
  }).meta({
    ref: "SubtaskPart",
  })
  export type SubtaskPart = z.infer<typeof SubtaskPart>

  export const RetryPart = PartBase.extend({
    type: z.literal("retry"),
    attempt: z.number(),
    error: APIError.Schema,
    time: z.object({
      created: z.number(),
    }),
  }).meta({
    ref: "RetryPart",
  })
  export type RetryPart = z.infer<typeof RetryPart>

  export const StepStartPart = PartBase.extend({
    type: z.literal("step-start"),
    snapshot: z.string().optional(),
  }).meta({
    ref: "StepStartPart",
  })
  export type StepStartPart = z.infer<typeof StepStartPart>

  export const StepFinishPart = PartBase.extend({
    type: z.literal("step-finish"),
    usage: z
      .object({
        route: z.enum(["managed", "byok", "chatgpt", "subscription", "local", "custom"]),
        provider: z.string(),
        model: z.string(),
        time: z.number(),
        /** Client-minted id of the HTTP attempt that produced this step. */
        call: z.string().optional(),
        /** Atlas hold that reserved this step's Ace charge (managed route only). */
        hold: z.string().optional(),
        /** Provider-owned response or request identity, when the route exposes one. */
        providerRequest: z.string().optional(),
        /** Exact provider counts, with null for unreported dimensions. */
        reported: UsageEvidence.Reported.optional(),
        reportedCostUSD: z.number().finite().nonnegative().nullable().optional(),
        cost: UsageEvidence.Cost.optional(),
      })
      .optional(),
    /** Delivered speed when the provider reports it; otherwise the selected speed. */
    tier: z.string().optional(),
    reason: z.string(),
    snapshot: z.string().optional(),
    cost: z.number(),
    tokens: z.object({
      input: z.number(),
      output: z.number(),
      reasoning: z.number(),
      cache: z.object({
        read: z.number(),
        write: z.number(),
      }),
    }),
  }).meta({
    ref: "StepFinishPart",
  })
  export type StepFinishPart = z.infer<typeof StepFinishPart>

  export const ToolStatePending = z
    .object({
      status: z.literal("pending"),
      input: z.record(z.string(), z.any()),
      raw: z.string(),
    })
    .meta({
      ref: "ToolStatePending",
    })

  export type ToolStatePending = z.infer<typeof ToolStatePending>

  export const ToolStateRunning = z
    .object({
      status: z.literal("running"),
      input: z.record(z.string(), z.any()),
      raw: z.string().optional(),
      title: z.string().optional(),
      metadata: z.record(z.string(), z.any()).optional(),
      time: z.object({
        start: z.number(),
      }),
    })
    .meta({
      ref: "ToolStateRunning",
    })
  export type ToolStateRunning = z.infer<typeof ToolStateRunning>

  export const ToolStateCompleted = z
    .object({
      status: z.literal("completed"),
      input: z.record(z.string(), z.any()),
      raw: z.string().optional(),
      output: z.string(),
      title: z.string(),
      metadata: z.record(z.string(), z.any()),
      time: z.object({
        start: z.number(),
        end: z.number(),
        compacted: z.number().optional(),
      }),
      attachments: FilePart.array().optional(),
    })
    .meta({
      ref: "ToolStateCompleted",
    })
  export type ToolStateCompleted = z.infer<typeof ToolStateCompleted>

  export const ToolStateError = z
    .object({
      status: z.literal("error"),
      input: z.record(z.string(), z.any()),
      raw: z.string().optional(),
      error: z.string(),
      metadata: z.record(z.string(), z.any()).optional(),
      time: z.object({
        start: z.number(),
        end: z.number(),
      }),
    })
    .meta({
      ref: "ToolStateError",
    })
  export type ToolStateError = z.infer<typeof ToolStateError>

  export const ToolState = z
    .discriminatedUnion("status", [ToolStatePending, ToolStateRunning, ToolStateCompleted, ToolStateError])
    .meta({
      ref: "ToolState",
    })

  export const ToolPart = PartBase.extend({
    type: z.literal("tool"),
    callID: z.string(),
    tool: z.string(),
    state: ToolState,
    metadata: z.record(z.string(), z.any()).optional(),
  }).meta({
    ref: "ToolPart",
  })
  export type ToolPart = z.infer<typeof ToolPart>

  const Base = z.object({
    id: z.string(),
    sessionID: z.string(),
  })

  export const User = Base.extend({
    role: z.literal("user"),
    time: z.object({
      created: z.number(),
    }),
    summary: z
      .object({
        title: z.string().optional(),
        body: z.string().optional(),
        diffs: Snapshot.FileDiff.array(),
      })
      .optional(),
    agent: z.string(),
    model: z.object({
      providerID: z.string(),
      modelID: z.string(),
    }),
    system: z.string().optional(),
    tools: z.record(z.string(), z.boolean()).optional(),
    /** Durable runtime intent and turn identity. This field is never accepted
     * by the public prompt API; runtime-created carriers use it to recover
     * idempotently after a process exit. */
    internal: z
      .discriminatedUnion("type", [
        z.object({
          type: z.literal("prompt"),
          epoch: z.string(),
        }),
        z.object({
          type: z.literal("continuation"),
          // Legacy reviewer continuations still parse so 2.x session archives
          // remain readable; SessionLoopState normalizes both to ordinary task
          // continuations and no reviewer workflow is launched.
          kind: z.enum([
            "output",
            "contract",
            "review",
            "review-summary",
            "compaction",
            "task",
            "context",
            "harness",
            "notebook",
          ]),
          text: z.string(),
          epoch: z.string(),
          transaction: z.string(),
          /** Bounded original request text retained only for tool/capability
           * routing after the oversized turn itself is compacted away. */
          routing: z.string().max(8_000).optional(),
          /** Semantic research progress captured by the durable controller. */
          progress: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          /** True for the single focused repair after unchanged progress. */
          repair: z.boolean().optional(),
        }),
        z.object({
          type: z.literal("compaction"),
          auto: z.boolean(),
          epoch: z.string(),
          transaction: z.string(),
          focus: z.string().optional(),
          handoffFile: z.string().optional(),
          trigger: z.enum(["proactive", "overflow", "manual"]).optional(),
          /** Identifies the preflight continuation whose older error this
           * carrier is allowed to pass while it performs one bounded retry. */
          recovery: z
            .object({
              type: z.literal("preflight"),
              continuationID: Identifier.schema("message"),
            })
            .optional(),
          before: z.number().nonnegative().optional(),
          headTokens: z.number().nonnegative().optional(),
          continuationID: Identifier.schema("message").optional(),
        }),
      ])
      .optional(),
    effort: ResearchEffort.default("normal"),
    /** @deprecated Research effort now controls bounded delegation. */
    delegation: z.boolean().optional(),
    delegationSettings: DelegationSettings.optional(),
    variant: z.string().optional(),
    tier: z.string().optional(),
    context: z.number().int().positive().optional(),
    inference: Inference.Info.optional(),
    /** Wall-clock deadline for the work this turn starts (epoch ms). The
     * budget unit renders time budget and elapsed time from it. */
    deadline: z.number().int().positive().optional(),
  }).meta({
    ref: "UserMessage",
  })
  export type User = z.infer<typeof User>

  export const Part = z
    .discriminatedUnion("type", [
      TextPart,
      SubtaskPart,
      ReasoningPart,
      FilePart,
      ToolPart,
      StepStartPart,
      StepFinishPart,
      SnapshotPart,
      PatchPart,
      AgentPart,
      ConversationPart,
      RetryPart,
      CompactionPart,
    ])
    .meta({
      ref: "Part",
    })
  export type Part = z.infer<typeof Part>

  export const ContextComposition = z
    .object({
      source: z.literal("estimate"),
      total: z.number().nonnegative(),
      tokens: z.object({
        system: z.number().nonnegative(),
        definitions: z.number().nonnegative().optional(),
        text: z.number().nonnegative(),
        reasoning: z.number().nonnegative(),
        tool: z.number().nonnegative(),
        skills: z.number().nonnegative(),
        image: z.number().nonnegative(),
        document: z.number().nonnegative().optional(),
      }),
    })
    .meta({ ref: "ContextComposition" })
  export type ContextComposition = z.infer<typeof ContextComposition>

  export const Assistant = Base.extend({
    role: z.literal("assistant"),
    time: z.object({
      created: z.number(),
      completed: z.number().optional(),
    }),
    error: z
      .discriminatedUnion("name", [
        AuthError.Schema,
        ContextWindowError.Schema,
        NamedError.Unknown.Schema,
        OutputLengthError.Schema,
        AbortedError.Schema,
        APIError.Schema,
      ])
      .optional(),
    parentID: z.string(),
    modelID: z.string(),
    providerID: z.string(),
    /** Loop iteration claimed atomically with assistant creation. */
    internal: z.object({ step: z.number().int().positive() }).optional(),
    /** Named reasoning level resolved from the final provider options for this request. */
    reasoningEffort: z.string().optional(),
    /** Delivered speed when the provider reports it; otherwise the selected speed. */
    tier: z.string().optional(),
    /**
     * @deprecated
     */
    mode: z.string(),
    agent: z.string(),
    path: z.object({
      cwd: z.string(),
      root: z.string(),
    }),
    summary: z.boolean().optional(),
    cost: z.number(),
    /** Numeric pre-call estimates survive reloads without retaining prompt content. */
    contextComposition: ContextComposition.optional(),
    // `output` is inclusive; `reasoning` is its provider-reported subset for display.
    tokens: z.object({
      input: z.number(),
      output: z.number(),
      reasoning: z.number(),
      cache: z.object({
        read: z.number(),
        write: z.number(),
      }),
    }),
    finish: z.string().optional(),
    // P3.2: the id of the user message where the verbatim recent tail begins, for the
    // summary message. filterCompacted keeps [tailStartId..boundary] verbatim after the
    // summary instead of dropping it.
    tailStartId: z.string().optional(),
  }).meta({
    ref: "AssistantMessage",
  })
  export type Assistant = z.infer<typeof Assistant>

  export const Info = z.discriminatedUnion("role", [User, Assistant]).meta({
    ref: "Message",
  })
  export type Info = z.infer<typeof Info>

  export const Event = {
    Updated: BusEvent.define(
      "message.updated",
      z.object({
        info: Info,
      }),
    ),
    Removed: BusEvent.define(
      "message.removed",
      z.object({
        sessionID: z.string(),
        messageID: z.string(),
      }),
    ),
    PartUpdated: BusEvent.define(
      "message.part.updated",
      z.object({
        part: Part,
        delta: z.string().optional(),
      }),
    ),
    PartRemoved: BusEvent.define(
      "message.part.removed",
      z.object({
        sessionID: z.string(),
        messageID: z.string(),
        partID: z.string(),
      }),
    ),
  }

  export const WithParts = z.object({
    info: Info,
    parts: z.array(Part),
  })
  export type WithParts = z.infer<typeof WithParts>

  // Provider reasons used for the proactive compaction threshold. The outer
  // loop also considers settled local tool results through isContinuingTurn.
  export const CONTINUING_FINISH = ["tool-calls", "unknown"]
  export function isContinuing(finish?: string): boolean {
    return !!finish && CONTINUING_FINISH.includes(finish)
  }

  /** A settled local result still needs a provider turn even when its finish
   * reason says "stop". Provider-executed tools and interrupted wrappers have
   * no local result awaiting interpretation. */
  export function hasLocalToolResult(parts: readonly Part[]): boolean {
    return parts.some((part) => {
      if (part.type !== "tool" || part.metadata?.providerExecuted === true) return false
      if (part.state.status === "completed") return true
      if (part.state.status !== "error") return false
      if (part.state.metadata?.cancelled === true || part.state.metadata?.interrupted === true) return false
      // Older recovered transcripts predate the explicit interruption marker.
      return !part.state.error.startsWith("Tool execution was interrupted before completion.")
    })
  }

  // A text-only unknown finish is complete; repeating it can loop forever.
  // Terminal limits and errors stay authoritative even when tools ran.
  export function isContinuingTurn(finish: string | undefined, hasLocalResult: boolean): boolean {
    if (finish === "stop") return hasLocalResult
    return isContinuing(finish) && (finish !== "unknown" || hasLocalResult)
  }

  /** Consecutive continuation turns that may end at the output limit without a
   * completed tool result or new text before the loop stops asking. */
  export const OUTPUT_STALL_LIMIT = 2

  /** Resume a truncated turn while its continuations keep producing work. There
   * is no attempt ceiling: a long document written in chunks is progress. Two
   * consecutive continuations that only replay the same truncated output (a
   * `write` larger than the output cap) stop the loop, because every such round
   * bills the full output budget for nothing. */
  export function outputRecovery(input: {
    finish?: string
    unanswered: boolean
    bare: boolean
    stalled: number
  }): "none" | "continue" | "fail" {
    if (input.finish !== "length" || !input.unanswered || input.bare) return "none"
    if (input.stalled >= OUTPUT_STALL_LIMIT) return "fail"
    return "continue"
  }

  /** The replay copy of an OpenRouter reasoning record. The stream delivers a
   * model's reasoning summary as one `reasoning.summary` item per token, each
   * wrapped in a hundred bytes of JSON, and every tool call in the step carries
   * the whole list: one step's summary came back as 450 items and 50 KB. The
   * upstream needs the signed or encrypted items to continue reasoning; the
   * summaries are display data, so they stay in the transcript and leave the
   * request. */
  export function replayableOpenRouterReplay(metadata: Record<string, unknown> | undefined) {
    const openrouter = metadata?.openrouter
    if (!openrouter || typeof openrouter !== "object") return metadata
    const details = (openrouter as { reasoning_details?: unknown }).reasoning_details
    if (!Array.isArray(details)) return metadata
    const kept = details.filter(
      (detail) =>
        !(detail && typeof detail === "object" && (detail as { type?: unknown }).type === "reasoning.summary"),
    )
    if (kept.length === details.length) return metadata
    return { ...metadata, openrouter: { ...(openrouter as Record<string, unknown>), reasoning_details: kept } }
  }

  function replayableOpenRouterMetadata(metadata: Record<string, unknown> | undefined) {
    const openrouter = metadata?.openrouter
    if (!openrouter || typeof openrouter !== "object") return false
    const details = (openrouter as { reasoning_details?: unknown }).reasoning_details
    if (!Array.isArray(details) || details.length === 0) return false
    return details.every((detail) => {
      if (!detail || typeof detail !== "object") return false
      const item = detail as Record<string, unknown>
      if (item.type !== "reasoning.text") return true
      if (typeof item.format !== "string" || !item.format.toLowerCase().includes("anthropic")) return true
      return typeof item.signature === "string" && item.signature.length > 0
    })
  }

  export const TOOL_MEDIA_PROMPT = "Images from the tool results above:"

  /** Which images, in order of appearance, still travel in full under a cap.
   * A plain "newest N" window would retire one older image for every new one,
   * and each retirement rewrites an earlier message, which ends the provider's
   * cached prefix there. Instead the window fills to the cap and then releases
   * its older half at once, so a session with many figures pays for that
   * rewrite once per half-window rather than once per figure. */
  export function retainedImages(order: readonly string[], cap: number): Set<string> {
    if (cap <= 0) return new Set()
    const kept: string[] = []
    for (const id of order) {
      kept.push(id)
      if (kept.length > cap) kept.splice(0, kept.length - Math.max(1, Math.ceil(cap / 2)))
    }
    return new Set(kept)
  }

  /** The same window measured in decoded bytes: a proxy or provider accepts a
   * bounded request body however many images are in it, and one 2K figure
   * can weigh as much as a dozen plots. Filling to the budget and then
   * releasing the oldest half of the bytes keeps the cached prefix stable the
   * same way the count window does. The newest image always travels, so a
   * single large figure is still governed by the per-image cap alone. */
  export function retainedImageBytes(
    order: readonly string[],
    size: (id: string) => number,
    budget: number,
  ): Set<string> {
    if (budget <= 0) return new Set()
    const kept: string[] = []
    let total = 0
    for (const id of order) {
      kept.push(id)
      total += size(id)
      if (total <= budget) continue
      while (kept.length > 1 && total > budget / 2) total -= size(kept.shift()!)
    }
    return new Set(kept)
  }

  /** Whether this model's SDK can carry media inside a tool result. Chat
   * Completions-style transports (OpenRouter, openai-compatible, the Copilot
   * fork) accept only a string there and JSON-stringify anything else, so a
   * figure's base64 would be billed as prompt text: a 500 KB PNG became
   * 170K input tokens on every step until it was pruned. Those transports get
   * the image as a user message instead, which every image-capable model
   * reads at image prices. */
  export function mediaInToolResult(model: Provider.Model, mime: string): boolean {
    const npm = model.api.npm
    if (npm === "@ai-sdk/anthropic" || npm === "@ai-sdk/google-vertex/anthropic") return true
    if (npm === "@ai-sdk/openai" || npm === "@ai-sdk/azure") return true
    if (npm === "@ai-sdk/amazon-bedrock" || npm === "@ai-sdk/xai") return mime.startsWith("image/")
    if (npm === "@ai-sdk/google" || npm === "@ai-sdk/google-vertex") {
      const id = model.api.id.toLowerCase()
      return id.includes("gemini-3") && !id.includes("gemini-2")
    }
    return false
  }

  /** Whether the model can take this media as input at all, by the same
   * coarse fallback the request transform applies to user attachments. */
  function viewable(model: Provider.Model, mime: string): boolean {
    if (mime.startsWith("image/")) return model.capabilities.input.image || model.capabilities.attachment
    if (mime === "application/pdf") return ProviderTransform.acceptsPdf(model)
    return false
  }

  export function toModelMessages(
    input: WithParts[],
    model: Provider.Model,
    options?: {
      stripMedia?: boolean
      keepRecentImages?: number
      /** Decoded bytes of inline images one request may carry; older images
       * past it become placeholders. Set from the route: the managed gateway
       * takes far less than a provider's own API. */
      imageBytes?: number
      /** Longest tool result, in characters, that travels in full; the rest
       * is cut with a marker. A summarizer that overflowed on the full
       * transcript gets one more attempt at this reduced fidelity. */
      toolOutputMaxChars?: number
      /** Experimental (`compaction.pruneInputs`): a pruned call's long string
       * arguments are rendered as previews. */
      reduceInputs?: boolean
      /** The full transcript `input` is a prefix of. The reasoning boundary
       * and the image budget are taken from it, so a compaction head rendered
       * on its own is byte-identical to the same span inside the conversation
       * and rides the provider's cached prefix instead of re-reading it. */
      conversation?: WithParts[]
      /** PDFs a note stands in for, from `withheldDocuments`. */
      withheld?: ReadonlySet<string>
    },
  ): Promise<ModelMessage[]> {
    const result: UIMessage[] = []
    const toolNames = new Set<string>()
    const scope = options?.conversation ?? input
    const compacted = new Set(scope.map(completedCarrier))
    // P2.1: older tool outputs identical to a more recent call collapse to a back-ref.
    const superseded = supersededOutputs(input)

    // Media budgeting. `stripMedia` drops all images; otherwise keep only the last N
    // unique images. A generated image followed by `read` commonly attaches the same
    // bytes twice, so dedupe by payload rather than MIME or filename.
    const isImage = (mime: string) => mime.startsWith("image/")
    const order: string[] = []
    const bytes = new Map<string, number>()
    const add = (mime: string, url: string) => {
      if (!isImage(mime)) return
      const id = mediaIdentity(url)
      const found = order.indexOf(id)
      if (found >= 0) order.splice(found, 1)
      order.push(id)
      bytes.set(id, decodedBytes(url))
    }
    for (const msg of scope)
      for (const part of msg.parts) {
        if (part.type === "file") add(part.mime, part.url)
        if (part.type === "tool" && part.state.status === "completed" && !part.state.time.compacted)
          for (const attachment of part.state.attachments ?? []) add(attachment.mime, attachment.url)
      }
    const byCount =
      options?.keepRecentImages === undefined ? new Set(order) : retainedImages(order, options.keepRecentImages)
    const byBytes =
      options?.imageBytes === undefined
        ? new Set(order)
        : retainedImageBytes(order, (id) => bytes.get(id) ?? 0, options.imageBytes)
    const retained = new Set([...order].filter((id) => byCount.has(id) && byBytes.has(id)))
    // One image can never exceed what the whole request may carry.
    const perImage = options?.imageBytes === undefined ? IMAGE_MAX_BYTES : Math.min(IMAGE_MAX_BYTES, options.imageBytes)
    const emitted = new Set<string>()
    // Returns a placeholder string when this image occurrence should be dropped, else undefined.
    const dropImage = (mime: string, url: string, filename?: string): string | undefined => {
      if (mime === "application/pdf") {
        const note = pdfNote({ mime, url, filename }, { model, withheld: options?.withheld, sent: emitted })
        // The request transform writes its own note for a route without PDF input.
        return note === PDF_NOT_SENT ? undefined : note
      }
      if (!isImage(mime)) return undefined
      if (options?.stripMedia) return `[image omitted${filename ? `: ${filename}` : ""}]`
      // Oversized guard (P2.4): a too-large image is replaced by an actionable resize
      // nudge even when it is a recent image we would otherwise keep — shipping it would
      // 400 the request, or 502 at a proxy whose body limit is below the provider's.
      // Independent of the recency budget below.
      const oversized = oversizedImageNudge(url, filename, perImage)
      if (oversized) return oversized
      const id = mediaIdentity(url)
      if (emitted.has(id)) return DUPLICATE_IMAGE
      emitted.add(id)
      if (retained.has(id)) return undefined
      return byCount.has(id)
        ? `[older image omitted to keep this request under the route's image limit${filename ? `: ${filename}` : ""} — read it again if you need it]`
        : `[older image omitted to save context${filename ? `: ${filename}` : ""} — read it again if you need it]`
    }

    const toModelOutput = ({ output }: { output: unknown }) => {
      if (typeof output === "string") {
        return { type: "text", value: output }
      }

      if (typeof output === "object") {
        const outputObject = output as {
          text: string
          attachments?: Array<{ mime: string; url: string; filename?: string }>
        }
        const attachments = (outputObject.attachments ?? []).filter((attachment) => {
          return attachment.url.startsWith("data:") && attachment.url.includes(",")
        })

        return {
          type: "content",
          value: [
            { type: "text", text: outputObject.text },
            ...attachments.map((attachment) => {
              const base64 = iife(() => {
                const commaIndex = attachment.url.indexOf(",")
                return commaIndex === -1 ? attachment.url : attachment.url.slice(commaIndex + 1)
              })
              const mime = attachment.mime.startsWith("image/")
                ? correctImageMimeFromBase64(attachment.mime, base64)
                : attachment.mime
              return { type: "media" as const, mediaType: mime, data: base64 }
            }),
          ],
        }
      }

      return { type: "json", value: output as never }
    }

    // Reasoning is replayed for the work in progress, everything since the
    // person's last request, and dropped for the turns before it. Anthropic
    // strips earlier turns' thinking server-side; OpenAI renders earlier turns'
    // encrypted reasoning into context on GPT-5.6+ and bills it as input on
    // every step, and this session carried 139 items of it. The transcript
    // keeps the decisions. The boundary is the person's message, not any
    // user-role message: a worker's result or a study update lands mid-work,
    // and stripping there would rewrite the prefix the cache holds for
    // nothing, while a person's request usually follows a pause that has
    // cooled the cache anyway. A compaction head is rendered against the
    // conversation's boundary, which lies in the verbatim tail beyond it:
    // every head message is an earlier turn there, so it is one here too.
    const boundary = scope.findLastIndex(
      (msg) =>
        msg.info.role === "user" &&
        msg.parts.some((part) => (part.type === "text" && !part.synthetic) || part.type === "file"),
    )
    const lastUser = iife(() => {
      if (scope === input || boundary < 0) return boundary
      const index = input.findIndex((msg) => msg.info.id === scope[boundary].info.id)
      return index < 0 ? input.length : index
    })
    for (const [index, msg] of input.entries()) {
      if (msg.parts.length === 0) continue
      const earlierTurn = index < lastUser

      if (msg.info.role === "user") {
        const userMessage: UIMessage = {
          id: msg.info.id,
          role: "user",
          parts: [],
        }
        result.push(userMessage)
        for (const part of msg.parts) {
          if (part.type === "text" && !part.ignored)
            userMessage.parts.push({
              type: "text",
              text: part.text,
            })
          if (part.type === "conversation")
            userMessage.parts.push({
              type: "text",
              text: part.text,
            })
          // text/plain and directory files are converted into text parts, ignore them
          if (part.type === "file" && part.mime !== "text/plain" && part.mime !== "application/x-directory") {
            const dropped =
              part.mime === "application/pdf"
                ? attachedPdfNote(part.filename)
                : dropImage(part.mime, part.url, part.filename)
            if (dropped) {
              userMessage.parts.push({ type: "text", text: dropped })
            } else {
              let mime = part.mime
              if (mime.startsWith("image/") && part.url.startsWith("data:")) {
                const commaIdx = part.url.indexOf(",")
                if (commaIdx !== -1) {
                  mime = correctImageMimeFromBase64(mime, part.url.slice(commaIdx + 1))
                }
              }
              userMessage.parts.push({
                type: "file",
                url: mime !== part.mime ? `data:${mime};base64,${part.url.slice(part.url.indexOf(",") + 1)}` : part.url,
                mediaType: mime,
                filename: part.filename,
              })
            }
          }

          if (part.type === "compaction" && compacted.has(msg.info.id)) {
            userMessage.parts.push({
              type: "text",
              text: COMPACTION_INTRO,
            })
            if (part.requests) userMessage.parts.push({ type: "text", text: part.requests })
          }
          if (part.type === "subtask") {
            userMessage.parts.push({
              type: "text",
              text: "The following tool was executed by the user",
            })
          }
        }
      }

      if (msg.info.role === "assistant") {
        const differentModel = `${model.providerID}/${model.id}` !== `${msg.info.providerID}/${msg.info.modelID}`

        if (
          msg.info.error &&
          !(
            MessageV2.AbortedError.isInstance(msg.info.error) &&
            msg.parts.some((part) => part.type !== "step-start" && part.type !== "reasoning")
          )
        ) {
          continue
        }
        const assistantMessage: UIMessage = {
          id: msg.info.id,
          role: "assistant",
          parts: [],
        }
        const media: Array<{ mime: string; url: string; filename?: string }> = []
        // OpenRouter can route consecutive turns through different Anthropic
        // backends. Its stream puts an incomplete reasoning detail on the
        // reasoning part, then the complete signed detail on every tool call.
        // Forwarding all of those duplicates makes the next backend reject the
        // first unsigned thinking block. Preserve one canonical, signed copy.
        const openrouter =
          model.providerID === "openrouter" && !differentModel && !earlierTurn
            ? iife(() => {
                const tool = msg.parts.findLast(
                  (part) => part.type === "tool" && replayableOpenRouterMetadata(part.metadata),
                )
                if (tool?.type === "tool") return replayableOpenRouterReplay(tool.metadata)
                const reasoning = msg.parts.findLast(
                  (part) => part.type === "reasoning" && replayableOpenRouterMetadata(part.metadata),
                )
                if (reasoning?.type === "reasoning") return replayableOpenRouterReplay(reasoning.metadata)
                return undefined
              })
            : undefined
        const carrier = openrouter
          ? (msg.parts.find((part) => part.type === "reasoning")?.id ??
            msg.parts.find((part) => part.type === "tool")?.id)
          : undefined
        for (const part of msg.parts) {
          // Ignored assistant text (slash-command notices, contract markers)
          // is shown to the user only; the user branch already skips its own.
          if (part.type === "text" && !part.ignored)
            assistantMessage.parts.push({
              type: "text",
              text: part.text,
              ...(differentModel ? {} : { providerMetadata: part.metadata }),
            })
          if (part.type === "step-start")
            assistantMessage.parts.push({
              type: "step-start",
            })
          if (part.type === "tool") {
            toolNames.add(part.tool)
            if (part.state.status === "completed") {
              const isDuplicate = superseded.has(part.id)
              const rawAttachments = part.state.time.compacted || isDuplicate ? [] : (part.state.attachments ?? [])
              let droppedNote = ""
              const shown = rawAttachments.filter((a) => {
                const dropped = dropImage(a.mime, a.url, a.filename)
                if (dropped) droppedNote += `\n${dropped}`
                return !dropped
              })
              // Media the provider's tool-result channel cannot carry travels
              // in a user message right after this one; the result keeps a
              // pointer so the model connects the two.
              const carried = shown.filter((a) => mediaInToolResult(model, a.mime))
              const relocated = shown.filter((a) => !mediaInToolResult(model, a.mime) && viewable(model, a.mime))
              const blind = shown.length - carried.length - relocated.length
              if (relocated.length) {
                media.push(...relocated)
                droppedNote += `\n[${relocated.length === 1 ? "1 image" : `${relocated.length} images`} from this result ${relocated.length === 1 ? "follows" : "follow"} in the next message]`
              }
              if (blind > 0) {
                droppedNote += `\n[${blind === 1 ? "1 attachment" : `${blind} attachments`} omitted: this model cannot view ${blind === 1 ? "it" : "them"}; work from the data or the file itself]`
              }
              const baseText = isDuplicate
                ? DUPLICATE_OUTPUT
                : part.state.time.compacted
                  ? toolSummary(part.tool, part.state)
                  : part.state.output
              const outputText = capOutput(baseText, options?.toolOutputMaxChars) + droppedNote
              const output =
                carried.length > 0
                  ? {
                      text: outputText,
                      attachments: carried,
                    }
                  : outputText

              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-available",
                toolCallId: part.callID,
                // Reducing a result must not turn its authoritative input into
                // a shortened payload that a later call could execute.
                input: compactToolInput(
                  part.tool,
                  part.state.input,
                  options?.reduceInputs === true && !!part.state.time.compacted,
                ),
                output,
                ...(differentModel
                  ? {}
                  : {
                      callProviderMetadata:
                        model.providerID === "openrouter"
                          ? part.id === carrier
                            ? openrouter
                            : undefined
                          : part.metadata,
                    }),
              })
            }
            if (part.state.status === "error")
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: part.state.error,
                ...(differentModel
                  ? {}
                  : {
                      callProviderMetadata:
                        model.providerID === "openrouter"
                          ? part.id === carrier
                            ? openrouter
                            : undefined
                          : part.metadata,
                    }),
              })
            // Handle pending/running tool calls to prevent dangling tool_use blocks
            // Anthropic/Claude APIs require every tool_use to have a corresponding tool_result
            if (part.state.status === "pending" || part.state.status === "running")
              assistantMessage.parts.push({
                type: ("tool-" + part.tool) as `tool-${string}`,
                state: "output-error",
                toolCallId: part.callID,
                input: part.state.input,
                errorText: "[Tool execution was interrupted]",
                ...(differentModel
                  ? {}
                  : {
                      callProviderMetadata:
                        model.providerID === "openrouter"
                          ? part.id === carrier
                            ? openrouter
                            : undefined
                          : part.metadata,
                    }),
              })
          }
          if (part.type === "reasoning" && !earlierTurn) {
            assistantMessage.parts.push({
              type: "reasoning",
              text: part.text,
              ...(differentModel
                ? {}
                : {
                    providerMetadata:
                      model.providerID === "openrouter"
                        ? part.id === carrier
                          ? openrouter
                          : undefined
                        : part.metadata,
                  }),
            })
          }
        }
        const summarized = msg.info
        if (
          summarized.summary === true &&
          assistantMessage.parts.some((part) => part.type === "text") &&
          input.some(
            (other) =>
              other.info.id === summarized.parentID &&
              other.parts.some((part) => part.type === "compaction" && part.recall === true),
          )
        )
          assistantMessage.parts.push({ type: "text", text: RECALL_REMINDER })
        if (assistantMessage.parts.length > 0) {
          result.push(assistantMessage)
          if (media.length > 0) {
            result.push({
              id: `${msg.info.id}-media`,
              role: "user",
              parts: [
                { type: "text", text: TOOL_MEDIA_PROMPT },
                ...media.map((attachment) => ({
                  type: "file" as const,
                  url: attachment.url,
                  mediaType: attachment.mime,
                  filename: attachment.filename,
                })),
              ],
            })
          }
        }
      }
    }

    const tools = Object.fromEntries(Array.from(toolNames).map((toolName) => [toolName, { toModelOutput }]))

    return convertToModelMessages(
      result.filter((msg) => msg.parts.some((part) => part.type !== "step-start")),
      {
        //@ts-expect-error (convertToModelMessages expects a ToolSet but only actually needs tools[name]?.toModelOutput)
        tools,
      },
    )
  }

  // Images are media inputs, not text. Charging their base64 transport bytes as text
  // made a perfectly valid 4–5 MB figure look like millions of prompt tokens and could
  // reject the request before the provider saw it. Keep a conservative visual-token
  // allowance here; the independent byte-size guard below still blocks media that a
  // provider cannot accept.
  export const IMAGE_TOKENS = 1600
  /** Precedes every compaction summary. Without it some models
   * take the summary for an ordinary reply and deny knowing what it records. */
  export const COMPACTION_INTRO =
    "The record below replaced our earlier conversation. It is your memory of what the person told you; its standing rules still hold."

  /** Follows a summary where recall is offered: a gap in a summary is
   * otherwise taken for something nobody said, or an attempt nobody made. */
  export const RECALL_REMINDER =
    "The full conversation before this record is still available through the recall tool, with its tool results. Search it when a detail is missing, and before you repeat an approach that may have been tried."

  export const DUPLICATE_IMAGE =
    "[Duplicate image omitted — byte-for-byte identical image content was already provided in this request.]"

  export const DUPLICATE_PDF = "[Duplicate PDF omitted: the identical document was already provided in this request.]"

  export function mediaIdentity(url: string) {
    const comma = url.indexOf(",")
    return comma === -1 ? url : url.slice(comma + 1)
  }

  /** Decoded size of an inline data URL's payload; 0 for anything else. */
  export function decodedBytes(url: string) {
    if (!url.startsWith("data:")) return 0
    const comma = url.indexOf(",")
    if (comma === -1) return 0
    return Math.floor(((url.length - comma - 1) * 3) / 4)
  }

  export function imageTokens(_url: string) {
    return IMAGE_TOKENS
  }

  // Providers bill a PDF per page (roughly 1.5–3k tokens each), not per
  // transport byte: a 450 KB scan is a few pages, while its base64 data URL
  // estimated at ~150k tokens and was refused before any request was sent.
  // Page objects hidden inside compressed object streams are not visible to
  // this scan, so the count is a floor of one page.
  export const PDF_PAGE_TOKENS = 3_000
  /** OpenAI bills a page's text plus a small page image. A dense 33-page paper
   * cost about 600 tokens a page on GPT-6 Luna, so this keeps room for figures
   * and scans. */
  export const PDF_PAGE_TOKENS_OPENAI = 1_500
  /** The most pages a provider accepts in one PDF attachment (OpenAI: 100).
   * A 376-page scanned thesis attached whole is refused as a deterministic
   * invalid request, and the identical request would be refused again on
   * every retry; its text is read through an extractor instead. */
  export const PDF_MAX_PAGES = 100
  const pdfPageCache = new Map<string, number>()

  /** Page objects a PDF's raw bytes declare. Pages hidden in compressed
   * object streams are not visible to this scan, so the count is a floor. */
  export function pdfPagesOf(latin1: string) {
    return Math.max(1, latin1.match(/\/Type\s*\/Page(?![s\w])/g)?.length ?? 0)
  }

  export function pdfPages(url: string) {
    const payload = mediaIdentity(url)
    const key = `${payload.length}:${Bun.hash(payload)}`
    const cached = pdfPageCache.get(key)
    if (cached !== undefined) return cached
    const count = pdfPagesOf(Buffer.from(payload, "base64").toString("latin1"))
    if (pdfPageCache.size >= 64) pdfPageCache.clear()
    pdfPageCache.set(key, count)
    return count
  }

  /** Sized like the notes the request transform writes for a PDF the route cannot carry. */
  const PDF_NOT_SENT = "[Attached PDF cannot be sent to this model as a document.]".padEnd(300)

  /** The note that stands in for a PDF too long to attach. */
  export function oversizedPdfNote(pages: number, filename?: string) {
    return `[PDF not attached${filename ? `: ${filename}` : ""}: ${pages} pages, over the ${PDF_MAX_PAGES}-page limit a provider accepts per attachment. Open it with the read tool: its text comes a section at a time, and its page option shows one page as an image]`
  }

  /** The note that travels for a PDF the person attached. The message beside it
   * says where the file is. */
  export function attachedPdfNote(filename?: string) {
    return `[PDF attached${filename ? `: ${filename}` : ""}. Its contents are not in this message. Open the file with the read tool, which returns its text a section at a time, or one page as an image with its page option.]`
  }

  /** The note that stands in for a PDF the context window has no room for. */
  export function withheldPdfNote(pages: number, filename?: string) {
    return `[PDF not attached${filename ? `: ${filename}` : ""}: its ${pages} page${pages === 1 ? "" : "s"} would leave too little of this context window to work in. Open it with the read tool: its text comes a section at a time, and its page option shows one page as an image]`
  }

  /** The note that travels in place of a PDF, or nothing when the document
   * itself goes. `sent` collects the documents that went, so a second copy
   * becomes a note too. */
  export function pdfNote(
    file: { mime: string; url: string; filename?: string },
    options: { model?: Provider.Model; withheld?: ReadonlySet<string>; sent?: Set<string> } = {},
  ): string | undefined {
    if (file.mime !== "application/pdf" || !file.url.startsWith("data:")) return undefined
    const pages = pdfPages(file.url)
    if (pages > PDF_MAX_PAGES) return oversizedPdfNote(pages, file.filename)
    if (options.model && !ProviderTransform.acceptsPdf(options.model)) return PDF_NOT_SENT
    const id = mediaIdentity(file.url)
    if (options.withheld?.has(id)) return withheldPdfNote(pages, file.filename)
    if (options.sent?.has(id)) return DUPLICATE_PDF
    options.sent?.add(id)
    return undefined
  }

  /** The PDFs, by payload, that do not fit in `budget` tokens. They are taken
   * in transcript order, so a later message never changes an earlier one that
   * the provider holds in its cache. */
  export function withheldDocuments(input: WithParts[], model: Provider.Model, budget: number): Set<string> {
    const withheld = new Set<string>()
    if (!ProviderTransform.acceptsPdf(model)) return withheld
    const superseded = supersededOutputs(input)
    const sent = new Set<string>()
    let used = 0
    const add = (file: { mime: string; url: string }) => {
      if (file.mime !== "application/pdf" || !file.url.startsWith("data:")) return
      const id = mediaIdentity(file.url)
      if (sent.has(id) || withheld.has(id) || pdfPages(file.url) > PDF_MAX_PAGES) return
      const cost = documentTokens(file.mime, file.url, model)
      if (used + cost > budget) {
        withheld.add(id)
        return
      }
      sent.add(id)
      used += cost
    }
    for (const msg of input)
      for (const part of msg.parts)
        if (
          part.type === "tool" &&
          part.state.status === "completed" &&
          !part.state.time.compacted &&
          !superseded.has(part.id)
        )
          part.state.attachments?.forEach(add)
    return withheld
  }

  /** Estimate a non-image attachment the way the provider will bill it. Files
   * without a per-page contract keep the character heuristic of their bytes. */
  export function documentTokens(mime: string, url: string, model?: Provider.Model) {
    if (mime === "application/pdf")
      return pdfPages(url) * (model?.api.npm === "@ai-sdk/openai" ? PDF_PAGE_TOKENS_OPENAI : PDF_PAGE_TOKENS)
    return Token.estimate(url)
  }

  function inlineDocument(mime: string) {
    return !mime.startsWith("image/") && mime !== "text/plain" && mime !== "application/x-directory"
  }

  // Anthropic (and most providers) reject a single image over 5 MB with an HTTP 400.
  // P1's flat token estimate neither counts an oversized image accurately nor prevents
  // that error, so a single big figure can hard-fail the turn. P2.4 guards it WITHOUT an
  // image codec in the binary: when an image is too large to send, the harness never
  // ships the base64 — it substitutes an actionable nudge telling the agent to resize the
  // source file (which it can see in the preceding read/attach) and re-read the smaller
  // copy. The resize runs in the agent's own tool sandbox (bash/python), mirroring
  // hermes' runtime-Pillow model without baking a native dep into the compiled binary.
  export const IMAGE_MAX_BYTES = 5 * 1024 * 1024

  // v1 triggers on byte size — the dominant cause of the 400. Pixel-dimension oversize
  // (a tall thin screenshot under 5 MB but over the 8000px per-side cap) is a documented
  // follow-up; `readImageDimensions` in util/image is the primitive it would build on.
  export function oversizedImageNudge(url: string, filename?: string, maxBytes = IMAGE_MAX_BYTES): string | undefined {
    if (!url.startsWith("data:")) return undefined // only measurable for inline base64
    const comma = url.indexOf(",")
    if (comma === -1) return undefined
    const bytes = Math.floor(((url.length - comma - 1) * 3) / 4) // base64 → decoded size
    if (bytes <= maxBytes) return undefined
    const mb = (bytes / (1024 * 1024)).toFixed(1)
    const limit = Math.round(maxBytes / (1024 * 1024))
    const name = filename ? ` ${filename}` : ""
    const side = maxBytes <= 2 * 1024 * 1024 ? 1400 : 2000
    return (
      `[Image${name} omitted — too large to send (~${mb} MB, ${limit} MB limit on this route). ` +
      `To view it, resize it and read the smaller copy, e.g.: ` +
      `python3 -c "from PIL import Image; im=Image.open(SRC).convert('RGB'); im.thumbnail((${side},${side})); im.save(OUT, quality=85)" ` +
      `(SRC = the file named in the read/attachment just above; OUT = a new .jpg path), then read OUT. ` +
      `If it was rendered by a script, re-run it at a lower dpi/figsize.]`
    )
  }

  // Skill/artifact invocations are bucketed separately from generic tool traffic so the
  // telemetry can attribute their cost. NOTE: the skill *catalog* (the bulk of skill
  // tokens) lives in the agent/system prompt and is counted under `system`, not here.
  const SKILL_TOOLS = new Set(["skill", "artifact"])

  // Deterministic, lossless dedupe of repeated tool output. Re-reading a file or
  // re-running a command re-ships the identical body every turn; only the newest copy is
  // useful, so older identical outputs become a back-reference. Minimum size guards
  // against churning on trivially-small outputs (the back-ref itself costs a line), and
  // parts with attachments are left alone (identical text ≠ identical media).
  export const DEDUPE_MIN_CHARS = 200
  // Stubs a LATER re-read that is byte-identical to an earlier one (keep-older; see
  // supersededOutputs). Points BACKWARD to the earlier full copy and leads with an explicit
  // "unchanged" assertion, so the model reads it as "I already have this, it didn't change"
  // rather than "this read differs from my earlier one." Wording clarity is secondary to the
  // keep-older structure — but both matter (the model still parses this line).
  /** Cut a tool result to `max` characters, keeping its head and tail. */
  export function capOutput(text: string, max: number | undefined) {
    if (max === undefined || text.length <= max) return text
    if (max <= 0) return ""
    const tail = Math.floor(max / 5)
    const head = text.slice(0, max - tail).trimEnd()
    const kept = tail > 0 ? text.slice(-tail).trimStart() : ""
    // Both slices reach the model and the trims drop boundary whitespace, so the count is
    // what the handoff no longer carries — the head length alone over-reports it.
    const omitted = text.length - head.length - kept.length
    return `${head}\n[… ${omitted.toLocaleString("en-US")} characters of this result omitted for the handoff …]\n${kept}`
  }

  export const DUPLICATE_OUTPUT =
    "[Duplicate read omitted — byte-for-byte identical to an earlier read of the same tool in this conversation; the content is UNCHANGED. Refer to that earlier copy.]"

  // Returns the ids of completed tool parts whose output is byte-identical to an EARLIER
  // call's output — i.e. the later re-reads, safe to replace with a back-reference to the
  // first full copy. Keep-OLDER (not keep-newer) is deliberate: the model's first read
  // stays full and the re-read becomes the stub, so it never perceives "first read = stub,
  // later read = full body" as the content having changed (a real failure we hit live;
  // claude-code's read-time FILE_UNCHANGED_STUB keeps the older copy for the same reason).
  // Self-healing under pruning: compacted parts are skipped, so once the kept first copy is
  // pruned, the next occurrence stops being superseded and renders full again.
  export function supersededOutputs(input: WithParts[], min = DEDUPE_MIN_CHARS): Set<string> {
    const firstSeen = new Map<string, string>() // dedupe key -> id of its EARLIEST occurrence
    const superseded = new Set<string>()
    for (const msg of input)
      for (const part of msg.parts) {
        if (part.type !== "tool" || part.state.status !== "completed") continue
        if (part.state.time.compacted) continue
        if ((part.state.attachments ?? []).length) continue
        const output = part.state.output ?? ""
        if (output.length < min) continue
        // Key on tool + input + output, not output alone: a byte-identical output from a
        // DIFFERENT tool or a different target (two reads of different files that happen to
        // match) is not a re-read, and the back-ref explicitly claims "the same tool" — so
        // keying on output alone would tell the model an untrue thing about unrelated calls.
        const key = `${part.tool} ${JSON.stringify(part.state.input ?? {})} ${output}`
        if (firstSeen.has(key))
          superseded.add(part.id) // a later identical copy
        else firstSeen.set(key, part.id) // the first full copy — keep it
      }
    return superseded
  }

  export const TASK_HANDOFF_CHARS = 8_000
  export const ARG_TRUNCATION_MARKER = PayloadIntegrity.MARKER
  export const hasArgTruncationMarker = PayloadIntegrity.hasMarker

  /** Arguments shorter than this always travel whole. */
  export const INPUT_PREVIEW_FLOOR = 2_000

  /** Argument fields whose body the filesystem can give back: the model wrote
   * this text to a file, so a preview costs it a `read`, not the content. A
   * `command`, a worker's `prompt` or a search pattern is recoverable from
   * nowhere and always travels whole, however long it is. */
  const RECOVERABLE_INPUT_FIELDS: Record<string, readonly string[]> = {
    apply_patch: ["patchText"],
    write: ["content"],
    edit: ["oldString", "newString"],
    python: ["code"],
    r: ["code"],
  }

  /** Tool inputs remain byte-exact even when results are reduced, by default:
   * an earlier release shortened them, and models wrote the shortened text
   * back into files. With `compaction.pruneInputs` a *pruned* call's long
   * string arguments become the same `…[+N chars]` preview that release used,
   * because PayloadIntegrity already refuses a write that reproduces one; the
   * stored input is never touched, only what the model re-reads. In a run
   * that writes code, these arguments are most of what pruning leaves behind.
   * Only fields the filesystem can return are shortened; see
   * RECOVERABLE_INPUT_FIELDS. */
  export function compactToolInput(tool: string, input: Record<string, unknown>, reduced: boolean) {
    if (!reduced) return input
    const fields = RECOVERABLE_INPUT_FIELDS[tool]
    if (!fields) return input
    const long = fields.flatMap((field) => {
      const value = input[field]
      return typeof value === "string" && value.length > INPUT_PREVIEW_FLOOR ? [[field, value] as const] : []
    })
    if (!long.length) return input
    return { ...input, ...Object.fromEntries(long.map(([key, value]) => [key, PayloadIntegrity.legacyPreview(value)])) }
  }

  const TaskArtifactHandle = z.object({ artifactID: z.string().min(1), versionID: z.string().min(1) })
  const TaskOutcome = z.enum(["completed", "partial", "error"])

  function taskReceipt(metadata: Record<string, unknown>) {
    const outcome = TaskOutcome.safeParse(metadata.outcome).data
    const reason = z.string().max(120).safeParse(metadata.stopReason).data
    const accounting = z.string().max(1000).safeParse(metadata.accounting).data
    const commands = z.string().max(SubagentResult.COMMAND_RECEIPT_CHARS).safeParse(metadata.commandReceipts).data
    const evidence = z.object({ artifacts: z.array(z.unknown()) }).safeParse(metadata.evidence).data
    const handles = (evidence?.artifacts ?? []).slice(0, 8).flatMap((value) => {
      const handle = TaskArtifactHandle.safeParse(value).data
      return handle
        ? [`- artifact_id=${JSON.stringify(handle.artifactID)}, version_id=${JSON.stringify(handle.versionID)}`]
        : []
    })
    return [
      SubagentResult.describe(outcome, reason),
      ...(accounting ? [accounting] : []),
      ...(commands ? [commands] : []),
      ...(handles.length ? ["Saved outputs: use artifact read_file with these exact IDs.", ...handles] : []),
      ...((evidence?.artifacts.length ?? 0) > 8 ? ["More saved outputs are listed in the full child trace."] : []),
    ].join("\n")
  }

  // Keep reduced results recognizable and recoverable. Delegated outcomes and
  // immutable output handles survive even when the prose handoff is shortened.
  // Rendering and context accounting share this representation.
  export function toolSummary(tool: string, state: ToolStateCompleted): string {
    const descriptor = iife(() => {
      const title = state.title?.trim()
      if (title) return title
      const entries = Object.entries(state.input ?? {})
      if (!entries.length) return ""
      return entries.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")
    })
      .replace(/\s+/g, " ")
      .slice(0, 80)
      .trim()
    // A compacted Task must keep its reusable child id: the lead continues the
    // same worker through `session_id`, and dropping it on prune would strand
    // that thread. task.ts also writes it as the first line of the live output.
    const sessionID = tool === "task" && typeof state.metadata.sessionId === "string" ? state.metadata.sessionId : ""
    const idLine = sessionID ? `Task session ${sessionID}: reuse this sessionId to continue the same worker.\n` : ""
    const receipt = tool === "task" ? taskReceipt(state.metadata) : ""
    const prefix = idLine + (receipt ? `${receipt}\n` : "")
    const handoff = tool === "task" && typeof state.metadata.handoff === "string" ? state.metadata.handoff.trim() : ""
    if (handoff) {
      const retained =
        handoff.length <= TASK_HANDOFF_CHARS
          ? handoff
          : handoff.slice(0, TASK_HANDOFF_CHARS).trimEnd() + "\n[… child handoff truncated …]"
      return `${prefix}[task]${descriptor ? " " + descriptor : ""} → retained child handoff\n${retained}`
    }
    const lines = state.output ? state.output.split("\n").length : 0
    return `${prefix}[${tool}]${descriptor ? " " + descriptor : ""} → cleared (${lines} line${lines === 1 ? "" : "s"})`
  }

  export type Composition = {
    definitions?: number
    system: number
    text: number
    reasoning: number
    tool: number
    skills: number
    image: number
    images: number
    document: number
    total: number
  }

  // Deterministic, zero-cost breakdown of what the working context is made of, bucketed
  // by content type. Mirrors `toModelMessages` accounting so the numbers match what is
  // actually shipped: images are the flat IMAGE_TOKENS estimate, and a pruned
  // (`time.compacted`) tool part counts its cleared placeholder with attachments dropped
  // — so a prune visibly shrinks the breakdown. `system` covers the prompt strings that
  // are not part of the message log. Powers P0 context-composition telemetry.
  // With `model`, documents are counted as that route carries them.
  export function composition(
    input: WithParts[],
    options?: { system?: string[]; model?: Provider.Model; withheld?: ReadonlySet<string> },
  ): Composition {
    const out: Composition = {
      system: 0,
      text: 0,
      reasoning: 0,
      tool: 0,
      skills: 0,
      image: 0,
      images: 0,
      document: 0,
      total: 0,
    }
    for (const s of options?.system ?? []) out.system += Token.estimate(s)
    const superseded = supersededOutputs(input)

    const images = new Set<string>()
    const addImage = (url: string) => {
      const id = mediaIdentity(url)
      if (images.has(id)) return false
      images.add(id)
      out.image += imageTokens(url)
      out.images++
      return true
    }

    const compactions = new Set(input.map(completedCarrier))
    const pdfs = new Set<string>()
    /** Count a document, or return the note that travels in its place. */
    const addDocument = (mime: string, url: string, filename?: string): string | undefined => {
      const note = pdfNote({ mime, url, filename }, { model: options?.model, withheld: options?.withheld, sent: pdfs })
      if (note) return note
      out.document += documentTokens(mime, url, options?.model)
    }

    for (const msg of input)
      for (const part of msg.parts) {
        if (part.type === "text") {
          if (part.ignored) continue
          out.text += Token.estimate(part.text)
          continue
        }
        if (part.type === "compaction") {
          if (compactions.has(msg.info.id)) out.text += Token.estimate(part.requests ?? "")
          continue
        }
        if (part.type === "conversation") {
          out.text += Token.estimate(part.text)
          continue
        }
        if (part.type === "reasoning") {
          out.reasoning += Token.estimate(part.text)
          continue
        }
        if (part.type === "file") {
          if (part.mime.startsWith("image/")) {
            const nudge = oversizedImageNudge(part.url, part.filename)
            if (nudge) out.text += Token.estimate(nudge)
            else if (!addImage(part.url)) out.text += Token.estimate(DUPLICATE_IMAGE)
          }
          // text/plain and directory files travel as text parts and are counted there.
          if (part.mime === "application/pdf") out.text += Token.estimate(attachedPdfNote(part.filename))
          else if (inlineDocument(part.mime))
            out.text += Token.estimate(addDocument(part.mime, part.url, part.filename) ?? "")
          continue
        }
        if (part.type === "tool") {
          const bucket = SKILL_TOOLS.has(part.tool) ? "skills" : "tool"
          const compacted = part.state.status === "completed" && !!part.state.time.compacted
          // Mirror toModelMessages: inputs remain exact while results may be reduced.
          const reducedArgs = compacted || superseded.has(part.id)
          out[bucket] += Token.estimate(
            JSON.stringify(compactToolInput(part.tool, part.state.input, reducedArgs) ?? {}),
          )
          if (part.state.status === "completed") {
            const body = superseded.has(part.id)
              ? DUPLICATE_OUTPUT
              : compacted
                ? toolSummary(part.tool, part.state)
                : part.state.output
            out[bucket] += Token.estimate(body)
            if (!compacted && !superseded.has(part.id))
              for (const a of part.state.attachments ?? []) {
                if (a.mime.startsWith("image/")) {
                  const nudge = oversizedImageNudge(a.url, a.filename)
                  if (nudge) out[bucket] += Token.estimate(nudge)
                  else if (!addImage(a.url)) out[bucket] += Token.estimate(DUPLICATE_IMAGE)
                  continue
                }
                if (inlineDocument(a.mime)) out[bucket] += Token.estimate(addDocument(a.mime, a.url, a.filename) ?? "")
              }
          }
          if (part.state.status === "error") out[bucket] += Token.estimate(part.state.error)
        }
      }

    out.total = out.system + out.text + out.reasoning + out.tool + out.skills + out.image + out.document
    return out
  }

  // Messages within a window are read in parallel; the window stays small so
  // a caller that stops at the newest user message reads little more than it
  // needs.
  const STREAM_WINDOW = 16

  export const stream = fn(Identifier.schema("session"), async function* (sessionID) {
    const list = await Storage.list(["message", sessionID])
    for (let end = list.length; end > 0; end -= STREAM_WINDOW) {
      const window = await Promise.all(
        list.slice(Math.max(0, end - STREAM_WINDOW), end).map((item) => get({ sessionID, messageID: item[2] })),
      )
      for (let i = window.length - 1; i >= 0; i--) yield window[i]
    }
  })

  // Per-session cache of the highest message ID observed. Avoids scanning the
  // session's message directory on every new-message creation. Populated lazily
  // on first access and updated under the per-session write lock below.
  const lastIDCache = new Map<string, string>()

  /** Highest-sorting message ID currently in a session, or undefined. */
  export async function lastID(sessionID: string): Promise<string | undefined> {
    const cached = lastIDCache.get(sessionID)
    if (cached) return cached
    // Storage.list returns already-sorted entries (see storage.ts), so the
    // last entry is the max. O(n) glob scan remains, but we only pay it once
    // per session per process.
    const list = await Storage.list(["message", sessionID])
    if (list.length === 0) return undefined
    const max = list[list.length - 1][2]
    lastIDCache.set(sessionID, max)
    return max
  }

  /**
   * Generate a message ID guaranteed to sort after all existing messages in
   * the session.
   *
   * Handles cross-version sessions where older messages may encode time
   * prefixes higher than the current clock. The Identifier format encodes
   * `(timestamp_ms * 0x1000 + counter)` into 48 bits, which wraps every
   * ~2.2 years and is not naturally monotonic when the clock crosses a wrap
   * boundary. We therefore reason in *prefix space* (the raw 48-bit value),
   * not timestamp space.
   *
   * Concurrency: serialized per-session under Lock.write("nextMessageID:<id>")
   * so two concurrent callers see distinct highests and the later call
   * reliably sorts after the earlier one. The in-memory cache is updated
   * inside the lock so subsequent calls observe the new max without rescanning
   * storage.
   *
   * If `proposed` is given it is returned as-is if it already sorts after
   * the session's max; otherwise it is discarded and a fresh monotonic ID
   * is issued.
   */
  export async function nextMessageID(sessionID: string, proposed?: string): Promise<string> {
    using _ = await Lock.write("nextMessageID:" + sessionID)
    const highest = await lastID(sessionID)

    const issue = (id: string): string => {
      lastIDCache.set(sessionID, id)
      return id
    }

    if (!highest) return issue(proposed ? Identifier.ascending("message", proposed) : Identifier.ascending("message"))
    if (proposed && proposed > highest) return issue(Identifier.ascending("message", proposed))

    // Try the natural clock first so IDs stay close to real time when possible.
    const natural = Identifier.ascending("message")
    if (natural > highest) return issue(natural)

    // Fall back to direct prefix bump: add 1 to the 48-bit prefix (modulo 2^48)
    // and keep a fresh random suffix so the ID doesn't collide with any prior.
    const highestPrefix = BigInt("0x" + highest.slice(4, 16))
    const bumpedPrefix = (highestPrefix + 1n) & 0xffffffffffffn
    const prefixHex = bumpedPrefix.toString(16).padStart(12, "0")
    return issue("msg_" + prefixHex + natural.slice(16))
  }

  /** Clear the cached highest-message-ID for a session (e.g. after revert/compact). */
  export function invalidateLastID(sessionID: string): void {
    lastIDCache.delete(sessionID)
  }

  export const parts = fn(Identifier.schema("message"), async (messageID) => {
    const result = await Promise.all(
      (await Storage.list(["part", messageID])).map((item) => Storage.read<MessageV2.Part>(item)),
    )
    result.sort((a, b) => (a.id > b.id ? 1 : -1))
    return result
  })

  export const get = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      messageID: Identifier.schema("message"),
    }),
    async (input): Promise<WithParts> => {
      const [info, list] = await Promise.all([
        Storage.read<MessageV2.Info>(["message", input.sessionID, input.messageID]),
        parts(input.messageID),
      ])
      return { info, parts: list }
    },
  )

  /** Every message of the epoch that `parentID` belongs to, oldest first. A
   * continuation's parent names the epoch's first prompt, and message ids are
   * monotonic within a session, so the epoch is the id range from that prompt
   * onward; older history is never read. */
  export async function epoch(sessionID: string, parentID: string): Promise<WithParts[]> {
    const parent = await Storage.read<Info>(["message", sessionID, parentID]).catch(() => undefined)
    const anchor = (parent?.role === "user" && parent.internal?.epoch) || parentID
    const selected = (await Storage.list(["message", sessionID])).filter((item) => item[2] >= anchor)
    const result: WithParts[] = []
    for (let start = 0; start < selected.length; start += STREAM_WINDOW) {
      const window = selected.slice(start, start + STREAM_WINDOW)
      result.push(...(await Promise.all(window.map((item) => get({ sessionID, messageID: item[2] })))))
    }
    return result
  }

  /** The compaction a finished summary completes, by the message that carries
   * it. One that was stopped, failed or came back empty replaced nothing. */
  function completedCarrier(message: WithParts): string | undefined {
    const info = message.info
    if (info.role !== "assistant" || !info.summary || !info.finish || info.error) return undefined
    if (info.finish === "compact" || info.finish === "length") return undefined
    return message.parts.some((part) => part.type === "text" && part.text.trim()) ? info.parentID : undefined
  }

  export async function filterCompacted(stream: AsyncIterable<MessageV2.WithParts>) {
    const result = await filterCompactedLayout(stream)
    const carrier = result.find(
      (message) => message.info.role === "user" && message.parts.some((part) => part.type === "compaction"),
    )
    const rootID = carrier?.parts.find((part): part is CompactionPart => part.type === "compaction")?.rootID
    if (!carrier || !rootID || result.some((message) => message.info.id === rootID)) return result
    // The root instruction outlives every compaction: presented verbatim before
    // the summary, so the model never works from a paraphrase of the task.
    const root = await get({ sessionID: carrier.info.sessionID, messageID: rootID }).catch(() => undefined)
    if (!root || root.info.role !== "user") return result
    return [root, ...result]
  }

  async function filterCompactedLayout(stream: AsyncIterable<MessageV2.WithParts>) {
    const result = [] as MessageV2.WithParts[]
    const completed = new Set<string>() // carrier ids (parentIDs of completed summaries)
    let tailStartId: string | undefined // from the newest completed summary
    let retain: string | undefined // once set, keep reading (to collect the tail) until this id, then stop
    for await (const msg of stream) {
      // stream yields NEWEST-first
      result.push(msg)
      if (retain) {
        if (msg.info.id === retain) break
        continue
      }
      // A summary is only a real compaction boundary if it actually produced handoff
      // text. A summarization whose own request overflowed is left marked summary:true +
      // finish but with NO text; treating that as a boundary would drop the entire history
      // and replace it with an empty summary (data loss). Require text to gate on it.
      const carrier = completedCarrier(msg)
      if (carrier) {
        completed.add(carrier)
        if (tailStartId === undefined) tailStartId = (msg.info as MessageV2.Assistant).tailStartId
      }
      if (msg.info.role === "user" && completed.has(msg.info.id) && msg.parts.some((p) => p.type === "compaction")) {
        if (!tailStartId) break
        retain = tailStartId
        if (msg.info.id === retain) break
      }
    }
    result.reverse() // now OLDEST-first
    if (!tailStartId) return result
    const carrierIdx = result.findLastIndex(
      (m) => m.info.role === "user" && completed.has(m.info.id) && m.parts.some((p) => p.type === "compaction"),
    )
    const summaryIdx =
      carrierIdx === -1
        ? -1
        : result.findIndex(
            (m, i) =>
              i > carrierIdx &&
              m.info.role === "assistant" &&
              m.info.summary === true &&
              m.info.parentID === result[carrierIdx].info.id,
          )
    const tailIdx = result.findIndex((m) => m.info.id === tailStartId)
    if (tailIdx >= 0 && tailIdx < carrierIdx && summaryIdx > carrierIdx)
      return [
        ...result.slice(carrierIdx, summaryIdx + 1), // [carrier, summary]
        ...result.slice(tailIdx, carrierIdx), // verbatim tail
        ...result.slice(summaryIdx + 1), // continuation
      ]
    if (carrierIdx < 0) return result
    // tailStartId was set but its message is gone (reverted/migrated) or the
    // layout is malformed. The tail is the only place the newest request
    // lives, since the summary never saw it, so dropping it would resume from
    // a handoff about older work. Keep the history the retain scan collected
    // from the previous compaction boundary onward, in order, with this
    // summary as its recap: no worse than the context before this compaction.
    const previous = result.findLastIndex(
      (m, i) =>
        i < carrierIdx &&
        m.info.role === "user" &&
        m.parts.some((p) => p.type === "compaction") &&
        result.some(
          (s, j) =>
            j > i &&
            j < carrierIdx &&
            s.info.role === "assistant" &&
            s.info.summary === true &&
            s.info.parentID === m.info.id &&
            !!s.info.finish &&
            !s.info.error &&
            s.parts.some((p) => p.type === "text" && p.text.trim()),
        ),
    )
    log.warn("compaction tail start missing; keeping history from the previous boundary", {
      sessionID: result[carrierIdx].info.sessionID,
      carrierID: result[carrierIdx].info.id,
      tailStartId,
      kept: result.length - Math.max(previous, 0),
    })
    return previous >= 0 ? result.slice(previous) : result
  }

  const isOpenAiErrorRetryable = (e: APICallError) => {
    const status = e.statusCode
    if (!status) return e.isRetryable
    // openai sometimes returns 404 for models that are actually available,
    // but model_not_found errors should not be retried
    if (status === 404) {
      try {
        const body = JSON.parse(e.responseBody ?? "")
        if (body?.error?.code === "model_not_found") return false
      } catch {}
      return true
    }
    return e.isRetryable
  }

  /** A connection that failed before any response byte, as recorded by the
   * provider fetch wrapper (the only place that knows whether headers arrived).
   * Nothing reached the model, so sending the request again cannot duplicate
   * a paid dispatch. */
  export function transportFailure(error: unknown): { code: string; message: string } | undefined {
    const seen = new Set<unknown>()
    const pending = [error]
    while (pending.length) {
      const current = pending.shift()
      if (!current || typeof current !== "object" || seen.has(current)) continue
      seen.add(current)
      const shape = current as { name?: unknown; phase?: unknown; code?: unknown; message?: unknown; cause?: unknown }
      if (shape.name === "ProviderTransportError" && shape.phase === "connect") {
        return {
          code: typeof shape.code === "string" ? shape.code : "unknown",
          message: typeof shape.message === "string" ? shape.message : "",
        }
      }
      pending.push(shape.cause)
      if (current instanceof AggregateError) pending.push(...current.errors)
    }
  }

  export function fromError(e: unknown, ctx: { providerID: string }) {
    const transport = transportFailure(e)
    if (transport) {
      return new MessageV2.APIError(
        {
          message: `Could not connect to the provider: ${transport.message}`,
          isRetryable: true,
          metadata: { code: transport.code, phase: "connect", message: transport.message },
        },
        { cause: e },
      ).toObject()
    }
    switch (true) {
      // A credential revision cancelled the turn: a clean abort whose message
      // names the cause.
      case CredentialRevocation.interruption(e) !== undefined:
      case SessionRestart.interruption(e) !== undefined:
        return new MessageV2.AbortedError({ message: (e as Error).message }, { cause: e }).toObject()
      case e instanceof DOMException && e.name === "AbortError":
        return new MessageV2.AbortedError(
          { message: e.message },
          {
            cause: e,
          },
        ).toObject()
      case MessageV2.APIError.isInstance(e):
        return e.toObject()
      case MessageV2.OutputLengthError.isInstance(e):
        return e
      case LoadAPIKeyError.isInstance(e):
        return new MessageV2.AuthError(
          {
            providerID: ctx.providerID,
            message: e.message,
          },
          { cause: e },
        ).toObject()
      case (e as SystemError)?.code === "ECONNRESET":
        return new MessageV2.APIError(
          {
            message: "Connection reset by server",
            isRetryable: true,
            metadata: {
              code: (e as SystemError).code ?? "",
              syscall: (e as SystemError).syscall ?? "",
              message: (e as SystemError).message ?? "",
            },
          },
          { cause: e },
        ).toObject()
      case APICallError.isInstance(e):
        const message = iife(() => {
          let msg = e.message
          if (msg === "") {
            if (e.responseBody) return e.responseBody
            if (e.statusCode) {
              const err = STATUS_CODES[e.statusCode]
              if (err) return err
            }
            return "Unknown error"
          }
          const transformed = ProviderTransform.error(ctx.providerID, e)
          if (transformed !== msg) {
            return transformed
          }
          if (!e.responseBody || (e.statusCode && msg !== STATUS_CODES[e.statusCode])) {
            return msg
          }

          try {
            const body = JSON.parse(e.responseBody)
            // OpenAI-compatible servers nest the text under error.message;
            // vLLM/FastAPI use detail; a few return a bare error string.
            const candidates = [body?.error?.message, body?.message, body?.error, body?.detail]
            const errMsg = candidates.find((value) => typeof value === "string" && value.trim())
            if (errMsg) {
              return `${msg}: ${errMsg}`
            }
          } catch {}

          return `${msg}: ${e.responseBody}`
        }).trim()

        // The provider lets the UI point a credential failure at the right
        // connection instead of a bare "API key is invalid".
        // Ace with no upstream for the provider answers 503 every time: it is
        // tagged so the UI can name it, and never retried.
        const unavailable = !!ProviderTransform.managedProviderUnavailable(e)
        const metadata = {
          providerID: ctx.providerID,
          ...(e.url ? { url: e.url } : {}),
          ...(unavailable ? { code: "managed_provider_unavailable" } : {}),
        }
        return new MessageV2.APIError(
          {
            message,
            statusCode: e.statusCode,
            isRetryable:
              ((ctx.providerID.startsWith("openai") ? isOpenAiErrorRetryable(e) : e.isRetryable) ||
                ProviderTransform.managedRetryable(e)) &&
              !unavailable,
            responseHeaders: e.responseHeaders,
            responseBody: e.responseBody,
            metadata,
          },
          { cause: e },
        ).toObject()
      case e instanceof Error:
        return new NamedError.Unknown({ message: e.toString() }, { cause: e }).toObject()
      default:
        return new NamedError.Unknown({ message: JSON.stringify(e) }, { cause: e })
    }
  }
}
