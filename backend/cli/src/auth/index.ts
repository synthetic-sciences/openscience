import path from "path"
import { Global } from "../global"
import { ProfileUsage } from "./profile-usage"
import { JsonStore } from "../util/jsonstore"
import z from "zod"
import { CredentialLifecycle } from "../credentials/lifecycle"
import { isAtlasManagedKey } from "../credentials/managed-key"
import { Config } from "../config/config"
import { Log } from "../util/log"
import { WorkspaceCredentials } from "../openscience/workspace-credentials"

export const OAUTH_DUMMY_KEY = "synsc-oauth-dummy-key"
const log = Log.create({ service: "auth" })

export namespace Auth {
  /** Detect Ace account credentials so they cannot escape into direct provider calls.
   *  Canonical home: `auth/index.ts` is a near-leaf module (only
   *  path/global/jsonstore/zod besides this file's own Config import), so
   *  `provider.ts` - which already imports Auth - depends on this instead of
   *  Auth duplicating or importing from Provider (a much heavier module: all
   *  the AI SDK loaders, plus Provider already imports Auth AND Config, so
   *  an Auth -> Provider edge would close two cycles through it at once). */
  export function isAtlasApiKey(key: unknown): key is string {
    return isAtlasManagedKey(key)
  }

  export const Oauth = z
    .object({
      type: z.literal("oauth"),
      refresh: z.string(),
      access: z.string(),
      expires: z.number(),
      accountId: z.string().optional(),
      enterpriseUrl: z.string().optional(),
    })
    .meta({ ref: "OAuth" })
  export type Oauth = z.infer<typeof Oauth>

  export const Api = z
    .object({
      type: z.literal("api"),
      key: z.string(),
    })
    .meta({ ref: "ApiAuth" })

  export const WellKnown = z
    .object({
      type: z.literal("wellknown"),
      key: z.string(),
      token: z.string(),
    })
    .meta({ ref: "WellKnownAuth" })

  export const Info = z.discriminatedUnion("type", [Oauth, Api, WellKnown]).meta({ ref: "Auth" })
  export type Info = z.infer<typeof Info>

  const filepath = path.join(Global.Path.data, "auth.json")

  export const ProfileProvider = z.enum(["openai-codex", "anthropic"])
  export type ProfileProvider = z.infer<typeof ProfileProvider>
  export const ProfileLabel = z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
  const Identity = z.object({ id: z.union([z.literal("default"), z.uuid()]), label: ProfileLabel })
  export const Profile = Identity.extend({
    type: z.enum(["oauth", "api"]),
    active: z.boolean(),
    usage: ProfileUsage.Snapshot.optional(),
  }).meta({ ref: "ProviderProfile" })
  export type Profile = z.infer<typeof Profile>
  const Stored = Identity.extend({ credential: z.discriminatedUnion("type", [Oauth, Api]) })
  type Stored = z.infer<typeof Stored>
  const profileKey = (providerID: ProfileProvider) => "$profiles/" + providerID
  const profileIDs = new WeakMap<object, string>()
  export const profileID = (credential: object) => profileIDs.get(credential) ?? "default"
  // Account IDs are optional in device grants. Keep usage and worker
  // cooldowns separate even before the first refresh supplies one.
  export function accountID(auth?: Info) {
    return auth?.type === "oauth" ? auth.accountId || profileID(auth) : "default"
  }
  export class ProfileError extends Error {}

  // The active credential stays in its historical location. Other accounts
  // are never returned by resolve(), inherited by tools or treated as providers.
  function readProfiles(data: Record<string, unknown>, providerID: ProfileProvider) {
    const saved = Stored.array().safeParse(data[profileKey(providerID)] ?? [])
    if (
      !saved.success ||
      saved.data.some(({ credential }) =>
        providerID === "openai-codex"
          ? credential.type !== "oauth"
          : credential.type !== "api" || isAtlasApiKey(credential.key),
      )
    )
      throw new ProfileError("Cannot read the saved profiles. No credentials changed.")
    const current = data[providerID]
    if (!current) return { saved: saved.data, active: undefined }
    const credential = (providerID === "anthropic" ? Api : Oauth).safeParse(current)
    if (!credential.success || (credential.data.type === "api" && isAtlasApiKey(credential.data.key)))
      throw new ProfileError("This connection is managed outside provider profiles.")
    const identity = Identity.safeParse((current as Record<string, unknown>).profile)
    const active: Stored = {
      ...(identity.success
        ? identity.data
        : { id: "default", label: providerID === "anthropic" ? "Anthropic" : "ChatGPT" }),
      credential: credential.data,
    }
    return { saved: saved.data, active }
  }

  function storeProfiles(
    data: Record<string, unknown>,
    providerID: ProfileProvider,
    active: Stored | undefined,
    saved: Stored[],
  ) {
    if (active) data[providerID] = { ...active.credential, profile: { id: active.id, label: active.label } }
    else delete data[providerID]
    if (saved.length) data[profileKey(providerID)] = saved
    else delete data[profileKey(providerID)]
  }

  function sameAccount(first: Stored["credential"], second: Stored["credential"]) {
    if (first.type === "api") return second.type === "api" && first.key === second.key
    if (second.type !== "oauth" || first.enterpriseUrl !== second.enterpriseUrl) return false
    if (first.accountId && second.accountId) return first.accountId === second.accountId
    return Boolean(
      (first.refresh && first.refresh === second.refresh) || (first.access && first.access === second.access),
    )
  }

  // CLI and older clients still write the canonical slot. Once the person
  // names accounts, an unrelated sign-in must not inherit a name or cache.
  function reconnect(data: Record<string, unknown>, providerID: ProfileProvider, info: Info) {
    if (info.type === "wellknown" || (providerID === "anthropic") !== (info.type === "api"))
      throw new ProfileError("This connection method does not match the provider.")
    const { active, saved } = readProfiles(data, providerID)
    const rows = active ? [active, ...saved] : saved
    const existing = rows.find((row) => sameAccount(row.credential, info))
    const name = providerID === "anthropic" ? "Anthropic" : "ChatGPT"
    const labels = new Set(rows.map((row) => row.label.toLowerCase()))
    const label = () => {
      for (let index = rows.length + 1; ; index++) {
        const candidate = name + " " + index
        if (!labels.has(candidate.toLowerCase())) return candidate
      }
    }
    const next = { id: existing?.id ?? crypto.randomUUID(), label: existing?.label ?? label(), credential: info }
    storeProfiles(
      data,
      providerID,
      next,
      rows.filter((row) => row !== existing),
    )
  }

  export async function profiles(providerID: ProfileProvider, options?: { usage: boolean }): Promise<Profile[]> {
    const { active, saved } = readProfiles(await JsonStore.read(filepath), providerID)
    return Promise.all(
      (active ? [active, ...saved] : saved).map(async (row) => {
        const usage = options?.usage
          ? await ProfileUsage.read(row.id, row.credential).catch(() => undefined)
          : undefined
        return {
          id: row.id,
          label: row.label,
          type: row.credential.type,
          active: row === active,
          ...(usage ? { usage } : {}),
        }
      }),
    )
  }

  type ProfileAction =
    { kind: "add"; label: string; credential: Stored["credential"] } | { kind: "activate" | "remove"; id: string }

  export async function changeProfile(providerID: ProfileProvider, action: ProfileAction) {
    await CredentialLifecycle.update(async () => {
      const { active, saved } = readProfiles(await JsonStore.read(filepath), providerID)
      const rows = active ? [active, ...saved] : saved
      const selected = (() => {
        if (action.kind !== "add") {
          const match = rows.find((row) => row.id === action.id)
          if (!match) throw new ProfileError("This profile no longer exists. Refresh and try again.")
          return match
        }
        const credential = action.credential
        if (providerID === "anthropic" ? credential.type !== "api" : credential.type !== "oauth")
          throw new ProfileError("This connection method does not match the provider.")
        if (credential.type === "api" && (!credential.key.trim() || isAtlasApiKey(credential.key)))
          throw new ProfileError("Enter a valid Anthropic API key.")
        const label = ProfileLabel.parse(action.label)
        if (credential.type === "api" && label.includes(credential.key))
          throw new ProfileError("Choose a label that does not include your API key.")
        if (rows.some((row) => row.label.toLowerCase() === label.toLowerCase()))
          throw new ProfileError("A profile with this name already exists.")
        const duplicate = rows.some((row) => sameAccount(row.credential, credential))
        if (duplicate) throw new ProfileError("This connection is already saved.")
        return { id: crypto.randomUUID(), label, credential }
      })()
      if (action.kind === "activate" && selected === active) return
      const next = action.kind === "remove" ? (selected === active ? undefined : active) : selected
      const remaining = rows.filter((row) => row !== next && row !== selected)
      return {
        reason: "provider-auth.profile:" + providerID,
        action: () => JsonStore.update(filepath, (data) => storeProfiles(data, providerID, next, remaining)),
      }
    })
  }

  export async function get(providerID: string) {
    const auth = await all()
    return auth[providerID]
  }

  export interface Resolved {
    auth: Record<string, Info>
    /** Providers whose entry came from the synchronized workspace overlay
     * rather than this device's auth.json, and the workspace that granted it.
     * A subprocess that receives one of these keys inherits that overlay. */
    overlay?: { organization: string; providers: ReadonlySet<string> }
  }

  export async function all(): Promise<Record<string, Info>> {
    return (await resolve()).auth
  }

  export async function resolve(): Promise<Resolved> {
    const data = await JsonStore.read(filepath)
    const workspace = await WorkspaceCredentials.read()
    // Synced model keys stay in the encrypted overlay, never process.env.
    // These reviewed provider env names therefore belong to the local user,
    // not the separately allowlisted cloud service env. Compare provenance,
    // not secret values: even an equal local key remains locally owned.
    const synced = Object.fromEntries(
      Object.entries(workspace?.auth ?? {}).filter(
        ([id]) =>
          !WorkspaceCredentials.providerEnv(id).some((name) => {
            const key = process.env[name]
            return key && !isAtlasApiKey(key)
          }),
      ),
    )
    // This device's own entries, kept apart from the synced ones: provenance
    // is decided by which store an id came from, never by object identity on
    // a shared accumulator (seeding the reduce with `synced` made every id
    // look synced, so children holding only device-owned keys were stamped).
    const local = Object.entries(data).reduce(
      (acc, [key, value]) => {
        const parsed = Info.safeParse(value)
        if (!parsed.success) return acc
        if (parsed.data.type === "api" && isAtlasApiKey(parsed.data.key)) return acc
        if (key.startsWith("$profiles/")) return acc
        if (key === "openai-codex" || key === "anthropic") {
          const identity = Identity.safeParse((value as Record<string, unknown>).profile)
          if (identity.success) profileIDs.set(parsed.data, identity.data.id)
        }
        acc[key] = parsed.data
        return acc
      },
      {} as Record<string, Info>,
    )
    // A local auth.json entry replaces the synced one under the same id, so
    // only synced ids without a local entry came from the overlay.
    const auth = { ...synced, ...local }
    const providers = new Set(Object.keys(synced).filter((id) => !Object.hasOwn(local, id)))
    if (!workspace || !providers.size) return { auth }
    return { auth, overlay: { organization: workspace.organization_id, providers } }
  }

  /** Capture only the connection's local slots while holding the credential
   * lease. Reconnecting the old key would leave a failed key parked, and a
   * resolved workspace credential must never be copied into local storage. */
  export async function connectionRollback(key: string) {
    if (key.startsWith("$profiles/")) throw new ProfileError("Reserved provider identifier.")
    const provider = ProfileProvider.safeParse(key)
    const keys = provider.success ? [key, profileKey(provider.data)] : [key]
    const data = await JsonStore.read(filepath, { strict: true })
    const entries = keys.map((id) => [id, Object.hasOwn(data, id) ? data[id] : undefined] as const)
    return () =>
      CredentialLifecycle.mutate("provider-auth.rollback:" + key, () =>
        JsonStore.update(filepath, (next) => {
          for (const [id, value] of entries) {
            if (value === undefined) delete next[id]
            else next[id] = value
          }
        }),
      )
  }

  export async function set(key: string, info: Info) {
    if (key.startsWith("$profiles/")) throw new ProfileError("Reserved provider identifier.")
    if (info.type === "api" && isAtlasApiKey(info.key)) {
      throw new Error(
        "Ace workspace credentials belong to OpenScience sign-in, not provider keys. Sign in to Ace or add a provider key you control.",
      )
    }
    const selectsByok = key === "openrouter" && info.type === "api" && !isAtlasApiKey(info.key)
    await CredentialLifecycle.mutate(`provider-auth.set:${key}`, async () => {
      if (!selectsByok) {
        await JsonStore.update(filepath, (data) => {
          const provider = ProfileProvider.safeParse(key)
          if (
            provider.success &&
            (data[profileKey(provider.data)] || (data[key] as Record<string, unknown> | undefined)?.profile)
          ) {
            return reconnect(data, provider.data, info)
          }
          data[key] = info
        })
        return
      }
      const previous = await JsonStore.read(filepath)
      const previousMode = (await Config.getGlobal()).billing?.llm ?? null
      try {
        await JsonStore.update(filepath, (data) => ({ ...data, [key]: info }))
        const config = await Config.getGlobal()
        if (config.billing?.llm === "managed") {
          await Config.updateGlobal({ billing: { llm: "byok" } }, { preserveInstances: true })
        }
      } catch (cause) {
        let credentialRollback: unknown
        let modeRollback: unknown
        try {
          await JsonStore.update(filepath, () => previous)
        } catch (error) {
          credentialRollback = error
        }
        try {
          await Config.updateGlobal({ billing: { llm: previousMode } }, { preserveInstances: true })
        } catch (error) {
          modeRollback = error
        }
        log.warn("OpenRouter BYOK handoff failed; compensation attempted", {
          error: cause instanceof Error ? cause.message : String(cause),
          credentialRollback: credentialRollback instanceof Error ? credentialRollback.message : credentialRollback,
          modeRollback: modeRollback instanceof Error ? modeRollback.message : modeRollback,
        })
        if (credentialRollback || modeRollback) {
          throw new AggregateError(
            [cause, ...(credentialRollback ? [credentialRollback] : []), ...(modeRollback ? [modeRollback] : [])],
            "OpenRouter setup failed and could not be fully restored. Review Customize → Models before retrying.",
          )
        }
        throw cause
      }
    })
  }

  /** Persist a trusted OAuth refresh response only while its source pair is
   * still current. Interactive sign-in must use set, even for the same account. */
  export async function renew(key: string, previous: Oauth, info: Oauth): Promise<boolean> {
    const next = Oauth.parse(info)
    if (
      (previous.accountId !== undefined && previous.accountId !== next.accountId) ||
      previous.enterpriseUrl !== next.enterpriseUrl
    ) {
      throw new Error("OAuth refresh changed the connected account; reconnect the provider.")
    }
    const result = await CredentialLifecycle.update(async () => {
      const data = await JsonStore.read(filepath)
      const matches = (value: unknown) => {
        const current = Oauth.safeParse(value)
        return (
          current.success &&
          current.data.refresh === previous.refresh &&
          current.data.access === previous.access &&
          current.data.expires === previous.expires &&
          current.data.accountId === previous.accountId &&
          current.data.enterpriseUrl === previous.enterpriseUrl
        )
      }
      const reason = "provider-auth.renew:" + key
      if (!matches(data[key])) {
        if (key !== "openai-codex") return
        // A refresh can finish after a switch. Keep the rotated token for
        // its original owner without authorizing that stale request to run.
        const { saved } = readProfiles(data, key)
        const parked = saved.find((row) => row.id === profileID(previous) && matches(row.credential))
        if (!parked) return
        parked.credential = next
        return {
          reason,
          action: async () => {
            await JsonStore.update(filepath, (data) => {
              data[profileKey(key)] = saved
            })
            return false
          },
        }
      }
      const profile = Identity.safeParse((data[key] as Record<string, unknown>).profile)
      if (profile.success && profile.data.id !== profileID(previous)) return
      return {
        reason,
        action: async () => {
          await JsonStore.update(filepath, (data) => {
            data[key] = profile.success ? { ...next, profile: profile.data } : next
          })
          if (profile.success) profileIDs.set(info, profile.data.id)
          return true
        },
      }
    })
    return result.applied && result.value
  }

  export async function remove(key: string) {
    if (key.startsWith("$profiles/")) throw new ProfileError("Reserved provider identifier.")
    await CredentialLifecycle.mutate(`provider-auth.remove:${key}`, async () => {
      const local = await JsonStore.read(filepath)
      if (!local[key] && (await WorkspaceCredentials.read())?.auth[key]) {
        throw new Error("Manage this synced provider key in your workspace on app.syntheticsciences.ai.")
      }
      await JsonStore.update(filepath, (data) => {
        delete data[key]
      })
    })
  }
}
