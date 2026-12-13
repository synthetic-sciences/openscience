import type { NamedError } from "@synsci/util/error"
import { Log } from "../util/log"
import { MessageV2 } from "./message-v2"
import { SessionRetry } from "./retry"
import { RouteState } from "./route-state"
import { SubagentBudget } from "./subagent-budget"
import { WorkerRecord } from "./worker-record"
import { WorkerSelect } from "./worker-select"

const log = Log.create({ service: "worker-limit" })

/** A worker started from the Deep/Fast lists stops at once on a usage limit or
 * an empty Wallet instead of retrying: the route cools down, sibling list
 * workers on the same cooldown key stop too, and the main agent may resume the
 * worker on the next entry. Workers without lists never reach this module. */
export namespace WorkerLimit {
  export type Kind = "account" | "model" | "wallet"
  export type Limit = { key: Kind; until: number; reason: string }
  /** What the error alone cannot say: when the account's limited window
   * resets (only a window at 100%) and the worker's deadline. */
  export type Context = { resetAt?: number; deadline?: number }
  type Route = WorkerSelect.Route
  type ProviderError = ReturnType<NamedError["toObject"]>

  const HOUR = 60 * 60_000
  const WALLET_COOLDOWN = 10 * 60_000
  const SOURCE = { account: "usage", model: "retry_after", wallet: "wallet" } as const

  /** The thrown abort that stops a sibling worker; carries the limit it shares. */
  export class StopError extends SubagentBudget.LimitError {
    constructor(readonly limit: Limit) {
      super("route_limit", message(limit))
    }
  }

  function facts(error: ProviderError) {
    const data = error.data as {
      statusCode?: number
      responseHeaders?: Record<string, string>
      responseBody?: string
      message?: string
    }
    return {
      status: data.statusCode,
      headers: data.responseHeaders ?? {},
      body: data.responseBody,
      text: `${data.message ?? ""} ${data.responseBody ?? ""}`.toLowerCase(),
    }
  }

  /** When a usage-limit body says the limit resets: Codex sends
   * `resets_in_seconds` and/or `resets_at` (epoch seconds) on its error. */
  function bodyReset(body: string | undefined, now: number) {
    const parsed = (() => {
      try {
        return JSON.parse(body ?? "") as Record<string, unknown>
      } catch {
        return undefined
      }
    })()
    if (!parsed || typeof parsed !== "object") return undefined
    const inner = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>) : {}
    const pick = (name: string) => {
      const value = inner[name] ?? parsed[name]
      return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
    }
    const seconds = pick("resets_in_seconds")
    if (seconds !== undefined) return now + seconds * 1000
    const at = pick("resets_at")
    if (at === undefined) return undefined
    const ms = at < 1e12 ? at * 1000 : at
    return ms > now ? ms : undefined
  }

  /** Milliseconds from now the provider asked to wait, when it said so. */
  function retryAfter(headers: Record<string, string>, now: number) {
    const ms = Number.parseFloat(headers["retry-after-ms"] ?? "")
    if (!Number.isNaN(ms)) return ms
    const value = headers["retry-after"]
    if (!value) return undefined
    const seconds = Number.parseFloat(value)
    if (!Number.isNaN(seconds)) return Math.ceil(seconds * 1000)
    const at = Date.parse(value)
    return Number.isNaN(at) || at <= now ? undefined : at - now
  }

  export function classify(
    error: ProviderError,
    route: Route,
    now = Date.now(),
    context: Context = {},
  ): Limit | undefined {
    const { status, headers, body, text } = facts(error)
    const wait = retryAfter(headers, now)
    if (route === "chatgpt" || route === "subscription") {
      const usage = /usage[_ ]limit/.test(text)
      if (status === 429 || (status === 403 && usage) || (status === undefined && usage)) {
        // A recorded window at 100% says when the account frees up; otherwise
        // the provider's retry-after, then the reset its body names, then an hour.
        const until =
          context.resetAt !== undefined && context.resetAt > now
            ? context.resetAt
            : wait !== undefined
              ? now + wait
              : (bodyReset(body, now) ?? now + HOUR)
        return { key: "account", until, reason: "subscription usage limit reached" }
      }
      return undefined
    }
    if (SessionRetry.walletWait(error) || (route === "managed" && status === 402))
      return { key: "wallet", until: now + WALLET_COOLDOWN, reason: "Wallet empty or workspace limit reached" }
    // Selection checks only the Wallet key for managed entries, so a model
    // cooldown there would never be read: a managed 429 keeps today's retry.
    if (route === "managed") return undefined
    if (status === 429 && wait !== undefined && context.deadline !== undefined && now + wait > context.deadline)
      return { key: "model", until: now + wait, reason: "rate limited" }
    return undefined
  }

  /** The cooldown key a limit of this kind sets for an entry. */
  export async function key(entry: WorkerRecord.Stretch["entry"], kind: Kind) {
    if (kind === "wallet") return RouteState.WALLET
    if (kind === "model") return RouteState.modelKey(entry.providerID, entry.modelID)
    return WorkerSelect.coolingKey(entry, entry.route)
  }

  /** "14:30" today, "Dec 9 14:30" on another day. */
  export function clock(at: number, now = Date.now()) {
    const date = new Date(at)
    const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
    if (date.toDateString() === new Date(now).toDateString()) return time
    return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`
  }

  /** A Wallet stop lasts until the Wallet is topped up or the workspace limit
   * changes, not until a time: its cooldown only paces rechecks, so no clock. */
  export function message(limit: Limit) {
    if (limit.key === "wallet") return `Worker stopped: ${limit.reason}.`
    return `Worker stopped: ${limit.reason} until ${clock(limit.until)}.`
  }

  /** The step's error for a worker stopped at a limit: final, never retried. */
  export function error(limit: Limit) {
    return new MessageV2.APIError({
      message: message(limit),
      isRetryable: false,
      metadata: { code: "route_limit" },
    }).toObject()
  }

  /** List workers with a turn in flight, by session: the cooldown key their
   * current entry uses and how to stop them. In-process only. */
  const running = new Map<string, { key: string; stop: (limit: Limit) => void }>()

  /** Register a list worker's turn so a sibling's limit can stop it. */
  export async function register(sessionID: string, info: WorkerRecord.Info, stop: (limit: Limit) => void) {
    const entry = WorkerRecord.current(info).entry
    const registration = { key: await WorkerSelect.coolingKey(entry, entry.route), stop }
    running.set(sessionID, registration)
    return {
      [Symbol.dispose]() {
        if (running.get(sessionID) === registration) running.delete(sessionID)
      },
    }
  }

  async function mark(sessionID: string) {
    await WorkerRecord.stop(sessionID, "route_limit").catch((cause) =>
      log.warn("worker stop not recorded", { sessionID, error: String(cause) }),
    )
    await SubagentBudget.stop(sessionID, "route_limit").catch((cause) =>
      log.warn("budget stop not recorded", { sessionID, error: String(cause) }),
    )
  }

  // The selected account can change before an outstanding request fails.
  // Charge the limit to the subscription that started this worker.
  async function cooldownKey(sessionID: string, entry: WorkerRecord.Stretch["entry"], kind: Kind) {
    const registration = running.get(sessionID)
    if (kind === "account" && registration) return registration.key
    return key(entry, kind)
  }

  /** Write the cooldown, mark the worker stopped, and stop sibling list
   * workers on the same cooldown key. */
  export async function stop(sessionID: string, limit: Limit): Promise<void> {
    const info = await WorkerRecord.read(sessionID)
    if (!info) return
    const cooldown = await cooldownKey(sessionID, WorkerRecord.current(info).entry, limit.key)
    await RouteState.cool({ key: cooldown, until: limit.until, reason: limit.reason, source: SOURCE[limit.key] })
    await mark(sessionID)
    log.info("worker stopped at a route limit", { sessionID, key: cooldown, until: limit.until })
    for (const [id, sibling] of running) {
      if (id === sessionID || sibling.key !== cooldown) continue
      await mark(id)
      sibling.stop(limit)
    }
  }

  /** For a list worker's failed step: the limit it stops at, or undefined to
   * keep today's retry policy. A sibling's stop wins; otherwise the error is
   * classified and, when it is a limit, the stop is written. */
  export async function detect(input: {
    sessionID: string
    info: WorkerRecord.Info
    error: ProviderError
    stopped?: AbortSignal
  }): Promise<Limit | undefined> {
    if (input.stopped?.aborted && input.stopped.reason instanceof StopError) {
      // The stopping worker marks siblings in its own project; one in another project is marked here.
      await mark(input.sessionID)
      return input.stopped.reason.limit
    }
    const entry = WorkerRecord.current(input.info).entry
    const usage =
      entry.route === "chatgpt" || entry.route === "subscription"
        ? await RouteState.usage(await cooldownKey(input.sessionID, entry, "account")).catch(() => undefined)
        : undefined
    // Only a window at 100% explains the limit. A window below it may reset
    // days later (the weekly one), and a cooldown is never shortened.
    const windows = usage?.windows.filter((window) => window.usedPercent >= 100) ?? []
    const budget = await SubagentBudget.read(input.sessionID).catch(() => undefined)
    const limit = classify(input.error, entry.route, Date.now(), {
      resetAt: windows.length > 0 ? Math.max(...windows.map((window) => window.resetAt)) : undefined,
      deadline: budget?.worker.deadline,
    })
    if (limit) await stop(input.sessionID, limit)
    return limit
  }
}
