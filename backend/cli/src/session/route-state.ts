import type { CodexUsage } from "../plugin/codex-usage"
import { Storage } from "../storage/storage"

/** Per-account subscription usage and per-route cooldowns, persisted in the
 * research database so a limited route is skipped across restarts. */
export namespace RouteState {
  export const WALLET = "wallet"
  export const accountKey = (providerID: string, accountID: string) => `account:${providerID}:${accountID}`
  export const modelKey = (providerID: string, modelID: string) => `model:${providerID}:${modelID}`

  type Source = "usage" | "retry_after" | "wallet"
  type Cooldown = { until: number; reason: string; source: Source }
  type Usage = CodexUsage.Info & { at: number }

  const id = (key: string) => encodeURIComponent(key)

  export async function recordUsage(key: string, info: CodexUsage.Info): Promise<void> {
    await Storage.write<Usage>(["route_usage", "global", id(key)], { ...info, at: Date.now() })
    const limited = info.windows.filter((window) => window.usedPercent >= 100)
    if (limited.length === 0) return
    await cool({
      key,
      until: Math.max(...limited.map((window) => window.resetAt)),
      reason: `${limited.map((window) => window.name).join("+")} usage limit reached`,
      source: "usage",
    })
  }

  export async function usage(key: string): Promise<Usage | undefined> {
    return Storage.read<Usage>(["route_usage", "global", id(key)]).catch(notFound)
  }

  export async function cool(input: { key: string; until: number; reason: string; source: Source }): Promise<void> {
    const existing = await Storage.read<Cooldown>(["route_cooldown", "global", id(input.key)]).catch(notFound)
    // Never shorten a cooldown that is already set.
    if (existing && existing.until >= input.until) return
    await Storage.write<Cooldown>(["route_cooldown", "global", id(input.key)], {
      until: input.until,
      reason: input.reason,
      source: input.source,
    })
  }

  export async function cooling(key: string, now = Date.now()): Promise<{ until: number; reason: string } | undefined> {
    const record = await Storage.read<Cooldown>(["route_cooldown", "global", id(key)]).catch(notFound)
    if (!record || record.until <= now) return undefined
    return { until: record.until, reason: record.reason }
  }

  export async function clear(key: string): Promise<void> {
    await Storage.remove(["route_cooldown", "global", id(key)])
  }

  function notFound(error: unknown): undefined {
    if ((error as { code?: string })?.code === "ENOENT" || Storage.NotFoundError.isInstance(error)) return undefined
    throw error
  }
}
