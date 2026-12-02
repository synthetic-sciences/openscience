import { Auth } from "@/auth"
import { OpenScience } from "@/openscience"
import { ModelsDev } from "@/provider/models"
import { Provider } from "@/provider/provider"
import { WorkerSettings } from "@/config/worker-settings"
import { Log } from "../util/log"
import { RouteState } from "./route-state"
import { accessRoute, resolveCredentialSource } from "./access-route"

/** Pick the worker model for a task from the person's ordered Deep/Fast lists. */
const log = Log.create({ service: "worker-select" })

export namespace WorkerSelect {
  export type Role = "deep" | "fast"
  export type Route = WorkerSettings.Route
  export type Entry = WorkerSettings.Entry
  export type Job = { contextTokens: number; hasImages: boolean }
  export type Skip = { entry: Entry; reason: string }
  export type Lists = { deep: Entry[]; fast: Entry[] }
  export type Admit = (entry: Entry & { route: Route }) => Promise<{ ok: true } | { ok: false; reason: string }>

  const ROUTE_LABEL: Record<Route, string> = {
    chatgpt: "Subscription",
    subscription: "Subscription",
    byok: "Your key",
    managed: "Wallet",
    local: "Local",
    custom: "Custom",
  }
  const CONTEXT_SHARE = 0.8

  export class NoModel extends Error {
    constructor(
      readonly role: Role,
      readonly skipped: Skip[],
      detail: string,
    ) {
      super(
        `No ${role} model available: ${detail || "no models in your list are left to try"}. Do the work yourself, or start it as role ${role === "deep" ? "fast" : "deep"} if ${role === "deep" ? "a lighter model will do" : "it needs a stronger model"}.`,
      )
      this.name = "WorkerSelectNoModel"
    }
  }

  /** Own list, or the other list only when own is empty; deduped by (provider, model, route). */
  export function order(role: Role, settings: Lists): Entry[] {
    const own = settings[role]
    const list = own.length > 0 ? own : settings[role === "deep" ? "fast" : "deep"]
    const seen = new Set<string>()
    return list.filter((entry) => {
      const key = `${entry.providerID}\0${entry.modelID}\0${entry.route}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  /** "GLM 5.3 · Your key": catalog name when known, else the model id. */
  export async function label(entry: Entry): Promise<string> {
    const live = await Provider.getModel(entry.providerID, entry.modelID).catch(() => undefined)
    const catalog = live
      ? undefined
      : await ModelsDev.get()
          .then((all) => all[entry.providerID]?.models[entry.modelID])
          .catch(() => undefined)
    const name = live?.name ?? catalog?.name ?? entry.modelID
    return entry.route ? `${name} · ${ROUTE_LABEL[entry.route]}` : name
  }

  const clock = (at: number) => {
    const date = new Date(at)
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  }

  export async function coolingKey(entry: Entry, route: Route) {
    if (route === "managed") return RouteState.WALLET
    if (route === "chatgpt" || route === "subscription") {
      const auth = await Auth.get(entry.providerID).catch(() => undefined)
      return RouteState.accountKey(entry.providerID, (auth?.type === "oauth" ? auth.accountId : undefined) ?? "default")
    }
    return RouteState.modelKey(entry.providerID, entry.modelID)
  }

  /** Why an entry cannot take the job, or undefined when it can. `route` is the
   * route the credential resolves to now. "availability" skips the checks that
   * depend on the job's history and attachments. */
  export async function check(
    entry: Entry,
    job: Job,
    scope: "all" | "availability" = "all",
  ): Promise<{ reason?: string; route?: Route }> {
    const provider = await Provider.getProvider(entry.providerID).catch(() => undefined)
    if (!provider) return { reason: "not connected" }
    const model = await Provider.getModel(entry.providerID, entry.modelID).catch(() => undefined)
    if (!model || (model as { retired?: boolean }).retired === true) return { reason: "not offered on this route" }
    const route = accessRoute(await resolveCredentialSource(entry.providerID, entry.modelID), model)
    if (entry.route !== null && entry.route !== route) return { reason: "route changed (credential changed)" }
    if (route === "managed") {
      const balance = await OpenScience.getBalance().catch(() => null)
      if (balance === null || balance <= 0) return { reason: "Wallet paused or empty", route }
    }
    const cooling = await RouteState.cooling(await coolingKey(entry, route))
    if (cooling) return { reason: route === "managed" ? cooling.reason : `limit until ${clock(cooling.until)}`, route }
    if (scope === "all") {
      if (!model.capabilities.toolcall) return { reason: "cannot call tools", route }
      if (job.hasImages && !model.capabilities.input.image) return { reason: "cannot read images", route }
      if (model.limit.context > 0 && job.contextTokens > CONTEXT_SHARE * model.limit.context)
        return { reason: "history too large for context", route }
    }
    return { route }
  }

  export async function reject(entry: Entry, job: Job, scope: "all" | "availability" = "all") {
    return (await check(entry, job, scope)).reason
  }

  const same = (a: Entry, b: Entry) =>
    a.providerID === b.providerID &&
    a.modelID === b.modelID &&
    (a.route === b.route || a.route === null || b.route === null)

  export async function select(input: {
    role: Role
    job: Job
    settings: Lists
    exclude?: Entry[]
    admit: Admit
  }): Promise<{ entry: Entry & { route: Route }; skipped: Skip[] }> {
    const skipped: Skip[] = []
    const candidates = order(input.role, input.settings).filter(
      (entry) => !input.exclude?.some((excluded) => same(excluded, entry)),
    )
    for (const entry of candidates) {
      const verdict = await check(entry, input.job).catch((error) => ({
        reason: `unavailable (${error instanceof Error ? error.message : String(error)})`,
        route: undefined,
      }))
      if (verdict.reason !== undefined || !verdict.route) {
        skipped.push({ entry, reason: verdict.reason ?? "unavailable" })
        continue
      }
      const chosen = { ...entry, route: verdict.route }
      const admitted = await input.admit(chosen).catch((error) => ({
        ok: false as const,
        reason: error instanceof Error ? error.message : String(error),
      }))
      if (!admitted.ok) {
        skipped.push({ entry, reason: admitted.reason })
        continue
      }
      if (entry.route === null) await fillRoute(entry, verdict.route)
      return { entry: chosen, skipped }
    }
    const parts = await Promise.all(skipped.map(async (skip) => `${await label(skip.entry)} (${skip.reason})`))
    throw new NoModel(input.role, skipped, parts.join("; "))
  }

  /** Migration fill-in: record the resolved route on an entry that had none. */
  async function fillRoute(entry: Entry, route: Route) {
    const current = await WorkerSettings.read().catch(() => undefined)
    const settings = current?.settings
    if (!settings || current.newer) return
    const fill = (list: Entry[]) =>
      list.map((item) =>
        item.route === null && item.providerID === entry.providerID && item.modelID === entry.modelID
          ? { ...item, route }
          : item,
      )
    await WorkerSettings.write({ ...settings, deep: fill(settings.deep ?? []), fast: fill(settings.fast ?? []) }).catch(
      (error) => log.warn("worker route not saved", { error: String(error) }),
    )
  }
}
