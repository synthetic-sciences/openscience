import { hasModelSuccessor, modelCatalogID } from "@synsci/util/model-successors"

export type ModelKey = { providerID: string; modelID: string }
export type ModelProviderDisplay = { id: string; name: string }

const OPENROUTER_VENDOR_DISPLAY: Record<string, ModelProviderDisplay> = {
  anthropic: { id: "anthropic", name: "Anthropic" },
  openai: { id: "openai", name: "OpenAI" },
  google: { id: "google", name: "Google" },
  gemini: { id: "google", name: "Google" },
  "x-ai": { id: "xai", name: "xAI" },
  xai: { id: "xai", name: "xAI" },
  meta: { id: "meta", name: "Meta" },
  "meta-llama": { id: "llama", name: "Meta Llama" },
  deepseek: { id: "deepseek", name: "DeepSeek" },
  moonshotai: { id: "moonshotai", name: "Moonshot AI" },
  "z-ai": { id: "zai", name: "Z.AI" },
  zhipuai: { id: "zhipuai", name: "Zhipu AI" },
  zai: { id: "zai", name: "Z.AI" },
  mistralai: { id: "mistral", name: "Mistral" },
  qwen: { id: "openrouter", name: "Qwen" },
  minimax: { id: "minimax", name: "MiniMax" },
  nvidia: { id: "nvidia", name: "NVIDIA" },
}

const OPENROUTER_PROVIDER_PREFIX: Record<string, string> = {
  gemini: "google",
  google: "google",
  xai: "x-ai",
  meta: "meta",
  zai: "z-ai",
  zhipuai: "z-ai",
}

const ANTHROPIC_DASHED_VERSION = /^(claude-(?:opus|sonnet|haiku|fable)-\d+)-(\d+)(?:-\d{8})?$/
const GLM_PROVIDER_ALIASES = new Set(["zai", "opencode-go", "zai-coding-plan", "zhipuai-coding-plan"])

/** Ordered product roster for the composer. Missing entries are presentation-
 * only placeholders; this list never fabricates a callable provider route. */
export type ComposerModel = { key: string; label: string; provider: string; previous?: readonly string[] }

export const COMPOSER_MODEL_ROSTER: readonly ComposerModel[] = [
  {
    key: "openai/gpt-6-3-astra",
    label: "6.3 Astra",
    provider: "openai",
    previous: ["openai/gpt-6.2-astra", "openai/gpt-6-astra"],
  },
  {
    key: "openai/gpt-6-2-sol",
    label: "6.2 Sol",
    provider: "openai",
    previous: ["openai/gpt-6.1-sol", "openai/gpt-6-sol", "openai/gpt-5.6-sol"],
  },
  { key: "openai/gpt-6-1-terra", label: "6.1 Terra", provider: "openai", previous: ["openai/gpt-5.6-terra"] },
  { key: "openai/gpt-6-luna", label: "6 Luna", provider: "openai", previous: ["openai/gpt-5.6-luna"] },
  { key: "anthropic/claude-opus-5-5", label: "Opus 5.5", provider: "anthropic" },
  {
    key: "anthropic/claude-fable-5-2",
    label: "Fable 5.2",
    provider: "anthropic",
    previous: ["anthropic/claude-fable-5.1", "anthropic/claude-fable-5"],
  },
  {
    key: "anthropic/claude-sonnet-5-5",
    label: "Sonnet 5.5",
    provider: "anthropic",
    previous: ["anthropic/claude-sonnet-5"],
  },
  {
    key: "anthropic/claude-haiku-5-5",
    label: "Haiku 5.5",
    provider: "anthropic",
    previous: ["anthropic/claude-haiku-4.5"],
  },
  {
    key: "google/gemini-4-carbon",
    label: "Gemini 4 Carbon",
    provider: "google",
    previous: ["google/gemini-3.1-pro-preview"],
  },
  { key: "google/gemini-4-neon", label: "Gemini 4 Neon", provider: "google", previous: ["google/gemini-4-argon"] },
  {
    key: "google/gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    provider: "google",
    previous: ["google/gemini-3.8-flash"],
  },
  {
    key: "moonshotai/kimi-k3-1-pro",
    label: "Kimi K3.1 Pro",
    provider: "moonshotai",
    previous: ["moonshotai/kimi-k3", "moonshotai/kimi-k2.7-code"],
  },
  { key: "zai/glm-5-4", label: "GLM 5.4", provider: "zai", previous: ["z-ai/glm-5.3"] },
  { key: "qwen/qwen4-max", label: "Qwen4 Max", provider: "qwen", previous: ["qwen/qwen3.8-max"] },
  {
    key: "deepseek/deepseek-v4-1-flash-1214",
    label: "DeepSeek V4.1 Flash",
    provider: "deepseek",
    previous: ["deepseek/deepseek-v4.1-flash"],
  },
  { key: "xai/grok-4-7", label: "Grok 4.7", provider: "xai" },
]

type ConnectedModel = { id: string; provider: { id: string; source?: string } }

/** Wallet and ChatGPT roll out upgrades by account. Keep the newest model
 * the selected account actually offers until its successor arrives. */
export function composerModelRoster(
  models: readonly ConnectedModel[],
  billing?: "managed" | "byok" | null,
): readonly ComposerModel[] {
  const wallet = models.filter((model) => model.provider.id === "openrouter" && model.provider.source === "managed")
  const routes = billing === "managed" && wallet.length ? wallet : models
  const connected = new Set(routes.map((model) => logicalModelKey(model.provider.id, model.id)))
  const limited = new Set(
    routes
      .filter(
        (model) => model.provider.id === "openai-codex" || (billing !== "byok" && model.provider.source === "managed"),
      )
      .map((model) => modelCatalogID(model.provider.id, model.id)),
  )
  return COMPOSER_MODEL_ROSTER.map((slot) => {
    if (connected.has(slot.key)) return slot
    const previous = slot.previous?.find((id) => limited.has(id))
    if (!previous) return slot
    return {
      key: logicalModelKey("openrouter", previous),
      label: modelDisplayName(previous, "openrouter", previous),
      provider: slot.provider,
    }
  })
}

// Manage Models remains the one-time place for changing composer visibility.
// Keep the release's broader frontier defaults intact; the composer roster
// above only controls ordering and passive unavailable placeholders.
export const FRONTIER_MODELS: ReadonlySet<string> = new Set([
  "openai/gpt-6-3-astra",
  "openai/gpt-6-1-terra",
  "openai/gpt-6-2-sol",
  "openai/gpt-6-sol-pro",
  "openai/gpt-6-luna",
  "openai/gpt-6-luna-pro",
  "openai/gpt-5-6-sol-pro",
  "openai/gpt-5-6-terra-pro",
  "openai/gpt-5-6-luna-pro",
  "openai-codex/gpt-5-4",
  "openai-codex/gpt-5-5",
  "xai/grok-4-5",
  "xai/grok-4-6",
  "xai/grok-4-7",
  "xai/grok-4-20-multi-agent",
  "meta/muse-spark-1-1",
  "meta/muse-spark-1-2",
  "meta/muse-spark-1-3",
  "openai/gpt-5-5",
  "openai/gpt-5-5-pro",
  "openai/gpt-5-5-mini",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-opus-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-fable-5-2",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-opus-4-8",
  "google/gemini-4-carbon",
  "google/gemini-4-neon",
  "google/gemini-4-hydrogen",
  "google/gemini-3-6-flash",
  "google/gemini-3-7-flash",
  "google/gemini-3-8-flash",
  "google/gemini-3-1-pro-preview",
  "zai/glm-5-2",
  "zai/glm-5-4",
  "zai/glm-5-3-flash",
  "qwen/qwen4-max",
  "qwen/qwen3-8-max",
  "qwen/qwen3-8-flash",
  "minimax/minimax-m3",
  "nvidia/nemotron-3-ultra-550b-a55b",
  "moonshotai/kimi-k2-7-code",
  "moonshotai/kimi-k3-1-pro",
  "xiaomi/mimo-v2-6-pro",
  "deepseek/deepseek-v4-pro",
  "deepseek/deepseek-v4-pro-0813",
  "deepseek/deepseek-v4-flash",
  "deepseek/deepseek-v4-1-flash",
  "deepseek/deepseek-v4-1-flash-1214",
])

function openrouterModelAlias(providerID: string, modelID: string): ModelKey | undefined {
  if (providerID === "openrouter") return undefined
  const vendor = OPENROUTER_PROVIDER_PREFIX[providerID] ?? providerID
  const base = modelID.replace(/^~/, "")
  if (!vendor || !base) return undefined
  const normalized = vendor === "anthropic" ? base.replace(ANTHROPIC_DASHED_VERSION, "$1.$2") : base
  const alias = providerID === "openai" && base === "gpt-5.6" ? "gpt-5.6-sol" : normalized
  return { providerID: "openrouter", modelID: `${vendor}/${alias}` }
}

function superseded(model: ModelKey) {
  return hasModelSuccessor(model.providerID, model.modelID)
}

export function routableModelKey(model: ModelKey, hasModel: (model: ModelKey) => boolean): ModelKey {
  if (hasModel(model) || superseded(model)) return model
  const alias = openrouterModelAlias(model.providerID, model.modelID)
  if (alias && hasModel(alias)) return alias
  return model
}

/** A missing retired preference needs a new choice. Falling through to another
 * preference or default could silently move the next request onto the Wallet. */
export function restoreModelChoice(
  candidates: readonly (ModelKey | undefined)[],
  hasModel: (model: ModelKey) => boolean,
  fallback: () => ModelKey | undefined,
): ModelKey | undefined {
  for (const model of candidates) {
    if (!model) continue
    const resolved = routableModelKey(model, hasModel)
    if (hasModel(resolved)) return resolved
    if (superseded(model)) return undefined
  }
  return fallback()
}

export function displayProviderForModel(provider: ModelProviderDisplay, modelID: string): ModelProviderDisplay {
  if (provider.id === "xai-subscription") return { id: "xai", name: "xAI" }
  if (provider.id === "openai-codex") return { id: "openai", name: "OpenAI" }
  if (GLM_PROVIDER_ALIASES.has(provider.id) && /^glm[-.]/i.test(modelID)) return { id: "zai", name: "Z.AI" }
  if (provider.id !== "openrouter") return provider
  const [vendor] = modelID.replace(/^~/, "").split("/")
  return OPENROUTER_VENDOR_DISPLAY[vendor?.toLowerCase() ?? ""] ?? provider
}

export type InferenceSource = "managed" | "byok" | "chatgpt" | "grok"

/** Factual access route for a connected provider; ambiguous routes stay unlabeled. */
export function inferenceSource(input: {
  providerID: string
  credential: "env" | "config" | "custom" | "api" | "workspace" | "managed"
  billing?: "managed" | "byok" | null
}): InferenceSource | undefined {
  if (input.providerID === "xai-subscription") return "grok"
  if (input.providerID === "openai-codex") return "chatgpt"
  if (input.providerID === "openrouter" && input.credential === "managed") return "managed"
  if (input.credential === "api" || input.credential === "workspace") return "byok"
  if (input.providerID === "openrouter") return input.billing === "byok" ? "byok" : undefined
  if (input.credential === "env" || input.credential === "config") return "byok"
  return undefined
}

export function inferenceSourceLabel(source: InferenceSource | undefined, fallback = "Provider") {
  if (source === "managed") return "Ace"
  if (source === "byok") return "BYOK"
  if (source === "grok") return "Grok subscription"
  if (source === "chatgpt") return "ChatGPT"
  return fallback
}

const LOCAL_RUNTIMES: ReadonlySet<string> = new Set(["ollama", "lmstudio", "llamacpp", "vllm", "jan"])

/** The server withholds a provider's base URL, so the client knows a self-hosted runtime only by its id. */
export function isLocalProvider(providerID: string): boolean {
  return LOCAL_RUNTIMES.has(providerID) || providerID.startsWith("local-") || providerID.startsWith("ssh-")
}

export type ModelFunding = "Wallet" | "Your key" | "Subscription" | "Local"

/** What a request on this exact route is charged to, in the words Model access uses. A route whose credential
 * cannot be told apart from here (a cloud profile, an ambient gateway key) stays unlabeled rather than guessed. */
export function modelFunding(input: Parameters<typeof inferenceSource>[0]): ModelFunding | undefined {
  if (isLocalProvider(input.providerID)) return "Local"
  if (input.providerID.startsWith("github-copilot")) return "Subscription"
  const source = inferenceSource(input)
  if (source === "managed") return "Wallet"
  if (source === "chatgpt" || source === "grok") return "Subscription"
  if (source === "byok") return "Your key"
  return undefined
}

/** Token counts read the way the header pill reads them: `272K`, `1.05M`. */
export function modelContext(limit: number): string {
  if (limit >= 1_000_000) {
    const value = limit / 1_000_000
    const rounded = Number(value.toFixed(2))
    return `${rounded.toLocaleString()}M`
  }
  if (limit >= 1_000) return `${Math.round(limit / 1_000).toLocaleString()}K`
  return limit.toLocaleString()
}

export function modelSummary(input: { reasoning: boolean; context: number; provider: string }): string {
  return `${input.reasoning ? "Reasoning" : "General"} · ${modelContext(input.context)} context · ${input.provider}`
}

/** Stable key shared by native ids and OpenRouter vendor/model slugs. */
export function canonicalKey(providerID: string, modelID: string): string {
  let vendor = providerID
  let base = modelID
  const slash = modelID.lastIndexOf("/")
  if (slash >= 0) {
    vendor = modelID.slice(0, slash)
    base = modelID.slice(slash + 1)
  }
  vendor = vendor.replace(/^~/, "").toLowerCase()
  if (GLM_PROVIDER_ALIASES.has(vendor) && /^glm[-.]/i.test(base)) vendor = "zai"
  if (vendor === "z-ai" || vendor === "zhipuai") vendor = "zai"
  if (vendor === "x-ai") vendor = "xai"
  base = base.replace(/^~/, "").toLowerCase().replace(/\./g, "-")
  if (vendor === "anthropic") base = base.replace(/-\d{8}$/, "")
  return `${vendor}/${base}`
}

/**
 * Stable identity for a model in selection surfaces. Authentication remains a
 * route concern: the public OpenAI API and a ChatGPT/Codex subscription can
 * expose the same logical model without becoming duplicate model choices.
 */
export function logicalModelKey(providerID: string, modelID: string): string {
  let key = canonicalKey(providerID, modelID)
  if (key === "openai/gpt-5-6") key = "openai/gpt-5-6-sol"
  if (providerID === "xai-subscription") key = canonicalKey("xai", modelID)
  if (providerID === "openai-codex") key = key.replace(/^openai-codex\//, "openai/")
  return key
}

export const isFrontier = (model: ModelKey) =>
  FRONTIER_MODELS.has(canonicalKey(model.providerID, model.modelID)) ||
  FRONTIER_MODELS.has(logicalModelKey(model.providerID, model.modelID))

/** A separate connection with a newer release should not hide the newest
 * model a user can access on their own subscription or Wallet. */
export function frontierModelKeys(models: readonly ConnectedModel[]) {
  const keys = (routes: readonly ConnectedModel[]) => new Set(composerModelRoster(routes).map((slot) => slot.key))
  const wallet = keys(models.filter((model) => model.provider.source === "managed"))
  const subscription = keys(models.filter((model) => model.provider.id === "openai-codex"))
  return new Set(
    models.flatMap((model) => {
      const providerID = model.provider.id
      const key = logicalModelKey(providerID, model.id)
      if (isFrontier({ providerID, modelID: model.id })) return [key]
      if (model.provider.source === "managed" && wallet.has(key)) return [key]
      if (providerID === "openai-codex" && subscription.has(key)) return [key]
      return []
    }),
  )
}

/** Short labels the composer used for models it no longer pins. A connected
 * key can still expose these routes, and a returning user should recognise
 * them by the name they had. */
const RETIRED_LABELS: Record<string, string> = {
  "openai/gpt-6-1-sol": "6.1 Sol",
  "openai/gpt-6-sol": "6 Sol",
  "openai/gpt-6-astra": "6 Astra",
  "openai/gpt-6-2-astra": "6.2 Astra",
  "zai/glm-5-3": "GLM 5.3",
  "anthropic/claude-fable-5-1": "Fable 5.1",
  "anthropic/claude-sonnet-5": "Sonnet 5",
  "anthropic/claude-haiku-4-5": "Haiku 4.5",
  "google/gemini-3-1-pro-preview": "Gemini 3.1 Pro Preview",
  "google/gemini-4-argon": "Gemini 4 Argon",
  "google/gemini-3-8-flash": "Gemini 3.8 Flash",
  "qwen/qwen3-8-max": "Qwen 3.8 Max",
  "moonshotai/kimi-k3": "Kimi K3",
  "moonshotai/kimi-k2-7-code": "Kimi K2.7 Code",
  "openai/gpt-5-6-sol": "5.6 Sol",
  "openai/gpt-5-6-terra": "5.6 Terra",
  "anthropic/claude-opus-5": "Opus 5",
  "anthropic/claude-fable-5": "Fable 5",
  "deepseek/deepseek-v4-flash": "DeepSeek V4 Flash",
  "deepseek/deepseek-v4-1-flash": "DeepSeek V4.1 Flash",
  "xai/grok-4-6": "Grok 4.6",
}

/** Display name for catalog aliases; exact provider/model ids are untouched. */
export function modelDisplayName(name: string, providerID: string, modelID: string): string {
  const key = logicalModelKey(providerID, modelID)
  const roster = COMPOSER_MODEL_ROSTER.find((model) => model.key === key)
  if (roster) return roster.label
  return RETIRED_LABELS[key] ?? name
}

export type CatalogModel = {
  id: string
  provider: { id: string }
  modes?: Record<string, unknown>
  capabilities?: {
    output?: {
      text?: boolean
      audio?: boolean
      image?: boolean
      video?: boolean
    }
  }
}

export type ModelRouteGroup<T extends CatalogModel> = {
  key: string
  model: T
  routes: T[]
}

const exactRouteKey = (model: ModelKey) => `${model.providerID}/${model.modelID}`

export function modelRouteValue(model: ModelKey): string {
  return exactRouteKey(model)
}

export function parseModelRoute(value: string | undefined): ModelKey | undefined {
  if (!value) return undefined
  const separator = value.indexOf("/")
  if (separator <= 0 || separator === value.length - 1) return undefined
  return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) }
}

/**
 * Resolve a logical-model selection without changing authentication routes.
 * Exact choice wins, then the current provider route, then an unambiguous lone
 * route. Multiple unmatched routes deliberately return undefined so the UI can
 * ask which access route to use.
 */
export function preservedModelRoute<T extends CatalogModel>(routes: readonly T[], current?: ModelKey): T | undefined {
  if (current) {
    const exact = routes.find((route) => route.provider.id === current.providerID && route.id === current.modelID)
    if (exact) return exact
    const sameProvider = routes.find((route) => route.provider.id === current.providerID)
    if (sameProvider) return sameProvider
  }
  return routes.length === 1 ? routes[0] : undefined
}

const managedRoute = (route: CatalogModel) =>
  route.provider.id === "openrouter" || route.provider.id.startsWith("synsci")

/**
 * The exact route that choosing a logical model selects. The route in use keeps its credential, then the
 * configured default does; only then does the Model access mode pick a side, and a ChatGPT subscription comes
 * before the group's first route. A row describes its funding from this same answer, so what it says is what a
 * click does.
 */
export function chosenModelRoute<T extends CatalogModel>(input: {
  choice: ModelRouteGroup<T>
  current?: ModelKey
  configured?: ModelKey
  billing?: "managed" | "byok" | null
}): T {
  const routes = input.choice.routes
  return (
    preservedModelRoute(routes, input.current) ??
    preservedModelRoute(routes, input.configured) ??
    (input.billing === "managed"
      ? routes.find(managedRoute)
      : input.billing === "byok"
        ? routes.find((route) => !managedRoute(route))
        : undefined) ??
    routes.find((route) => route.provider.id === "openai-codex") ??
    input.choice.model
  )
}

/**
 * Collapse equivalent models for presentation while preserving every exact
 * provider/model route. The active route wins, then the most-recent exact
 * route, followed by a deterministic provider/id order. This keeps a user's
 * API-key or ChatGPT choice stable without showing two identical model rows.
 */
export function groupModelRoutes<T extends CatalogModel>(input: {
  models: readonly T[]
  current?: ModelKey
  recent?: readonly ModelKey[]
}): ModelRouteGroup<T>[] {
  const preference = new Map<string, number>()
  const ordered = [input.current, ...(input.recent ?? [])].filter((item): item is ModelKey => Boolean(item))
  for (const [index, item] of ordered.entries()) {
    const key = exactRouteKey(item)
    if (!preference.has(key)) preference.set(key, index)
  }

  const grouped = new Map<string, T[]>()
  for (const model of input.models) {
    const key = logicalModelKey(model.provider.id, model.id)
    grouped.set(key, [...(grouped.get(key) ?? []), model])
  }

  const rank = (model: T) => preference.get(exactRouteKey({ providerID: model.provider.id, modelID: model.id }))
  const fallback = (model: T) => {
    if (model.provider.id === "openai") return 0
    if (model.provider.id === "openai-codex") return 1
    return 2
  }
  const aliasFallback = (model: T) =>
    model.provider.id === "openai" && canonicalKey(model.provider.id, model.id) === "openai/gpt-5-6" ? 1 : 0

  return [...grouped.entries()].map(([key, routes]) => {
    routes.sort((left, right) => {
      const leftRank = rank(left)
      const rightRank = rank(right)
      if (leftRank !== undefined || rightRank !== undefined) {
        if (leftRank === undefined) return 1
        if (rightRank === undefined) return -1
        if (leftRank !== rightRank) return leftRank - rightRank
      }
      return (
        fallback(left) - fallback(right) ||
        left.provider.id.localeCompare(right.provider.id) ||
        aliasFallback(left) - aliasFallback(right) ||
        left.id.localeCompare(right.id)
      )
    })
    // The generic OpenAI GPT-5.6 id and its explicit Sol id are two exact API
    // ids for the same access path. Keep a current/recent generic route intact,
    // but never ask the user to choose between duplicate "OpenAI · API key"
    // rows. Different providers/authentication routes remain separate.
    const access = new Map<string, T>()
    for (const route of routes) {
      if (!access.has(route.provider.id)) access.set(route.provider.id, route)
    }
    const distinct = [...access.values()]
    return { key, model: distinct[0]!, routes: distinct }
  })
}

export function isChatModel(model: CatalogModel): boolean {
  if (/(^|\/)gemini-3-pro-image(?:-preview)?$/i.test(model.id)) return false
  if (/(^|[/._-])(?:text-)?embeddings?([/._-]|$)/i.test(model.id)) return false
  if (/(^|[/._-])embed([/._-]|$)/i.test(model.id)) return false
  const output = model.capabilities?.output
  if (!output) return true
  if (output.text === false) return false
  return !output.audio && !output.image && !output.video
}

export function isUserProviderConnection(input: {
  providerID: string
  source?: "env" | "config" | "custom" | "api" | "workspace" | "managed"
}): boolean {
  // Connected rows are account-backed credentials or keys explicitly saved in
  // this UI. Ambient shell variables and project/config providers can still be
  // used for inference, but they are not integrations and must not masquerade
  // as account state here.
  return input.source === "api" || input.source === "workspace"
}

export function foldedRouteMode(model: ModelKey, target: CatalogModel): string | undefined {
  if (model.providerID !== "openrouter" || target.provider.id !== model.providerID) return undefined
  const match = model.modelID.match(/-(fast)$/)
  if (!match) return undefined
  const mode = match[1]
  const base = model.modelID.slice(0, -match[0].length)
  if (target.id !== base || !target.modes?.[mode]) return undefined
  return mode
}

export function preferredModels<T extends CatalogModel>(models: T[]): T[] {
  const routed = models.filter((model) => {
    if (model.provider.id !== "openrouter") return true
    const match = model.id.match(/-(fast)$/)
    if (!match) return true
    const mode = match[1]
    const base = model.id.slice(0, -match[0].length)
    return !models.some(
      (candidate) => candidate.provider.id === model.provider.id && candidate.id === base && !!candidate.modes?.[mode],
    )
  })

  const result: T[] = []
  const seen = new Map<string, number>()
  const score = (model: T) => {
    // Models.dev sometimes ships both a stable alias and its dated Anthropic
    // snapshot on the same provider. Keep the stable id without collapsing a
    // native, subscription, or managed access route into another provider.
    return /-\d{8}$/.test(model.id) ? 0 : 1
  }

  for (const model of routed) {
    const key = `${model.provider.id}:${canonicalKey(model.provider.id, model.id)}`
    const index = seen.get(key)
    if (index === undefined) {
      seen.set(key, result.length)
      result.push(model)
      continue
    }
    if (score(model) > score(result[index])) result[index] = model
  }
  return result
}

export function preferredModel<T extends CatalogModel>(models: T[], key: ModelKey): T | undefined {
  const exact = (candidate: ModelKey) =>
    models.find((model) => model.provider.id === candidate.providerID && model.id === candidate.modelID)
  const found = exact(key)
  if (found) return found

  if (superseded(key)) return undefined
  const folded = models.find((model) => foldedRouteMode(key, model))
  if (folded) return folded

  const routed = routableModelKey(key, (candidate) => !!exact(candidate))
  const alias = exact(routed)
  if (alias) return alias

  const canonical = canonicalKey(key.providerID, key.modelID)
  return models.find((model) => canonicalKey(model.provider.id, model.id) === canonical)
}

/** The picker's access filter: every model, or only one kind of access. */
export type RouteFilter = "All" | ModelFunding

const ROUTE_FILTER_ORDER: readonly ModelFunding[] = ["Subscription", "Wallet", "Your key", "Local"]

type FundedRoute = CatalogModel & {
  provider: { id: string; source?: Parameters<typeof inferenceSource>[0]["credential"] }
}

const routeFunding = (route: FundedRoute, billing?: "managed" | "byok" | null) =>
  route.provider.source
    ? modelFunding({ providerID: route.provider.id, credential: route.provider.source, billing })
    : isLocalProvider(route.provider.id)
      ? "Local"
      : undefined

/** The kinds of access the connected models use, in a fixed order. None when there is only one: a filter
 * with a single choice only takes space. */
export function routeFilters<T extends FundedRoute>(
  groups: readonly ModelRouteGroup<T>[],
  billing?: "managed" | "byok" | null,
): ModelFunding[] {
  const present = new Set(groups.flatMap((group) => group.routes.map((route) => routeFunding(route, billing))))
  const filters = ROUTE_FILTER_ORDER.filter((funding) => present.has(funding))
  return filters.length > 1 ? filters : []
}

/** Rows that run on the chosen kind of access, each narrowed to those routes so a click selects one of them. */
export function filterModelRoutes<T extends FundedRoute>(
  groups: readonly ModelRouteGroup<T>[],
  filter: RouteFilter,
  billing?: "managed" | "byok" | null,
): ModelRouteGroup<T>[] {
  if (filter === "All") return [...groups]
  return groups.flatMap((group) => {
    const routes = group.routes.filter((route) => routeFunding(route, billing) === filter)
    return routes.length ? [{ key: group.key, model: routes[0]!, routes }] : []
  })
}
