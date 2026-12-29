import type { APICallError, ModelMessage } from "ai"
import { createHash } from "node:crypto"
import { mergeDeep, unique } from "remeda"
import type { JSONSchema } from "zod/v4/core"
import type { Provider } from "./provider"
import type { ModelsDev } from "./models"
import { normalizeDeepSeekToolSchema } from "./tool-schema"
import { isAtlasProxyURL } from "../openscience/synced-env-policy"
import { BILLING_URL } from "../endpoints"
import { iife } from "@synsci/util/iife"
import { ModelFamily } from "./family"

type Modality = NonNullable<ModelsDev.Model["modalities"]>["input"][number]

function mimeToModality(mime: string): Modality | undefined {
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("audio/")) return "audio"
  if (mime.startsWith("video/")) return "video"
  if (mime === "application/pdf") return "pdf"
  return undefined
}

function signedThinking(options: unknown): boolean {
  if (!options || typeof options !== "object") return false
  const anthropic = (options as Record<string, unknown>).anthropic
  if (!anthropic || typeof anthropic !== "object") return false
  const block = anthropic as Record<string, unknown>
  return typeof block.signature === "string" || typeof block.redactedData === "string"
}

export namespace ProviderTransform {
  export function mistralToolIDs(
    ids: Iterable<string>,
    digest = (value: string) => createHash("sha256").update(value).digest("hex"),
  ) {
    const result = new Map<string, string>()
    const used = new Set<string>()
    for (const id of ids) {
      if (result.has(id)) continue
      for (let nonce = 0; ; nonce++) {
        const value = nonce ? `${id}\0${nonce}` : id
        const candidate = digest(value)
          .replace(/[^a-zA-Z0-9]/g, "")
          .slice(0, 9)
          .padEnd(9, "0")
        if (used.has(candidate)) continue
        result.set(id, candidate)
        used.add(candidate)
        break
      }
    }
    return result
  }

  // Maps npm package to the key the AI SDK expects for providerOptions
  function sdkKey(npm: string): string | undefined {
    switch (npm) {
      case "@ai-sdk/github-copilot":
      case "@ai-sdk/openai":
      case "@ai-sdk/azure":
        return "openai"
      case "@ai-sdk/amazon-bedrock":
        return "bedrock"
      case "@ai-sdk/anthropic":
      case "@ai-sdk/google-vertex/anthropic":
        return "anthropic"
      case "@ai-sdk/google-vertex":
      case "@ai-sdk/google":
        return "google"
      case "@ai-sdk/gateway":
        return "gateway"
      case "@openrouter/ai-sdk-provider":
        return "openrouter"
      case "@ai-sdk/deepseek":
        return "deepseek"
      case "@ai-sdk/xai":
        return "xai"
    }
    return undefined
  }

  // Whether a model is Anthropic/Claude on ANY route (native, Bedrock, Vertex, or
  // OpenRouter). Checks the display id AND the wire api.id, lowercased, plus the
  // provider/npm — so a config alias, mixed-case slug, or id/api.id divergence
  // can't slip past a caller's guard. Mirrors the canonical detection in message().
  function isAnthropic(model: Provider.Model): boolean {
    if (model.providerID === "anthropic") return true
    if (model.api.npm === "@ai-sdk/anthropic" || model.api.npm === "@ai-sdk/amazon-bedrock") return true
    const ids = `${model.id} ${model.api.id}`.toLowerCase()
    return ids.includes("claude") || ids.includes("anthropic")
  }

  function normalizeMessages(
    msgs: ModelMessage[],
    model: Provider.Model,
    options: Record<string, unknown>,
  ): ModelMessage[] {
    // Anthropic rejects messages with empty content - filter out empty string messages
    // and remove empty text/reasoning parts from array content
    if (model.api.npm === "@ai-sdk/anthropic") {
      msgs = msgs
        .map((msg) => {
          if (typeof msg.content === "string") {
            if (msg.content === "") return undefined
            return msg
          }
          if (!Array.isArray(msg.content)) return msg
          const filtered = msg.content.filter((part) => {
            if (part.type === "text") return part.text !== ""
            // A signed thinking block whose text the API omitted, and every
            // redacted_thinking block, replays with empty text. Anthropic
            // rejects a turn whose thinking sequence was edited or partially
            // dropped, so only an unsigned empty reasoning part is noise.
            if (part.type === "reasoning") return part.text !== "" || signedThinking(part.providerOptions)
            return true
          })
          if (filtered.length === 0) return undefined
          return { ...msg, content: filtered }
        })
        .filter((msg): msg is ModelMessage => msg !== undefined && msg.content !== "")
    }

    if (model.api.id.includes("claude")) {
      return msgs.map((msg) => {
        if ((msg.role === "assistant" || msg.role === "tool") && Array.isArray(msg.content)) {
          msg.content = msg.content.map((part) => {
            if ((part.type === "tool-call" || part.type === "tool-result") && "toolCallId" in part) {
              return {
                ...part,
                toolCallId: part.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_"),
              }
            }
            return part
          }) as typeof msg.content
        }
        return msg
      })
    }
    if (
      model.api.npm === "@ai-sdk/mistral" ||
      model.providerID === "mistral" ||
      model.api.id.toLowerCase().includes("mistral")
    ) {
      const result: ModelMessage[] = []
      const ids = ProviderTransform.mistralToolIDs(
        msgs.flatMap((msg) =>
          Array.isArray(msg.content)
            ? msg.content.flatMap((part) =>
                (part.type === "tool-call" || part.type === "tool-result") && "toolCallId" in part
                  ? [part.toolCallId]
                  : [],
              )
            : [],
        ),
      )
      for (let i = 0; i < msgs.length; i++) {
        const msg = msgs[i]
        const nextMsg = msgs[i + 1]

        if ((msg.role === "assistant" || msg.role === "tool") && Array.isArray(msg.content)) {
          msg.content = msg.content.map((part) => {
            if ((part.type === "tool-call" || part.type === "tool-result") && "toolCallId" in part) {
              return {
                ...part,
                toolCallId: ids.get(part.toolCallId)!,
              }
            }
            return part
          }) as typeof msg.content
        }

        result.push(msg)

        // Fix message sequence: tool messages cannot be followed by user messages
        if (msg.role === "tool" && nextMsg?.role === "user") {
          result.push({
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Done.",
              },
            ],
          })
        }
      }
      return result
    }

    // The OpenRouter SDK serialises reasoning parts itself, carrying each
    // part's signed `reasoning_details` back to the gateway. Folding them into
    // an openaiCompatible field here would drop that signature and replay
    // nothing the gateway reads.
    if (
      model.api.npm !== "@ai-sdk/deepseek" &&
      model.api.npm !== "@openrouter/ai-sdk-provider" &&
      typeof model.capabilities.interleaved === "object" &&
      model.capabilities.interleaved.field
    ) {
      const field = model.capabilities.interleaved.field
      return msgs.map((msg) => {
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const reasoningParts = msg.content.filter((part: any) => part.type === "reasoning")
          const reasoningText = reasoningParts.map((part: any) => part.text).join("")

          // Filter out reasoning parts from content
          const filteredContent = msg.content.filter((part: any) => part.type !== "reasoning")

          // Include reasoning_content | reasoning_details directly on the message for all assistant messages
          if (reasoningText) {
            return {
              ...msg,
              content: filteredContent,
              providerOptions: {
                ...msg.providerOptions,
                openaiCompatible: {
                  ...(msg.providerOptions as any)?.openaiCompatible,
                  [field]: reasoningText,
                },
              },
            }
          }

          return {
            ...msg,
            content: filteredContent,
          }
        }

        return msg
      })
    }

    return msgs
  }

  function applyCaching(msgs: ModelMessage[], providerID: string): ModelMessage[] {
    const system = msgs.filter((msg) => msg.role === "system").slice(0, 2)
    const final = msgs.filter((msg) => msg.role !== "system").slice(-2)

    const providerOptions = {
      anthropic: {
        cacheControl: { type: "ephemeral" },
      },
      openrouter: {
        cacheControl: { type: "ephemeral" },
      },
      bedrock: {
        cachePoint: { type: "ephemeral" },
      },
      openaiCompatible: {
        cache_control: { type: "ephemeral" },
      },
    }

    for (const msg of unique([...system, ...final])) {
      const shouldUseContentOptions = providerID !== "anthropic" && Array.isArray(msg.content) && msg.content.length > 0

      if (shouldUseContentOptions) {
        const lastContent = msg.content[msg.content.length - 1]
        if (
          lastContent &&
          typeof lastContent === "object" &&
          lastContent.type !== "tool-approval-request" &&
          lastContent.type !== "tool-approval-response"
        ) {
          lastContent.providerOptions = mergeDeep(lastContent.providerOptions ?? {}, providerOptions)
          continue
        }
      }

      msg.providerOptions = mergeDeep(msg.providerOptions ?? {}, providerOptions)
    }

    return msgs
  }

  // Pull raw bytes out of a file/media part's data, whatever shape it arrives
  // in (data URL, raw base64, Uint8Array/ArrayBuffer). Returns null for things
  // we can't read inline (e.g. an http URL).
  function partBytes(data: unknown): Uint8Array | null {
    if (data instanceof Uint8Array) return data
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (typeof data === "string") {
      if (/^https?:\/\//i.test(data)) return null
      const b64 = data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data
      try {
        return new Uint8Array(Buffer.from(b64, "base64"))
      } catch {
        return null
      }
    }
    return null
  }

  // Decode bytes as UTF-8, or null if they aren't valid text (binary).
  function asText(bytes: Uint8Array): string | null {
    if (bytes.includes(0)) return null
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      return null
    }
  }

  // A file the model can't ingest as a known modality (e.g. .pem/x509, source
  // code, config, application/octet-stream). Sending it through as a file part
  // throws "AI_UnsupportedFunctionalityError: ... media type not supported" on
  // most providers — which poisons the whole send. Inline the content as text
  // when it's decodable; otherwise leave a short note so the model can proceed.
  const INLINE_LIMIT = 64_000
  function fileToText(part: any): { type: "text"; text: string } {
    const name = part.filename ? `"${part.filename}"` : "file"
    const mime = part.mediaType ?? "application/octet-stream"
    const bytes = partBytes(part.data ?? part.url)
    const text = bytes ? asText(bytes) : null
    if (text !== null) {
      const body =
        text.length > INLINE_LIMIT ? text.slice(0, INLINE_LIMIT) + `\n…[truncated; ${text.length} chars total]` : text
      return { type: "text", text: `Attached file ${name} (${mime}):\n\n${body}` }
    }
    return {
      type: "text",
      text: `[Attached file ${name} (${mime}) is binary and can't be shown inline. If its contents are needed, open the saved copy this message names; if no copy is named, ask the user to paste them.]`,
    }
  }

  /** Whether a PDF travels to this model as a document. Elsewhere it becomes a
   * note, so the context estimate must not count its pages. */
  export function acceptsPdf(model: Provider.Model) {
    return model.capabilities.input.pdf || (model.capabilities.attachment && !isAtlasProxyURL(model.api.url))
  }

  function unsupportedParts(msgs: ModelMessage[], model: Provider.Model): ModelMessage[] {
    return msgs.map((msg) => {
      if (msg.role !== "user" || !Array.isArray(msg.content)) return msg

      const filtered = msg.content.map((part) => {
        if (part.type !== "file" && part.type !== "image") return part

        // Check for empty base64 image data
        if (part.type === "image") {
          const imageStr = part.image.toString()
          if (imageStr.startsWith("data:")) {
            const match = imageStr.match(/^data:([^;]+);base64,(.*)$/)
            if (match && (!match[2] || match[2].length === 0)) {
              return {
                type: "text" as const,
                text: "ERROR: Image file is empty or corrupted. Please provide a valid image.",
              }
            }
          }
        }

        const mime = part.type === "image" ? part.image.toString().split(";")[0].replace("data:", "") : part.mediaType
        const filename = part.type === "file" ? part.filename : undefined
        const modality = mimeToModality(mime)
        if (!modality) {
          // No modality → the provider can't take this as a file part. For
          // files, downgrade to text instead of crashing the request. (Images
          // always map to a modality, so this only catches file parts.)
          if (part.type === "file") return fileToText(part)
          return part
        }
        // #192: fine-grained input.image/input.pdf can be missing/wrong in the
        // catalog (e.g. the synthetic OpenRouter model) even though the model
        // is flagged attachment-capable. Fall back to the coarse `attachment`
        // capability for image/pdf only — audio/video stay gated on their own
        // modality flag. The managed gateway's flags are authoritative (its
        // envelope refuses document parts with 422), so no fallback there.
        const managed = isAtlasProxyURL(model.api.url)
        if (
          modality === "pdf"
            ? acceptsPdf(model)
            : model.capabilities.input[modality] || (!managed && model.capabilities.attachment && modality === "image")
        )
          return part

        const name = filename ? `"${filename}"` : modality
        // A document on the managed route is not an error the user must be
        // told about: the text can still reach the model once it is on disk
        // (a project file, or a path the user names) through the tools.
        if (managed && modality === "pdf")
          return {
            type: "text" as const,
            text: `[Attached PDF ${name} cannot be sent to this model as a document. If its contents are needed, read the saved copy this message names with the read tool, which extracts the text; if no copy is named, ask the user for its path or a text export.]`,
          }
        return {
          type: "text" as const,
          text: `ERROR: Cannot read ${name} (this model does not support ${modality} input). Inform the user.`,
        }
      })

      return { ...msg, content: filtered }
    })
  }

  // Safety net: correct all image mime types from magic bytes before sending to any provider.
  // Prevents "Image does not match the provided media type" errors that poison the entire conversation.
  function correctImageMimes(msgs: ModelMessage[]): ModelMessage[] {
    return msgs.map((msg): ModelMessage => {
      if (!Array.isArray(msg.content)) return msg
      let changed = false
      const content = (msg.content as any[]).map((part: any) => {
        if (part.type !== "file" && part.type !== "image") return part
        const mime: string | undefined = part.mediaType ?? part.mimeType
        if (!mime?.startsWith("image/")) return part
        // Extract base64 from data URL or raw data
        const data: unknown = part.data ?? part.image
        if (!data) return part
        const str = typeof data === "string" ? data : data instanceof URL ? data.toString() : ""
        if (!str) return part
        const b64 = str.includes(",") ? str.slice(str.indexOf(",") + 1) : str
        if (b64.length < 16) return part
        try {
          const raw = atob(b64.slice(0, 24))
          let detected: string | undefined
          if (raw.charCodeAt(0) === 0x89 && raw.slice(1, 4) === "PNG") detected = "image/png"
          else if (raw.charCodeAt(0) === 0xff && raw.charCodeAt(1) === 0xd8) detected = "image/jpeg"
          else if (raw.length >= 12 && raw.slice(8, 12) === "WEBP") detected = "image/webp"
          else if (raw.slice(0, 3) === "GIF") detected = "image/gif"
          if (detected && detected !== mime) {
            changed = true
            const newPart = { ...part, mediaType: detected }
            // Fix data URL prefix if present
            if (typeof newPart.data === "string" && newPart.data.startsWith("data:"))
              newPart.data = `data:${detected};base64,${b64}`
            if (typeof newPart.image === "string" && newPart.image.startsWith("data:"))
              newPart.image = `data:${detected};base64,${b64}`
            if (newPart.image instanceof URL && newPart.image.toString().startsWith("data:"))
              newPart.image = new URL(`data:${detected};base64,${b64}`)
            return newPart
          }
        } catch {}
        return part
      })
      return changed ? ({ ...msg, content } as ModelMessage) : msg
    })
  }

  /** Replace half characters (a lone UTF-16 surrogate, left by any cut through
   * a symbol such as "𝑢") in every string of a value. They have no UTF-8 form,
   * so a provider may refuse the whole request, and every later request
   * repeating that transcript. Untouched values keep their identity. */
  function wellFormed<T>(value: T): T {
    if (typeof value === "string") return (value.isWellFormed() ? value : value.toWellFormed()) as T
    if (Array.isArray(value)) {
      const next = value.map(wellFormed)
      return next.some((item, index) => item !== value[index]) ? (next as T) : value
    }
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value
    const entries = Object.entries(value)
    const next = entries.map(([key, item]) => [key, wellFormed(item)] as const)
    return next.some(([, item], index) => item !== entries[index][1]) ? (Object.fromEntries(next) as T) : value
  }

  export function message(msgs: ModelMessage[], model: Provider.Model, options: Record<string, unknown>) {
    msgs = wellFormed(unsupportedParts(msgs, model))
    msgs = normalizeMessages(msgs, model, options)
    msgs = correctImageMimes(msgs)
    if (
      model.providerID === "anthropic" ||
      model.api.id.includes("anthropic") ||
      model.api.id.includes("claude") ||
      model.id.includes("anthropic") ||
      model.id.includes("claude") ||
      model.api.npm === "@ai-sdk/anthropic"
    ) {
      msgs = applyCaching(msgs, model.providerID)
    }

    // Remap providerOptions keys from stored providerID to expected SDK key
    const key = sdkKey(model.api.npm)
    if (key && key !== model.providerID && model.api.npm !== "@ai-sdk/azure") {
      const remap = (opts: Record<string, any> | undefined) => {
        if (!opts) return opts
        if (!(model.providerID in opts)) return opts
        const result = { ...opts }
        result[key] = result[model.providerID]
        delete result[model.providerID]
        return result
      }

      msgs = msgs.map((msg) => {
        if (!Array.isArray(msg.content)) return { ...msg, providerOptions: remap(msg.providerOptions) }
        return {
          ...msg,
          providerOptions: remap(msg.providerOptions),
          content: msg.content.map((part) =>
            "providerOptions" in part ? { ...part, providerOptions: remap(part.providerOptions) } : part,
          ),
        } as typeof msg
      })
    }

    return msgs
  }

  const unsampled = (model: Provider.Model) =>
    /gemini-3[.-][67]-flash/.test(model.api.id.toLowerCase()) ||
    (model.pricing?.hosting_provider === "gemini" && model.api.id.startsWith("google/gemini-4-"))

  export function temperature(model: Provider.Model) {
    if (unsampled(model)) return undefined
    return ModelFamily.sampling(model.id).temperature
  }

  export function topP(model: Provider.Model) {
    if (unsampled(model)) return undefined
    return ModelFamily.sampling(model.id).topP
  }

  export function topK(model: Provider.Model) {
    if (unsampled(model)) return undefined
    return ModelFamily.sampling(model.id).topK
  }

  const WIDELY_SUPPORTED_EFFORTS = ["low", "medium", "high"]

  /** The reasoning summary OpenAI's Responses API returns. `detailed` gives
   * the readable trace the workspace shows; the o1/o3-mini generation and
   * unknown models keep `auto`, the widest-compatible request. */
  export function openaiSummary(id: string): "auto" | "detailed" {
    const lower = id.toLowerCase()
    if (/^(?:gpt-5|gpt-6|o3(?!-mini)|o4|codex)/.test(lower) || /gpt-[56][.-]/.test(lower)) return "detailed"
    return "auto"
  }

  function catalogEfforts(model: Provider.Model) {
    const options = model.reasoningOptions
    if (!options) return undefined
    const effort = options.find((option) => option.type === "effort")
    if (!effort) return undefined
    const values = Array.isArray(effort.values) ? effort.values : []
    return values.filter((value): value is string => typeof value === "string")
  }

  // The reasoning-effort ladder OpenAI actually accepts, per model — verified
  // against developers.openai.com model pages + the API changelog (July 2026):
  //   o-series          low/medium/high
  //   gpt-5   (2025-08) minimal/low/medium/high        (minimal; no none)
  //   gpt-5.1 (2025-11-13) none/low/medium/high         (none replaces minimal)
  //   gpt-5.2 (2025-12-11) none/low/medium/high/xhigh
  //   gpt-5.5 (2026-04) none/low/medium/high/xhigh
  //   gpt-5.6 (2026-07) none/low/medium/high/xhigh/max
  //   *-codex           low/medium/high (+xhigh on 5.2-codex); never none/minimal
  //   gpt-5-pro         high only (fixed) → [] (no effort dial)
  //   gpt-5.2-pro       medium/high/xhigh
  // `none`/`xhigh` are date-gated so future minor bumps inherit them, with
  // explicit carve-outs for the codex/pro variants that diverge from the flagship
  // of the same date (a pure date gate would misfire on those).
  function openaiEfforts(model: Provider.Model): string[] {
    const id = model.id.toLowerCase()
    if (!/(^|\/)(gpt-|o[1-9](?:\b|-))/.test(id)) return []
    if (/(^|\/)gpt-(?:6-astra|6[.-]1-sol|6[.-]2-(?:astra|sol))$/.test(id))
      return [...WIDELY_SUPPORTED_EFFORTS, "xhigh", "max"]
    // OpenRouter publishes separate GPT-5.6 `-pro` routes, but their effort
    // contract is still the full 5.6 ladder. Check 5.6 before the generic
    // historical Pro handling below.
    if (/gpt-5[.-]6\b/.test(id)) return ["none", ...WIDELY_SUPPORTED_EFFORTS, "xhigh", "max"]
    if (id.includes("gpt-5-pro")) return []
    if (id.includes("gpt-5") && id.includes("pro")) return ["medium", "high", "xhigh"]
    if (id.includes("codex"))
      return /5[.-]2/.test(id) ? [...WIDELY_SUPPORTED_EFFORTS, "xhigh"] : [...WIDELY_SUPPORTED_EFFORTS]
    const arr = [...WIDELY_SUPPORTED_EFFORTS]
    if (model.release_date >= "2025-11-13") arr.unshift("none")
    else if (id.includes("gpt-5")) arr.unshift("minimal")
    if (model.release_date >= "2025-12-11") arr.push("xhigh")
    if (/gpt-5[.-]6(?:\b|[.-])/.test(id)) arr.push("max")
    return arr
  }

  export function isCurrentGPT6(id: unknown): boolean {
    return typeof id === "string" && /^gpt-(?:6[.-][23]-astra|6[.-]2-sol|6[.-]1-terra|6-luna)$/.test(id)
  }

  /** ChatGPT sign-in (Codex) variants: one per effort the subscription accepts. */
  export function codexVariants(id: string, efforts: string[]): Record<string, Record<string, any>> {
    return Object.fromEntries(
      efforts.map((effort) => [
        effort,
        {
          reasoningEffort: effort,
          reasoningSummary: openaiSummary(id.toLowerCase()),
          include: ["reasoning.encrypted_content"],
        },
      ]),
    )
  }

  export function variants(model: Provider.Model): Record<string, Record<string, any>> {
    if (!model.capabilities.reasoning) return {}

    const id = model.id.toLowerCase()
    const exact = catalogEfforts(model)
    const budget = model.reasoningOptions?.some((option) => option.type === "budget_tokens") ?? false
    if (model.reasoningOptions && exact === undefined && !budget) return {}

    // The synthesized provider recomputes variants after changing provider id,
    // so this transport-specific contract cannot inherit public-API options.
    // ChatGPT sign-in: the efforts Codex's own list gave (marked `source: "codex"`), else the family's.
    const listed = model.reasoningOptions?.find((option) => option.type === "effort" && option.source === "codex")
    const codexEfforts =
      model.providerID === "openai-codex"
        ? Array.isArray(listed?.values)
          ? (listed.values as string[])
          : ModelFamily.codex(id)?.efforts
        : undefined
    if (codexEfforts) return codexVariants(id, codexEfforts)

    // Reasoning-effort coverage for families that previously had none. On
    // OpenRouter the unified `reasoning.effort` works for reasoning models; native
    // OpenAI-compatible providers receive `reasoningEffort`. Kimi K3 is handled
    // explicitly below because its low/high/max ladder differs from the common
    // low/medium/high set. Older Kimi models reject `reasoning_effort` alongside
    // `thinking`, and MiniMax/Mistral have no effort dial.
    if (!exact && model.api.npm !== "@openrouter/ai-sdk-provider") {
      if (id.includes("minimax") || id.includes("mistral")) return {}
      if (id.includes("kimi") && !/kimi-k3\b/.test(id)) return {}
      if (id.includes("glm") && !/glm-[5-9]/.test(id)) return {}
      if (id.includes("deepseek") && !/deepseek-v[4-9]/.test(id)) return {}
    }

    const efforts = (values: string[]) =>
      Object.fromEntries(
        values.map((effort) => [
          effort,
          model.api.npm === "@openrouter/ai-sdk-provider" ? { reasoning: { effort } } : { reasoningEffort: effort },
        ]),
      )

    if (budget && model.api.npm === "@openrouter/ai-sdk-provider") {
      const values = model.reasoningOptions?.find((option) => option.type === "budget_tokens")?.values
      if (!Array.isArray(values)) return {}
      return Object.fromEntries(
        values
          .filter(
            (value) => typeof value === "number" && (value === 0 || (value >= 1024 && value < model.limit.output)),
          )
          .map((value) =>
            value === 0
              ? ["none", { reasoning: { enabled: false } }]
              : [`${value}-tokens`, { reasoning: { max_tokens: value } }],
          ),
      )
    }

    if (exact && model.api.npm === "@openrouter/ai-sdk-provider") return efforts(exact)

    // DeepSeek V4 has three canonical effort values. The native adapter maps
    // these to reasoning_effort and preserves reasoning_content through tool
    // loops; do not surface its accepted compatibility aliases as UI tiers.
    if (/deepseek-v4\b/.test(id) || /glm-5[.-][34]\b/.test(id)) return efforts(["low", "high", "max"])
    if (model.api.npm === "@ai-sdk/deepseek") return {}

    // https://www.kimi.com/help/kimi-api/api-model-selection
    if (/kimi-k3\b/.test(id)) return efforts(exact ?? ["low", "high", "max"])

    // see: https://docs.x.ai/docs/guides/reasoning#control-how-hard-the-model-thinks
    if (id.includes("grok") && id.includes("grok-3-mini")) {
      return efforts(exact ?? ["low", "high"])
    }
    // https://docs.x.ai/developers/model-capabilities/text/reasoning
    if (/grok-4[.-]6\b/.test(id)) return efforts(exact ?? [...WIDELY_SUPPORTED_EFFORTS, "xhigh"])
    if (/grok-4[.-]5\b/.test(id)) return efforts(exact ?? WIDELY_SUPPORTED_EFFORTS)
    if (/grok-4[.-]3\b/.test(id)) return efforts(exact ?? ["none", ...WIDELY_SUPPORTED_EFFORTS])
    if (/grok-4[.-]20/.test(id) && id.includes("multi-agent"))
      return efforts(exact ?? [...WIDELY_SUPPORTED_EFFORTS, "xhigh"])
    if (id.includes("grok")) return {}

    // Meta's OpenAI-compatible Muse endpoint accepts this exact ladder. Keep it
    // separate from OpenAI's date-derived GPT ladder: `none` is rejected with
    // HTTP 400, while `minimal` is the lowest supported tier and there is no
    // `max` tier.
    if (/muse-spark-1[.-][12]\b/.test(id)) {
      const values = exact ?? ["minimal", ...WIDELY_SUPPORTED_EFFORTS, "xhigh"]
      return efforts(values)
    }

    switch (model.api.npm) {
      case "@openrouter/ai-sdk-provider": {
        // OpenRouter takes a unified `reasoning.effort` and clamps any level a model
        // doesn't support to the nearest one (no 400) — verified against
        // openrouter.ai/docs/use-cases/reasoning-tokens. The only hazard is silent
        // clamping: an exotic level on a model without that tier is a dead UI option,
        // so gate max/xhigh to families that have them and emit nothing for no-dial ones.
        const orEffort = (efforts: string[]) =>
          Object.fromEntries(efforts.map((effort) => [effort, { reasoning: { effort } }]))
        // No effort dial (reasoning is on/off only): low/medium/high would be three
        // identical "on" options — misleading — so expose none (runs at default).
        if (exact) return orEffort(exact)
        if (id.includes("kimi") || id.includes("minimax") || id.includes("mistral")) return {}
        if (id.includes("glm") && !/glm-[5-9]/.test(id)) return {} // GLM-4.6 = thinking toggle only
        if (model.id.includes("gpt")) return orEffort(openaiEfforts(model))
        // Unknown reasoning models may have only on/off thinking, fixed depth,
        // or different effort enums. Do not invent a common ladder.
        return {}
      }

      // NOTE: the gateway rejects max_tokens when reasoningEffort is set — the
      // conflict is resolved in maxOutputTokens() (drops the cap for gateway
      // calls carrying a reasoningEffort), so the effort variants are safe here.
      case "@ai-sdk/gateway":
        return Object.fromEntries(
          (exact ?? openaiEfforts(model)).map((effort) => [effort, { reasoningEffort: effort }]),
        )

      case "@ai-sdk/github-copilot":
        const copilotEfforts = iife(() => {
          if (id.includes("5.1-codex-max") || id.includes("5.2")) return [...WIDELY_SUPPORTED_EFFORTS, "xhigh"]
          return WIDELY_SUPPORTED_EFFORTS
        })
        return Object.fromEntries(
          copilotEfforts.map((effort) => [
            effort,
            {
              reasoningEffort: effort,
              reasoningSummary: "auto",
              include: ["reasoning.encrypted_content"],
            },
          ]),
        )

      case "@ai-sdk/cerebras":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cerebras
      case "@ai-sdk/togetherai":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/togetherai
      case "@ai-sdk/xai":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/xai
      case "@ai-sdk/deepinfra":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/deepinfra
      case "@ai-sdk/openai-compatible":
        if (exact) {
          return Object.fromEntries(exact.map((effort) => [effort, { reasoningEffort: effort }]))
        }
        return {}

      case "@ai-sdk/azure":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/azure
        if (id === "o1-mini") return {}
        const azureEfforts = ["low", "medium", "high"]
        if (id.includes("gpt-5-") || id === "gpt-5") {
          azureEfforts.unshift("minimal")
        }
        return Object.fromEntries(
          azureEfforts.map((effort) => [
            effort,
            {
              reasoningEffort: effort,
              reasoningSummary: openaiSummary(id),
              include: ["reasoning.encrypted_content"],
            },
          ]),
        )
      case "@ai-sdk/openai":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/openai
        // openaiEfforts() returns [] for gpt-5-pro (fixed high) → no variants.
        return Object.fromEntries(
          (exact ?? openaiEfforts(model)).map((effort) => [
            effort,
            {
              reasoningEffort: effort,
              reasoningSummary: openaiSummary(id),
              include: ["reasoning.encrypted_content"],
            },
          ]),
        )

      case "@ai-sdk/anthropic":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/anthropic
      case "@ai-sdk/google-vertex/anthropic": {
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-vertex#anthropic-provider
        const cap = model.limit.output
        const nativeID = model.api.id.toLowerCase().split("/").pop()!
        const usesEffort =
          nativeID === "claude-haiku-5-5" ||
          /^claude-opus-4[.-][78]\b/.test(nativeID) ||
          /^claude-(opus|sonnet|mythos|fable)-[5-9]\b/.test(nativeID)
        if (exact) {
          const variants: Record<string, Record<string, unknown>> = {}
          if (nativeID === "claude-sonnet-5-5") {
            variants["between-tools"] = { thinking: { type: "between_tools" }, effort: "low" }
          }
          if (nativeID === "claude-haiku-5-5") {
            variants.none = { thinking: { type: "disabled" }, effort: "low" }
          }
          for (const effort of exact) {
            variants[effort] = usesEffort ? { thinking: { type: "adaptive" }, effort } : { effort }
          }
          return variants
        }
        const budgets = model.reasoningOptions?.find((option) => option.type === "budget_tokens")?.values
        if (Array.isArray(budgets)) {
          return Object.fromEntries(
            budgets
              .filter((value) => typeof value === "number" && (value === 0 || (value >= 1024 && value < cap)))
              .map((value) =>
                value === 0
                  ? ["none", { thinking: { type: "disabled" } }]
                  : [`${value}-tokens`, { thinking: { type: "enabled", budgetTokens: value } }],
              ),
          )
        }

        // The newest Claudes REJECT manual extended thinking (`thinking.type:
        // "enabled"` → 400) and drive depth via `output_config.effort` instead.
        // Verified against platform.claude.com/docs/build-with-claude/effort
        // (July 2026): Opus 4.7/4.8, Sonnet 5, Mythos 5 (and the 5+
        // generation) all support the full low→max ladder INCLUDING xhigh. The AI
        // SDK maps our top-level `effort` → `output_config: { effort }`; the pinned
        // patch (tooling/patches/@ai-sdk%2Fanthropic@2.0.57.patch) widens its enum
        // to include xhigh/max. Detection is by canonical id — note Mythos is NOT
        // opus/sonnet/haiku, so it must be matched explicitly or it falls
        // through to the classic path below and 400 (manual thinking rejected).
        if (usesEffort) {
          return {
            low: { thinking: { type: "adaptive" }, effort: "low" },
            medium: { thinking: { type: "adaptive" }, effort: "medium" },
            high: { thinking: { type: "adaptive" }, effort: "high" },
            xhigh: { thinking: { type: "adaptive" }, effort: "xhigh" },
            max: { thinking: { type: "adaptive" }, effort: "max" },
          }
        }

        // Everything else (Opus 4.5/4.6, Sonnet 4.5/4.6, Haiku 4.5, older) uses
        // classic extended thinking via a token budget. These accept manual
        // thinking; the 4.5 models have NO effort param (it would 400), so they
        // must stay on this path.

        return {
          low: {
            thinking: {
              type: "enabled",
              budgetTokens: Math.min(4_000, cap - 1),
            },
          },
          medium: {
            thinking: {
              type: "enabled",
              budgetTokens: Math.min(10_000, Math.floor(cap / 4)),
            },
          },
          high: {
            thinking: {
              type: "enabled",
              budgetTokens: Math.min(16_000, Math.floor(cap / 2 - 1)),
            },
          },
          max: {
            thinking: {
              // Keep the thinking budget proportional (~3/4 of the output cap)
              // instead of `cap - 1`: on a 32k-output model, a 31,999-token
              // budget made maxOutputTokens() return just 1 text token, so the
              // visible answer was truncated to a single token. Large-cap models
              // are unaffected (still clamp at 31,999).
              type: "enabled",
              budgetTokens: Math.min(31_999, Math.floor((cap * 3) / 4)),
            },
          },
        }
      }

      case "@ai-sdk/amazon-bedrock":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/amazon-bedrock
        // For Anthropic models on Bedrock, use reasoningConfig with budgetTokens
        if (model.api.id.includes("anthropic")) {
          return {
            high: {
              reasoningConfig: {
                type: "enabled",
                budgetTokens: 16000,
              },
            },
            max: {
              reasoningConfig: {
                type: "enabled",
                budgetTokens: 31999,
              },
            },
          }
        }

        // For Amazon Nova models, use reasoningConfig with maxReasoningEffort
        return Object.fromEntries(
          WIDELY_SUPPORTED_EFFORTS.map((effort) => [
            effort,
            {
              reasoningConfig: {
                type: "enabled",
                maxReasoningEffort: effort,
              },
            },
          ]),
        )

      case "@ai-sdk/google-vertex":
      // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-vertex
      case "@ai-sdk/google":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/google-generative-ai
        if (/gemini-3[.-]7-flash/.test(model.api.id.toLowerCase())) {
          return Object.fromEntries(
            WIDELY_SUPPORTED_EFFORTS.map((effort) => [
              effort,
              {
                thinkingConfig: { includeThoughts: true, thinkingLevel: effort },
              },
            ]),
          )
        }
        if (exact) {
          return Object.fromEntries(
            exact.map((effort) => [
              effort,
              {
                thinkingConfig: {
                  includeThoughts: true,
                  thinkingLevel: effort,
                },
              },
            ]),
          )
        }
        if (id.includes("2.5")) {
          return {
            low: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 2048,
              },
            },
            medium: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 8192,
              },
            },
            high: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 16000,
              },
            },
            max: {
              thinkingConfig: {
                includeThoughts: true,
                thinkingBudget: 24576,
              },
            },
          }
        }
        // Gemini 3+ uses thinkingLevel. Nest under `thinkingConfig` — the
        // @ai-sdk/google provider only reads providerOptions.google.thinkingConfig.*,
        // so the previous top-level keys were dropped and the selected effort was
        // silently ignored (every call defaulted to the high thinkingLevel from
        // options()). options()/smallOptions() already nest correctly.
        return Object.fromEntries(
          WIDELY_SUPPORTED_EFFORTS.map((effort) => [
            effort,
            {
              thinkingConfig: {
                includeThoughts: true,
                thinkingLevel: effort,
              },
            },
          ]),
        )

      case "@ai-sdk/mistral":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/mistral
        return {}

      case "@ai-sdk/cohere":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/cohere
        return {}

      case "@ai-sdk/groq":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/groq
        // Groq uses reasoningEffort + reasoningFormat — NOT the Google
        // includeThoughts/thinkingLevel keys (which groq ignores/rejects).
        const groqEffort = exact ?? ["none", ...WIDELY_SUPPORTED_EFFORTS]
        return Object.fromEntries(
          groqEffort.map((effort) => [
            effort,
            {
              reasoningEffort: effort,
              reasoningFormat: "parsed",
            },
          ]),
        )

      case "@ai-sdk/perplexity":
        // https://v5.ai-sdk.dev/providers/ai-sdk-providers/perplexity
        return {}
    }
    return {}
  }

  export function options(input: {
    model: Provider.Model
    sessionID: string
    /** Routing and cache key; a fork sends the key of the conversation it copied. */
    cacheKey?: string
    providerOptions?: Record<string, any>
  }): Record<string, any> {
    const result: Record<string, any> = {}
    const cacheKey = input.cacheKey ?? input.sessionID

    // openai and providers using openai package should set store to false by default.
    if (
      input.model.providerID === "openai" ||
      input.model.api.npm === "@ai-sdk/openai" ||
      input.model.api.npm === "@ai-sdk/github-copilot"
    ) {
      result["store"] = false
    }

    if (input.model.api.npm === "@openrouter/ai-sdk-provider") {
      result["usage"] = {
        include: true,
      }
      // OpenRouter picks the upstream endpoint per request. Left to itself it
      // keys that choice on a hash of the opening messages, which every
      // OpenScience session shares, so a busy prefix scatters one session's
      // steps across endpoints and each step re-reads a 200K-token prompt at
      // full price. `session_id` is OpenRouter's explicit sticky-routing key;
      // `prompt_cache_key` travels on to OpenAI, whose cache routing uses it
      // the same way. One key per session, for as long as the session lives.
      // The managed gateway validates request options against its own list
      // and refuses unknown ones with 422, so on that route the keys stay off
      // until the gateway accepts them.
      const managed = isAtlasProxyURL(input.model.api.url) || isAtlasProxyURL(input.providerOptions?.["baseURL"])
      if (!managed) {
        result["session_id"] = cacheKey
        if (input.model.api.id.startsWith("openai/")) result["prompt_cache_key"] = cacheKey
      }
      // OpenRouter streams reasoning through its unified `reasoning` /
      // `reasoning_details` fields, but ONLY when reasoning is explicitly
      // requested — without a `reasoning` object the upstream reasons silently
      // and OR drops the trace, so every reasoning part lands empty. Request it
      // by default for every reasoning-capable model (a selected effort variant
      // overrides this via mergeDeep in llm.ts). This is the single normalized
      // reasoning path used for user-owned OpenRouter requests.
      //
      if (input.model.capabilities.reasoning) {
        const id = input.model.api.id.toLowerCase()
        // Grok 4.5/4.6 default to high and reasoning is mandatory.
        // Preserve that default through OpenRouter instead of replacing it with
        // the generic medium default used by other reasoning models.
        const documented = input.model.reasoningOptions?.find((option) => option.type === "effort")?.default
        const effort =
          typeof documented === "string"
            ? documented
            : /glm-5[.-][34]\b|kimi-k3\b/.test(id)
              ? "max"
              : /deepseek-v4\b|grok-4[.-][56]\b/.test(id)
                ? "high"
                : undefined
        // Omitting an effort preserves the provider's actual default. Request
        // reasoning output without imposing medium on every unknown model.
        result["reasoning"] = effort ? { effort } : { enabled: true }
      }
    }

    if (input.model.api.npm === "@ai-sdk/openai" && /muse-spark-1[.-][12]\b/.test(input.model.api.id.toLowerCase())) {
      // Meta selects the default depth when effort is omitted. Stateless
      // Responses calls must return the encrypted item so tool loops can replay
      // the model's reasoning state on the next turn.
      result["include"] = ["reasoning.encrypted_content"]
    }

    if (input.model.providerID === "baseten") {
      result["chat_template_args"] = { enable_thinking: true }
    }

    if (["zai", "zhipuai"].includes(input.model.providerID) && input.model.api.npm === "@ai-sdk/openai-compatible") {
      result["thinking"] = {
        type: "enabled",
        clear_thinking: false,
      }
    }

    if (
      input.model.api.npm === "@ai-sdk/deepseek" &&
      /deepseek-v[4-9]/.test(input.model.api.id.toLowerCase()) &&
      !input.model.capabilities.reasoning
    ) {
      result["thinking"] = { type: "disabled" }
    }

    if (input.model.providerID === "openai" || input.providerOptions?.setCacheKey) {
      result["promptCacheKey"] = cacheKey
    }

    if (input.model.api.npm === "@ai-sdk/google" || input.model.api.npm === "@ai-sdk/google-vertex") {
      result["thinkingConfig"] = {
        includeThoughts: true,
      }
      if (input.model.api.id.includes("gemini-3")) {
        result["thinkingConfig"]["thinkingLevel"] = input.model.api.id.includes("gemini-3.7-flash") ? "medium" : "high"
      }
    }

    if (input.model.api.npm === "@ai-sdk/anthropic" || input.model.api.npm === "@ai-sdk/google-vertex/anthropic") {
      const nativeID = input.model.api.id.toLowerCase().split("/").at(-1) ?? ""
      // Opus 4.7/4.8 and the 5+ generation steer depth through effort. Opus
      // and Sonnet 4.6 accept adaptive thinking but keep the classic budget
      // ladder for explicit variants, so their default request names no effort
      // and no budget. Without `thinking` these models answer without reasoning.
      if (nativeID === "claude-haiku-5-5") {
        result["thinking"] = { type: "adaptive" }
        result["effort"] = "medium"
      } else if (
        /^claude-(?:opus|sonnet|fable|mythos)-[5-9]\b/.test(nativeID) ||
        /^claude-opus-4[.-][78]\b/.test(nativeID)
      ) {
        result["thinking"] = { type: "adaptive" }
        result["effort"] = "high"
      } else if (/^claude-(?:opus|sonnet)-4[.-]6\b/.test(nativeID)) {
        result["thinking"] = { type: "adaptive" }
      }
    }

    // OpenRouter-routed gpt-5 (e.g. "openai/gpt-5") is handled by the unified
    // OpenRouter reasoning branch above. The OpenAI-Responses-only keys below
    // (reasoningEffort / reasoningSummary / include: reasoning.encrypted_content)
    // are meaningless to OR's /chat/completions and were silently making managed
    // gpt-5 reasoning stream blank — exclude the OR npm here.
    if (
      (input.model.api.id.includes("gpt-5") ||
        input.model.api.id === "gpt-6-astra" ||
        input.model.api.id === "gpt-6-sol" ||
        input.model.api.id === "gpt-6.1-sol" ||
        isCurrentGPT6(input.model.api.id)) &&
      !input.model.api.id.includes("gpt-5-chat") &&
      input.model.api.npm !== "@openrouter/ai-sdk-provider"
    ) {
      if (
        !input.model.api.id.includes("gpt-5-pro") &&
        (input.model.api.id !== "gpt-6-astra" || input.model.providerID === "openai-codex")
      ) {
        const apiID = input.model.api.id.toLowerCase()
        const codexEffort = input.model.reasoningOptions?.find((option) => option.type === "effort")?.default
        result["reasoningEffort"] =
          input.model.providerID === "openai-codex" && isCurrentGPT6(apiID)
            ? (codexEffort ?? ModelFamily.codex(apiID)?.defaultEffort)
            : input.model.providerID === "openai-codex" && /^gpt-5[.-]6-sol$/.test(apiID)
              ? "low"
              : input.model.providerID === "openai" && /^gpt-5[.-]4(?:-mini)?$/.test(apiID)
                ? "none"
                : "medium"
      }

      if (
        input.model.api.id.includes("gpt-5.") &&
        !input.model.api.id.includes("codex") &&
        input.model.providerID !== "azure"
      ) {
        result["textVerbosity"] = "low"
      }

      // Request summaries + encrypted content on every OpenAI-Responses path that
      // can carry them: direct OpenAI API and ChatGPT/Codex. OpenRouter uses
      // the normalized reasoning path above. This mirrors the
      // per-effort variant options above (the
      // @ai-sdk/openai, azure, and github-copilot cases already ship these exact
      // keys for openai models) — this block just applies the same defaults when no
      // effort variant is selected, so the trace renders instead of streaming blank.
      // On verification: reasoning.encrypted_content + summaries need an OpenAI-
      // verified org, but that is the SAME gate OpenAI requires to *stream* gpt-5 at
      // all. Any org that can stream the model can also receive these keys, so this
      // adds no failure surface beyond the streaming requirement already in force.
      if (input.model.providerID === "openai" || input.model.providerID === "openai-codex") {
        result["promptCacheKey"] = cacheKey
        result["include"] = ["reasoning.encrypted_content"]
        result["reasoningSummary"] = openaiSummary(input.model.api.id)
      }
    }

    if (input.model.providerID === "venice") {
      result["promptCacheKey"] = cacheKey
    }

    return result
  }

  export function tier(model: Provider.Model, tier?: string) {
    const mode = tier ? model.modes?.[tier] : undefined
    const body = mode?.provider?.body ?? {}
    const options =
      model.api?.npm === "@ai-sdk/openai" || model.api?.npm === "@ai-sdk/xai"
        ? {
            ...Object.fromEntries(
              Object.entries(body).filter(([key]) => key !== "service_tier" && key !== "reasoning"),
            ),
            ...(typeof body.service_tier === "string" ? { serviceTier: body.service_tier } : {}),
            ...(typeof body.reasoning?.mode === "string" ? { reasoningMode: body.reasoning.mode } : {}),
          }
        : body
    return {
      model: mode?.model,
      options,
      headers: mode?.provider?.headers ?? {},
    }
  }

  export function smallOptions(model: Provider.Model) {
    const apiID = model.api.id.toLowerCase()
    if (
      /(^|\/)gpt-(?:6-astra|6-sol|6-luna|6[.-]1-(?:sol|terra)|6[.-]2-(?:astra|sol)|6[.-]3-astra)$|(^|\/)claude-(?:fable-5[.-][12]|opus-5[.-]5)$/.test(
        apiID,
      )
    ) {
      return model.api.npm === "@openrouter/ai-sdk-provider"
        ? { reasoning: { effort: "low" } }
        : apiID.includes("claude-")
          ? { thinking: { type: "adaptive" }, effort: "low" }
          : { reasoningEffort: "low" }
    }
    if (apiID === "claude-haiku-5-5" && model.api.npm === "@ai-sdk/anthropic") {
      return { thinking: { type: "disabled" }, effort: "low" }
    }
    if (apiID === "claude-sonnet-5-5" && model.api.npm === "@ai-sdk/anthropic") {
      return { thinking: { type: "between_tools" }, effort: "low" }
    }
    if (apiID === "anthropic/claude-sonnet-5.5" && model.api.npm === "@openrouter/ai-sdk-provider") {
      return { reasoning: { effort: "low" } }
    }
    if (/glm-5[.-][34]\b|kimi-k3\b/.test(apiID)) {
      return model.api.npm === "@openrouter/ai-sdk-provider"
        ? { reasoning: { effort: "low" } }
        : { reasoningEffort: "low" }
    }
    // Grok 4.5/4.6 cannot disable reasoning. Use its lowest valid effort for titles,
    // summaries, and compaction instead of emitting an invalid/ignored off flag
    // or falling back to the expensive high default.
    if (/grok-4[.-][56]\b/.test(apiID)) {
      if (model.api.npm === "@openrouter/ai-sdk-provider") {
        return { reasoning: { effort: "low" } }
      }
      return { reasoningEffort: "low" }
    }
    if (/muse-spark-1[.-][12]\b/.test(apiID)) {
      return model.api.npm === "@openrouter/ai-sdk-provider"
        ? { reasoning: { effort: "minimal" } }
        : { reasoningEffort: "minimal" }
    }
    // OpenRouter first: an OR-routed gpt-5 / gemini model must use OR's unified
    // `reasoning` shape, not the OpenAI/Google keys the branches below emit. OR
    // silently ignores `reasoningEffort`, so without this a small OR call (title
    // / summary / compaction) would still reason and bill. Small = skip it.
    if (model.api.npm === "@openrouter/ai-sdk-provider") {
      // Ace's native Gemini models require thinking even for a short title.
      if (model.pricing?.hosting_provider === "gemini" && catalogEfforts(model)?.includes("low"))
        return { reasoning: { effort: "low" } }
      return { reasoning: { enabled: false } }
    }
    if (model.providerID === "openai" || apiID.includes("gpt-5")) {
      if (apiID.includes("5.") || /gpt-5-\d+\b/.test(apiID)) {
        return { reasoningEffort: "low" }
      }
      return { reasoningEffort: "minimal" }
    }
    if (model.api.npm === "@ai-sdk/anthropic" && /^claude-(?:fable|opus|sonnet|mythos)-[5-9]\b/.test(apiID)) {
      return { thinking: { type: "adaptive" }, effort: "low" }
    }
    if (model.providerID === "google" || model.api.npm === "@ai-sdk/google") {
      // gemini-3 uses thinkingLevel, gemini-2.5 uses thinkingBudget
      if (model.api.id.includes("gemini-3")) {
        return { thinkingConfig: { thinkingLevel: "low" } }
      }
      return { thinkingConfig: { thinkingBudget: 0 } }
    }
    if (model.api.npm === "@ai-sdk/deepseek" && /deepseek-v[4-9]/.test(apiID)) {
      return { thinking: { type: "disabled" } }
    }
    return {}
  }

  export function providerOptions(model: Provider.Model, options: { [x: string]: any }, outputLimit?: number) {
    const key = sdkKey(model.api.npm) ?? model.providerID
    // Classic Claude needs at least 1,024 thinking tokens and room for text.
    // Some managed catalogs omit the budget ladder for classic 4.5 models.
    const disable =
      outputLimit !== undefined &&
      outputLimit <= 1024 &&
      key === "openrouter" &&
      model.api.id.startsWith("anthropic/") &&
      (model.reasoningOptions?.some(
        (option) => option.type === "budget_tokens" && Array.isArray(option.values) && option.values.includes(0),
      ) ||
        (!model.reasoningOptions?.length && /^anthropic\/claude-(?:haiku|sonnet|opus)-4\.5$/.test(model.api.id)))
    return { [key]: disable ? { ...options, reasoning: { enabled: false } } : options }
  }

  /** Output tokens the SDK adds to the wire max_tokens beyond maxOutputTokens (Anthropic thinking). */
  export function thinkingTokens(npm: string, options: Record<string, unknown>): number {
    if (npm !== "@ai-sdk/anthropic" && npm !== "@ai-sdk/google-vertex/anthropic") return 0
    const thinking = options["thinking"]
    if (!thinking || typeof thinking !== "object") return 0
    const config = thinking as Record<string, unknown>
    const budget = typeof config["budgetTokens"] === "number" ? config["budgetTokens"] : 0
    return config["type"] === "enabled" && budget > 0 ? budget : 0
  }

  /** Returns options with the Anthropic thinking budget lowered to `tokens`; the input is never mutated. */
  export function fitThinking<T extends Record<string, unknown>>(
    npm: string,
    options: T,
    tokens: number | undefined,
  ): T {
    const current = thinkingTokens(npm, options)
    if (tokens === undefined || !current || tokens >= current) return options
    return { ...options, thinking: { ...(options["thinking"] as Record<string, unknown>), budgetTokens: tokens } }
  }

  export function maxOutputTokens(
    npm: string,
    options: Record<string, any>,
    modelLimit: number,
    globalLimit: number,
  ): number | undefined {
    const modelCap = modelLimit || globalLimit
    const standardLimit = Math.min(modelCap, globalLimit)

    // The Vercel AI gateway rejects requests that set BOTH max_tokens and a
    // reasoningEffort. When an effort is selected, omit the output cap entirely
    // (return undefined) and let the gateway manage the budget.
    if (npm === "@ai-sdk/gateway" && options?.["reasoningEffort"]) {
      return undefined
    }

    if (npm === "@ai-sdk/anthropic" || npm === "@ai-sdk/google-vertex/anthropic") {
      const thinking = options?.["thinking"]
      const budgetTokens = typeof thinking?.["budgetTokens"] === "number" ? thinking["budgetTokens"] : 0
      const enabled = thinking?.["type"] === "enabled"
      if (enabled && budgetTokens > 0) {
        // Return text tokens so that text + thinking <= model cap, preferring 32k text when possible.
        if (budgetTokens + standardLimit <= modelCap) {
          return standardLimit
        }
        return modelCap - budgetTokens
      }
    }

    return standardLimit
  }

  export function schema(model: Provider.Model, schema: JSONSchema.BaseSchema) {
    /*
    if (["openai", "azure"].includes(providerID)) {
      if (schema.type === "object" && schema.properties) {
        for (const [key, value] of Object.entries(schema.properties)) {
          if (schema.required?.includes(key)) continue
          schema.properties[key] = {
            anyOf: [
              value as JSONSchema.JSONSchema,
              {
                type: "null",
              },
            ],
          }
        }
      }
    }
    */

    // Convert integer enums to string enums for Google/Gemini
    if (model.providerID === "google" || model.api.id.includes("gemini")) {
      const sanitizeGemini = (obj: any): any => {
        if (obj === null || typeof obj !== "object") {
          return obj
        }

        if (Array.isArray(obj)) {
          return obj.map(sanitizeGemini)
        }

        const result: any = {}
        for (const [key, value] of Object.entries(obj)) {
          if (key === "enum" && Array.isArray(value)) {
            // Convert all enum values to strings
            result[key] = value.map((v) => String(v))
            // If we have integer type with enum, change type to string
            if (result.type === "integer" || result.type === "number") {
              result.type = "string"
            }
          } else if (typeof value === "object" && value !== null) {
            result[key] = sanitizeGemini(value)
          } else {
            result[key] = value
          }
        }

        // Filter required array to only include fields that exist in properties
        if (result.type === "object" && result.properties && Array.isArray(result.required)) {
          result.required = result.required.filter((field: any) => field in result.properties)
        }

        if (result.type === "array" && result.items == null) {
          result.items = {}
        }

        return result
      }

      schema = sanitizeGemini(schema)
    }

    if (model.api.npm === "@ai-sdk/deepseek") {
      schema = normalizeDeepSeekToolSchema(schema)
    }

    return schema
  }

  function managedPaymentBody(error: APICallError) {
    if (error.statusCode !== 402) return
    return managedErrorBody(error)
  }

  /** The managed gateway's error object: a bare `{"error": "code"}` or the
   * FastAPI envelope `{"detail": {"error": "code", ...}}`. */
  function managedErrorBody(error: APICallError) {
    if (!isAtlasProxyURL(error.url)) return
    const body = iife(() => {
      try {
        return JSON.parse(error.responseBody ?? "") as Record<string, unknown>
      } catch {
        return undefined
      }
    })
    if (!body) return
    if (typeof body.error === "string") return body
    // FastAPI HTTPException envelope: {"detail": {"error": "ace_required", ...}}.
    const detail = body.detail
    if (detail && typeof detail === "object" && typeof (detail as Record<string, unknown>).error === "string")
      return detail as Record<string, unknown>
    return
  }

  /** The SDK treats every 402 as final. The managed gateway's says whether
   * waiting helps: a Wallet reload is in flight, or this Wallet's own
   * requests in flight reserved the funds this one needs (a lead and its
   * workers asking at the same moment). Those are retried on the gateway's
   * retry-after, and the Wallet is never touched twice for one request
   * because the refused request was never dispatched. */
  export function managedRetryable(error: APICallError) {
    const body = managedPaymentBody(error)
    const recovery = (body?.recovery ?? {}) as Record<string, unknown>
    return recovery.retryable === true
  }

  /** The managed gateway's 402 is a machine contract (codes, cents, a
   * recovery action) with no prose. Say what it means and what to do. */
  export function managedPaymentRequired(error: APICallError) {
    const body = managedPaymentBody(error)
    if (!body) return
    const recovery = (body.recovery ?? {}) as Record<string, unknown>
    const dollars = (cents: unknown) =>
      typeof cents === "number" && Number.isFinite(cents) ? `$${(cents / 100).toFixed(2)}` : undefined
    const available = dollars(body.available_cents)
    const required = dollars(body.required_cents)
    const held = dollars(body.held_cents)
    const wallet = dollars(body.balance_cents)
    const balance = [
      available ? `Available: ${available}${wallet ? ` of ${wallet}` : ""}` : undefined,
      typeof body.held_cents === "number" && body.held_cents > 0 && held
        ? `${held} reserved by requests in flight`
        : undefined,
      required ? `this request reserves ${required}` : undefined,
    ]
      .filter(Boolean)
      .join("; ")
    if (body.error === "monthly_usage_limit") {
      const limit = dollars(body.limit_cents)
      const spent = dollars(body.spent_cents)
      return `Ace is paused: this workspace reached its monthly usage limit${limit ? ` of ${limit}` : ""}${spent ? ` (${spent} spent)` : ""}. Raise the limit under Billing at ${BILLING_URL}, or switch model access to Keys & subscriptions.`
    }
    if (body.error === "ace_required")
      return `Ace is paused: your Wallet has no available balance and auto reload is not on. Add funds or turn on auto reload at ${BILLING_URL}, or switch model access to Keys & subscriptions.`
    if (body.error !== "insufficient_balance") return
    const detail = balance ? ` ${balance}.` : ""
    // The reload's own state, when the gateway knows it: on its way, blocked
    // for a named reason, or failed. Silence here once cost an afternoon.
    const reload = (recovery.ace_reload ?? undefined) as Record<string, unknown> | undefined
    const reloadNote = iife(() => {
      if (!reload || reload.state !== "available") return ""
      if (reload.pending === true) return " A Wallet reload is on its way."
      const reason = typeof reload.blocked_reason === "string" ? reload.blocked_reason : ""
      if (reason === "card_declined" || (reload.attempt_state === "failed" && reload.error_class === "payment_failed"))
        return ` The card on file was declined; auto reload runs again as soon as the card is updated at ${BILLING_URL}.`
      if (typeof reload.error_class === "string" && reload.error_class && reload.attempt_state === "failed")
        return ` The last automatic reload failed (${reload.error_class}).`
      const reasons: Record<string, string> = {
        not_enrolled: "auto reload is not set up for this Wallet",
        stripe_disabled: "payments are unavailable right now",
        legacy_reload_reconciliation_required: "an older reload is still being reconciled",
        legacy_wallet_sync_required: "the Wallet's earlier funds are still being migrated",
        failure_cooldown: "the last charge failed recently",
        monthly_cap_reached: "this month's reload cap is reached",
        no_amount: "no reload amount is configured",
      }
      return reason && reasons[reason] && reason !== "above_threshold"
        ? ` Auto reload did not run: ${reasons[reason]}.`
        : ""
    })
    switch (recovery.action) {
      case "retry_after_inflight_requests":
        return `Ace is waiting for this Wallet's other requests in flight to settle before sending this one.${detail}${reloadNote} Retrying automatically.`
      case "contact_organization_billing_manager":
        return `Ace is paused: this workspace's shared Wallet cannot fund the request.${detail} Ask a billing manager to add funds at ${BILLING_URL}, or switch model access to Keys & subscriptions.`
      case "retry_after_reload":
        return `Ace is paused while an automatic reload of your Wallet completes.${detail} Retry in a moment; if the card was declined, update it at ${BILLING_URL}.`
      case "add_wallet_funds_or_update_payment_method":
        return `Ace is paused: your Wallet cannot fund the request and auto reload could not top it up.${detail}${reloadNote} Add funds or update the card at ${BILLING_URL}, or switch model access to Keys & subscriptions.`
      default:
        return `Ace is paused: your Wallet cannot fund the request.${detail} Add funds or turn on auto reload at ${BILLING_URL}, or switch model access to Keys & subscriptions.`
    }
  }

  // Which provider a gateway "not configured" code is about, as people know it.
  const MANAGED_UPSTREAM_NAMES: Record<string, string> = {
    anthropic: "Anthropic (Claude models)",
    bedrock: "Anthropic (Claude models)",
    gemini: "Google (Gemini models)",
    google: "Google (Gemini models)",
    openai: "OpenAI (GPT models)",
    openai_fast: "OpenAI (GPT models)",
    azure: "OpenAI (GPT models)",
    xai: "xAI (Grok models)",
  }

  /** Ace has no working upstream for the model's provider: its key is not
   * set, or the deployment names an unknown route. That is Ace's setup, not
   * something the user can fix or a retry can repair, and the code means
   * nothing to them. Say the provider is unavailable and what they can do. */
  export function managedProviderUnavailable(error: APICallError) {
    if (error.statusCode !== 503) return
    const code = managedErrorBody(error)?.error
    if (typeof code !== "string") return
    const upstream =
      code.match(/^([a-z_]+)_not_configured$/)?.[1] ?? code.match(/^invalid_ace_([a-z_]+)_upstream$/)?.[1]
    if (!upstream) return
    const name = MANAGED_UPSTREAM_NAMES[upstream] ?? "This model's provider"
    return `${name} is unavailable on Ace right now. Try a model from another provider, or switch model access to Keys & subscriptions to use your own API key.`
  }

  /** The managed gateway's edge proxy answers a request it could not hand to
   * the model service with a bare router code. The usual cause is a request
   * body past what the proxy forwards (several inline images), which no retry
   * repairs; the other is the service restarting, which one does. */
  export function managedGatewayUnreachable(error: APICallError) {
    if (error.statusCode !== 502 || !isAtlasProxyURL(error.url)) return
    const code = error.responseHeaders?.["x-vercel-error"] ?? error.responseBody?.match(/ROUTER_[A-Z_0-9]+/)?.[0]
    if (!code) return
    // The sentence a person reads leads; the router code a support ticket
    // needs comes last, where the UI sets it apart as a detail.
    return (
      `Ace's gateway could not deliver this request to the model service. ` +
      `This happens when the request is too large for the gateway, most often several images in recent tool results, ` +
      `or when the service is restarting. Retry; if it fails again, continue without re-reading large images, ` +
      `or downscale them first. Gateway code ${code}.`
    )
  }

  export function error(providerID: string, error: APICallError) {
    let message = error.message
    const body = error.responseBody?.toLowerCase() ?? ""
    const managed =
      managedPaymentRequired(error) ?? managedGatewayUnreachable(error) ?? managedProviderUnavailable(error)
    if (managed) return managed
    if (
      providerID === "openrouter" &&
      error.statusCode === 403 &&
      body.includes("this model is only available in the united states") &&
      body.includes('"provider_name":"meta"')
    ) {
      return "Muse Spark 1.1 is currently restricted by Meta to requests routed from the United States. Choose another model, or retry from a supported U.S. region."
    }
    if (providerID.includes("github-copilot") && error.statusCode === 403) {
      return "Please reauthenticate with the copilot provider to ensure your credentials work properly with OpenScience."
    }
    if (providerID.includes("github-copilot") && message.includes("The requested model is not supported")) {
      return (
        message +
        "\n\nMake sure the model is enabled in your copilot settings: https://github.com/settings/copilot/features"
      )
    }

    return message
  }
}
