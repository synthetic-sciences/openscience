import { createHash } from "node:crypto"
import z from "zod"
import type { Auth } from "./index"
import type { CodexUsage } from "../plugin/codex-usage"

export namespace ProfileUsage {
  const timestamp = z.number().int().positive().max(8_640_000_000_000_000)
  const subscription = z.object({
    kind: z.literal("subscription"),
    windowMinutes: z.number().int().positive(),
    usedPercent: z.number().min(0).max(100),
    resetAt: timestamp,
  })
  const rate = z.object({
    kind: z.enum(["requests", "tokens"]),
    limit: z.number().int().positive(),
    remaining: z.number().int().nonnegative(),
    resetAt: timestamp,
  })
  export const Snapshot = z
    .object({
      observedAt: timestamp,
      windows: z
        .array(z.discriminatedUnion("kind", [subscription, rate]))
        .min(1)
        .max(2),
    })
    .meta({ ref: "ProviderProfileUsage" })
  type Snapshot = z.infer<typeof Snapshot>

  // Short-lived rate limits and legacy sign-ins without stable account IDs
  // stay in this process. A replaced credential cannot inherit an old reading.
  const recent = new Map<string, Snapshot>()
  const key = (id: string, credential: string) =>
    createHash("sha256").update(id).update("\0").update(credential).digest("hex")
  function remember(id: string, usage: Snapshot) {
    if (!usage.windows.length) return
    for (const [name, entry] of recent) {
      if (entry.windows.every((window) => window.resetAt <= usage.observedAt)) recent.delete(name)
    }
    recent.delete(id)
    const oldest = recent.keys().next().value
    if (recent.size >= 128 && oldest) recent.delete(oldest)
    recent.set(id, usage)
  }

  function subscriptions(info: CodexUsage.Info, observedAt: number): Snapshot {
    return {
      observedAt,
      windows: info.windows.flatMap((item) => {
        const entry = subscription.safeParse({
          kind: "subscription",
          windowMinutes: item.windowMinutes,
          usedPercent: Math.min(100, item.usedPercent),
          resetAt: item.resetAt,
        })
        return entry.success ? [entry.data] : []
      }),
    }
  }

  export function legacyCodex(credential: Auth.Oauth, info: CodexUsage.Info) {
    if (!credential.access) return
    remember(key("legacy", credential.access), subscriptions(info, Date.now()))
  }

  // These are response limits for the last request, not a plan balance.
  export function anthropic(profileID: string, apiKey: string, headers: Headers) {
    const observedAt = Date.now()
    const windows = (["requests", "tokens"] as const).flatMap((kind) => {
      const header = (suffix: string) => headers.get("anthropic-ratelimit-" + kind + "-" + suffix)?.trim()
      const count = (value?: string) => (value && /^\d+$/.test(value) ? Number(value) : undefined)
      const reset = header("reset")
      if (!reset || !/^\d{4}-\d\d-\d\dT/.test(reset)) return []
      const entry = rate.safeParse({
        kind,
        limit: count(header("limit")),
        remaining: count(header("remaining")),
        resetAt: Date.parse(reset),
      })
      if (
        !entry.success ||
        entry.data.remaining > entry.data.limit ||
        entry.data.resetAt <= observedAt ||
        entry.data.resetAt > observedAt + 86400000
      )
        return []
      return [entry.data]
    })
    if (windows.length) remember(key(profileID, apiKey), { observedAt, windows })
  }

  export async function read(
    id: string,
    credential: Auth.Oauth | z.infer<typeof Auth.Api>,
  ): Promise<Snapshot | undefined> {
    const usage = await (async () => {
      if (credential.type === "api") return recent.get(key(id, credential.key))
      if (!credential.accountId && id === "default") return recent.get(key("legacy", credential.access))
      const { RouteState } = await import("../session/route-state")
      const info = await RouteState.usage(RouteState.accountKey("openai-codex", credential.accountId || id))
      if (info) return subscriptions(info, info.at)
    })()
    if (!usage) return
    const now = Date.now()
    const windows = usage.windows.filter((entry) => entry.resetAt > now)
    if (!windows.length || usage.observedAt > now) return
    const result = Snapshot.safeParse({ observedAt: usage.observedAt, windows })
    return result.success ? result.data : undefined
  }
}
