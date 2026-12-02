import { formatUsd } from "@synsci/util/money"

/** View model for a list worker's card, read from the Task tool's `worker` metadata. */
export const ROUTE_LABELS: Record<string, string> = {
  chatgpt: "ChatGPT",
  subscription: "Subscription",
  byok: "Your key",
  managed: "Wallet",
  local: "Local",
  custom: "Custom",
}

/** Friendly labels for the runtime's stop reasons, shared by the card and the allowance panel. */
export const STOP_REASON_LABELS: Record<string, string> = {
  budget_limit: "Reached its limit",
  token_limit: "Reached its limit",
  route_limit: "Usage limit reached",
  budget_wrapup: "Budget wrap-up",
  deadline_wrapup: "Deadline wrap-up",
  deadline: "Ran out of time",
  cancelled: "Cancelled",
  route_changed: "Access route changed",
  pricing_unavailable: "Pricing unavailable",
  setup_required: "Allowance setup required",
}

type Entry = { providerID: string; modelID: string; route: string | null }

export type WorkerView = {
  role: string
  reason?: string
  model: string
  route: string
  wallet: boolean
  skipped?: string
  stretches: string[]
  reread?: string
}

const isEntry = (value: unknown): value is Entry => {
  if (!value || typeof value !== "object") return false
  const entry = value as Record<string, unknown>
  return typeof entry.providerID === "string" && typeof entry.modelID === "string"
}

const routeLabel = (route: string | null | undefined) => (route ? (ROUTE_LABELS[route] ?? route) : "")

const UPPER = new Set(["gpt", "glm", "ai", "r1", "v3"])
/** A readable name from a model id: "anthropic/claude-sonnet-5.5" → "Claude Sonnet 5.5", "gpt-6.2-sol" → "GPT 6.2 Sol". */
export function modelName(modelID: string): string {
  const last = modelID.replace(/^~/, "").split("/").pop() ?? modelID
  // A route tag such as ":free" stays readable as "(free)".
  const [base, tag] = last.split(":", 2)
  const name = base
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => {
      if (UPPER.has(word.toLowerCase())) return word.toUpperCase()
      // OpenAI's o-series is written lowercase: o3, o4.
      if (/^o\d+$/i.test(word)) return word.toLowerCase()
      return word.charAt(0).toUpperCase() + word.slice(1)
    })
    .join(" ")
  return tag ? `${name} (${tag})` : name
}
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

export function workerView(value: unknown): WorkerView | undefined {
  if (!value || typeof value !== "object") return
  const worker = value as Record<string, unknown>
  const stretches = Array.isArray(worker.stretches) ? worker.stretches : []
  const last = stretches.at(-1) as { entry?: unknown } | undefined
  if (!last || !isEntry(last.entry)) return
  const wallet = worker.wallet === true
  const skipped = (Array.isArray(worker.skipped) ? worker.skipped : []).flatMap((item) => {
    if (!item || typeof item !== "object") return []
    const skip = item as Record<string, unknown>
    const label = text(skip.label) ?? (isEntry(skip.entry) ? skip.entry.modelID : undefined)
    const reason = text(skip.reason)
    return label && reason ? [{ label, reason }] : []
  })
  const model = modelName(last.entry.modelID)
  const lines = stretches.slice(1).flatMap((item) => {
    const stretch = item as { entry?: unknown; reason?: unknown }
    if (!isEntry(stretch.entry)) return []
    const why = text(stretch.reason)
    const via = routeLabel(stretch.entry.route)
    return [`Resumed on ${modelName(stretch.entry.modelID)}${via ? ` · ${via}` : ""}${why ? ` (${why})` : ""}`]
  })
  const cost = typeof worker.rereadUsd === "number" && worker.rereadUsd > 0 ? worker.rereadUsd : undefined
  return {
    role: worker.role === "fast" ? "Fast worker" : "Deep worker",
    reason: text(worker.reason),
    model,
    route: routeLabel(last.entry.route),
    wallet,
    skipped: skipped.length
      ? `Skipped ${skipped.map((skip) => `${skip.label} (${skip.reason})`).join(", ")}`
      : undefined,
    stretches: lines,
    reread: wallet && cost !== undefined && lines.length > 0 ? `about ${formatUsd(cost)} to re-read` : undefined,
  }
}

/** The notice for the worker's current stretch when it runs on the Wallet. The key names the
 * stretch, so each move onto the Wallet is announced once and no other stretch is. */
export function walletNotice(sessionID: string, value: unknown) {
  const view = workerView(value)
  if (!view) return
  const stretches = (value as { stretches?: Array<{ entry?: { route?: unknown }; reason?: unknown }> }).stretches ?? []
  const index = stretches.length - 1
  if (!view.wallet || stretches[index]?.entry?.route !== "managed") return
  return {
    key: `${sessionID}:${index}`,
    title: `Worker on Wallet: ${view.model}`,
    description: text(stretches[index]!.reason),
  }
}
