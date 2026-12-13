import path from "path"
import { Auth } from "../auth"
import { Global } from "../global"
import { Installation } from "../installation"
import { Log } from "../util/log"

/**
 * The models ChatGPT sign-in (Codex) offers, read from Codex's own list rather
 * than kept by hand, so a model OpenAI stops serving disappears without a
 * release (roadmap #37). The list is cached on disk and refreshed: at boot when
 * the cache is a day old, when a Codex response reports a different models
 * ETag, and when Codex rejects a model. With no list and no cache, the hand
 * list below is used.
 */
export namespace CodexModels {
  const log = Log.create({ service: "codex-models" })

  /** The Codex client version we report. Codex hides models that need a newer
   * client; raise this only after checking the transport against a live list. */
  export const CLIENT_VERSION = "0.175.0"

  const ENDPOINT = "https://chatgpt.com/backend-api/codex/models"
  const MIN_INTERVAL_MS = 60_000
  const STALE_MS = 24 * 60 * 60 * 1000

  /** Used only when Codex's list has never been fetched on this machine. */
  export const FALLBACK: readonly string[] = [
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.1-terra",
    "gpt-6-luna",
    "gpt-6.2-sol",
    "gpt-5.6-sol",
    "gpt-5-6-sol",
    "gpt-5.6-terra",
    "gpt-5-6-terra",
    "gpt-5.6-luna",
    "gpt-5-6-luna",
  ]

  export type Entry = {
    id: string
    name?: string
    /** The default context window. */
    context?: number
    /** The largest selectable context window. */
    maxContext?: number
    images?: boolean
    efforts?: string[]
    defaultEffort?: string
    fast?: boolean
    /** Set for a model being retired: what replaces it, and when it stops. */
    successor?: { id: string; retires?: string }
  }

  export type List = { entries: Entry[]; etag?: string; source: "live" | "cache" | "fallback" }

  type Cached = { etag?: string; fetchedAt: number; clientVersion: string; raw: unknown }

  // Each account has its own entitlements, ETag and refresh cooldown. Never
  // use a label, an account identifier or an OAuth token as a filename.
  type Session = { file: string; last?: List; lastAttempt: number; notedEtag?: string; inflight?: Promise<void> }
  const sessions = new Map<string, Session>()
  function session(auth?: Auth.Oauth): Session {
    const id = auth ? Auth.profileID(auth) : "default"
    const current = sessions.get(id)
    if (current) return current
    const file = path.join(Global.Path.cache, id === "default" ? "codex-models.json" : "codex-models-" + id + ".json")
    const created = { file, lastAttempt: 0 }
    sessions.set(id, created)
    return created
  }

  /** Forget in-memory state (the disk caches stay). */
  export function reset() {
    sessions.clear()
  }

  function newer(version: string, than: string) {
    const a = version.split(".").map(Number)
    const b = than.split(".").map(Number)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] ?? 0
      const y = b[i] ?? 0
      if (x !== y) return x > y
    }
    return false
  }

  // "ultra" is a Codex orchestration mode, not a Responses reasoning effort.
  const NOT_EFFORTS = new Set(["ultra"])

  export function parse(json: unknown, clientVersion = CLIENT_VERSION): Entry[] {
    const models = (json as { models?: unknown })?.models
    if (!Array.isArray(models)) return []
    const entries: Entry[] = []
    for (const model of models as Record<string, any>[]) {
      if (typeof model?.slug !== "string") continue
      const upgrade = model.upgrade && typeof model.upgrade.model === "string" ? model.upgrade : undefined
      // Hidden with no successor: an internal model. Hidden with one: still
      // served until it retires, so people using it keep it until then.
      if (model.visibility === "hide" && !upgrade) continue
      if (typeof model.minimal_client_version === "string" && newer(model.minimal_client_version, clientVersion))
        continue
      const efforts = Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels
            .map((level: { effort?: unknown }) => level?.effort)
            .filter((effort: unknown): effort is string => typeof effort === "string" && !NOT_EFFORTS.has(effort))
        : undefined
      entries.push({
        id: model.slug,
        name: typeof model.display_name === "string" ? model.display_name : undefined,
        context: typeof model.context_window === "number" ? model.context_window : undefined,
        maxContext: typeof model.max_context_window === "number" ? model.max_context_window : undefined,
        images: Array.isArray(model.input_modalities) ? model.input_modalities.includes("image") : undefined,
        efforts: efforts?.length ? efforts : undefined,
        defaultEffort: typeof model.default_reasoning_level === "string" ? model.default_reasoning_level : undefined,
        fast: Array.isArray(model.service_tiers)
          ? model.service_tiers.some((tier: { id?: unknown }) => tier?.id === "priority")
          : undefined,
        successor: upgrade
          ? {
              id: upgrade.model,
              ...(typeof upgrade.retirement_at === "string" ? { retires: upgrade.retirement_at } : {}),
            }
          : undefined,
      })
    }
    return entries
  }

  async function readCache(owner: Session): Promise<Cached | undefined> {
    return Bun.file(owner.file)
      .json()
      .catch(() => undefined)
  }

  const fallback = (): List => ({ entries: FALLBACK.map((id) => ({ id })), source: "fallback" })

  /** The list to offer now: the last fetched, else the disk cache, else the hand list. Never fetches. */
  export async function current(): Promise<List> {
    const owner = session(await signIn())
    if (owner.last) return owner.last
    const cached = await readCache(owner)
    if (cached) {
      const entries = parse(cached.raw)
      if (entries.length) {
        owner.last = { entries, etag: cached.etag, source: "cache" }
        return owner.last
      }
    }
    return fallback()
  }

  /** Whether the cached list is missing or a day old. */
  export async function stale() {
    const cached = await readCache(session(await signIn()))
    return !cached || Date.now() - cached.fetchedAt > STALE_MS
  }

  async function signIn() {
    const auth = await Auth.get("openai-codex")
    return auth?.type === "oauth" ? auth : undefined
  }

  async function request(auth: Auth.Oauth) {
    return fetch(`${ENDPOINT}?client_version=${CLIENT_VERSION}`, {
      headers: {
        authorization: `Bearer ${auth.access}`,
        ...(auth.accountId ? { "ChatGPT-Account-Id": auth.accountId } : {}),
        originator: "synsci",
        "User-Agent": `openscience/${Installation.VERSION}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    })
  }

  async function fetchList(reason: string, owner: Session, auth: Auth.Oauth) {
    // Same refresh the transport uses; dynamic import avoids a cycle (the plugin imports Provider).
    const { refreshCodexAuth } = await import("../plugin/codex")
    if (auth.expires < Date.now()) auth = await refreshCodexAuth(auth)
    let response = await request(auth)
    if (response.status === 401) response = await request(await refreshCodexAuth(auth))
    if (!response.ok) {
      log.warn("codex model list unavailable", { reason, status: response.status })
      return
    }
    const raw = await response.json()
    const entries = parse(raw)
    if (!entries.length) {
      log.warn("codex model list empty", { reason })
      return
    }
    const etag = response.headers.get("etag") ?? undefined
    const active = await signIn()
    if (!active || session(active) !== owner) return
    const previous = await readCache(owner)
    const cached: Cached = { etag, fetchedAt: Date.now(), clientVersion: CLIENT_VERSION, raw }
    await Bun.write(owner.file, JSON.stringify(cached))
    owner.last = { entries, etag, source: "live" }
    // Only a changed list is worth rebuilding provider state for.
    if (JSON.stringify(previous?.raw) === JSON.stringify(raw)) return
    // What ChatGPT sign-in rejected was judged against the old list.
    const { ModelRejection } = await import("./model-rejection")
    await ModelRejection.clear("openai-codex", Auth.profileID(auth))
    const { Provider } = await import("./provider")
    Provider.invalidate()
    // Open apps re-read their model picker on this event.
    const { GlobalBus } = await import("../bus/global")
    GlobalBus.emit("event", { directory: "global", payload: { type: "global.disposed", properties: {} } })
  }

  /** Fetch the list now when there's no copy from the last day, and wait for it
   * (short-lived commands exit before a background fetch lands). Never throws. */
  export async function ensure(): Promise<void> {
    if (await stale()) await refresh("boot")
  }

  /** Fetch the list again: at most once a minute, whatever asks. Never throws. */
  export async function refresh(reason: "boot" | "etag" | "rejection", profile?: string): Promise<void> {
    const auth = await signIn()
    if (!auth || (profile !== undefined && Auth.profileID(auth) !== profile)) return
    const owner = session(auth)
    if (owner.inflight) return owner.inflight
    if (Date.now() - owner.lastAttempt < MIN_INTERVAL_MS) return
    owner.lastAttempt = Date.now()
    owner.inflight = fetchList(reason, owner, auth)
      .catch((error) => log.warn("codex model list refresh failed", { reason, error: String(error) }))
      .finally(() => {
        owner.inflight = undefined
      })
    return owner.inflight
  }

  /** Called with each Codex response's x-models-etag. */
  export async function noteEtag(etag: string | null | undefined, sender?: object): Promise<void> {
    if (!etag) return
    const auth = await signIn()
    if (!auth || (sender && Auth.profileID(sender) !== Auth.profileID(auth))) return
    const owner = session(auth)
    const previous = owner.notedEtag
    owner.notedEtag = etag
    if (previous && previous !== etag) return refresh("etag", Auth.profileID(auth))
  }
}
