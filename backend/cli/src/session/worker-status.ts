import { WorkerSettings } from "@/config/worker-settings"
import { OpenScience } from "@/openscience"
import { Provider } from "@/provider/provider"
import { accessRoute, resolveCredentialSource } from "./access-route"
import { RouteState } from "./route-state"
import { SubagentBudget } from "./subagent-budget"
import { WorkerLimit } from "./worker-limit"
import { WorkerSelect } from "./worker-select"

/** What the main agent and Settings see of the Deep/Fast lists right now: the
 * entry selection would pick next per role, prices or subscription usage, the
 * default grant and floor, the pools, the Wallet cap and balance, and what is
 * cooling. Read-only; selection and admission still decide when a worker starts. */
export namespace WorkerStatus {
  export type Entry = {
    label: string
    route: WorkerSelect.Route
    price?: { input: number; output: number }
    usage?: { usedPercent: number; windowMinutes: number; resetAt: number }
    cooling?: { until: number; reason: string }
    /** Why selection would pass over this entry now, other than cooling (shown on its own line). */
    skipped?: string
    next: boolean
  }
  export type Info = {
    /** worker.json was saved by a newer OpenScience: it is read, never written over. */
    newer: boolean
    roles: { role: WorkerSelect.Role; entries: Entry[] }[]
    grants?: { defaultUsd?: string; floorUsd?: string; model: string }
    pools?: { usdLeft: string; usdLimit: string; tokensLeft: number; tokensLimit: number }
    walletCapLeft?: string
    walletBalance?: string
    /** The route each connected model resolves to now, as selection checks it.
     * Settings offers these instead of inferring the route in the browser. */
    routes?: { providerID: string; modelID: string; route: WorkerSelect.Route }[]
  }

  /** The brief size the floor is quoted for. */
  const BRIEF_TOKENS = 5_000
  const money = (value: number) => `$${value.toFixed(2)}`
  const SUBSCRIPTION: ReadonlySet<string> = new Set(["chatgpt", "subscription"])

  /** One credential lookup per provider; the model only decides local-by-base-URL. */
  async function routes(): Promise<NonNullable<Info["routes"]>> {
    const providers = await Provider.list().catch(() => ({}) as Awaited<ReturnType<typeof Provider.list>>)
    const all = await Promise.all(
      Object.values(providers).map(async (provider) => {
        const source = await resolveCredentialSource(provider.id, "").catch(() => undefined)
        if (!source) return []
        return Object.values(provider.models).map((model) => ({
          providerID: provider.id,
          modelID: model.id,
          route: accessRoute(source, model),
        }))
      }),
    )
    return all.flat()
  }

  export async function read(input: {
    sessionID?: string
    funding?: Parameters<typeof OpenScience.getBalance>[0]
    /** Include the route of every connected model (Settings asks; the main agent does not). */
    routes?: boolean
  }): Promise<Info> {
    const current = await WorkerSettings.read().catch(() => undefined)
    const settings = current?.settings
    const lists = { deep: settings?.deep ?? [], fast: settings?.fast ?? [] }
    const routed = input.routes ? { routes: await routes() } : {}
    if (lists.deep.length === 0 && lists.fast.length === 0)
      return { roles: [], newer: current?.newer ?? false, ...routed }
    const job = { contextTokens: 0, hasImages: false }

    const roles: Info["roles"] = []
    let nextModel: { model: Provider.Model; label: string; route: string } | undefined
    for (const role of ["deep", "fast"] as const) {
      const entries: Entry[] = []
      let found = false
      for (const entry of WorkerSelect.order(role, lists)) {
        const verdict = await WorkerSelect.check(entry, job, "availability").catch(() => ({
          reason: "unavailable" as string | undefined,
          route: undefined,
        }))
        const route = verdict.route ?? entry.route ?? "custom"
        const model = await Provider.getModel(entry.providerID, entry.modelID).catch(() => undefined)
        const key = await WorkerSelect.coolingKey(entry, route).catch(() => undefined)
        const cooling = key ? await RouteState.cooling(key).catch(() => undefined) : undefined
        const subscription = SUBSCRIPTION.has(route)
        const windows = subscription && key ? (await RouteState.usage(key).catch(() => undefined))?.windows : undefined
        const window = windows?.length ? windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a)) : undefined
        const cost = model?.cost
        const label = await WorkerSelect.label(entry)
        const next = verdict.reason === undefined && !found
        if (next) found = true
        if (next && !nextModel && model) nextModel = { model, label, route }
        entries.push({
          label,
          route,
          ...(!subscription && cost && (cost.input || cost.output)
            ? { price: { input: cost.input, output: cost.output } }
            : {}),
          ...(window
            ? {
                usage: {
                  usedPercent: window.usedPercent,
                  windowMinutes: window.windowMinutes,
                  resetAt: window.resetAt,
                },
              }
            : {}),
          ...(cooling ? { cooling } : {}),
          ...(verdict.reason && !cooling ? { skipped: verdict.reason } : {}),
          next,
        })
      }
      roles.push({ role, entries })
    }

    const resolved = SubagentBudget.settings(settings)
    const pool = await (async () => {
      if (!input.sessionID) return undefined
      return (await SubagentBudget.read(input.sessionID))?.pool ?? (await SubagentBudget.inspect(input.sessionID))
    })().catch(() => undefined)
    const bounded = resolved.enabled
    const usdLeft = pool ? SubagentBudget.available(pool, "usd") : SubagentBudget.dollars(resolved.usd)
    const tokensLeft = pool ? SubagentBudget.available(pool, "tokens") : resolved.tokens
    const hasWallet = roles.some((role) => role.entries.some((entry) => entry.route === "managed"))
    const walletCap = pool?.walletCap ?? SubagentBudget.dollars(resolved.walletCap)
    const walletLeft = Math.max(0, walletCap - (pool?.walletSpent ?? 0))

    let grants: Info["grants"]
    if (nextModel && !SUBSCRIPTION.has(nextModel.route)) {
      const floor = SubagentBudget.usd(
        SubagentBudget.floor({ model: nextModel.model, unit: "usd", inputTokens: BRIEF_TOKENS }),
      )
      const standard =
        nextModel.route === SubagentBudget.WALLET && !bounded ? walletLeft : bounded ? usdLeft : undefined
      if (standard !== undefined) {
        const base = SubagentBudget.usd(Math.floor(standard / 4))
        grants = { defaultUsd: money(base), floorUsd: money(Math.min(floor, base)), model: nextModel.label }
      }
    }

    const balance = hasWallet ? await OpenScience.getBalance(input.funding).catch(() => null) : null
    return {
      newer: current?.newer ?? false,
      roles,
      ...(grants ? { grants } : {}),
      ...(bounded
        ? {
            pools: {
              usdLeft: money(SubagentBudget.usd(usdLeft)),
              usdLimit: `$${resolved.usd}`,
              tokensLeft,
              tokensLimit: resolved.tokens,
            },
          }
        : {}),
      ...(hasWallet ? { walletCapLeft: money(SubagentBudget.usd(walletLeft)) } : {}),
      ...(balance !== null ? { walletBalance: money(balance) } : {}),
      ...routed,
    }
  }

  const tokens = (value: number) =>
    value >= 1_000_000
      ? `${+(value / 1_000_000).toFixed(1)}M`
      : value >= 1_000
        ? `${+(value / 1_000).toFixed(1)}K`
        : String(value)

  const windowName = (minutes: number) =>
    minutes >= 10_080
      ? "weekly"
      : minutes >= 1_440
        ? `${Math.round(minutes / 1_440)}-day`
        : `${Math.round(minutes / 60)}-hour`

  function figure(entry: Entry) {
    const parts: string[] = []
    if (entry.usage) {
      const who = entry.route === "chatgpt" ? "ChatGPT" : "Subscription"
      parts.push(
        `${who} ${Math.round(entry.usage.usedPercent)}% of ${windowName(entry.usage.windowMinutes)} limit, resets ${WorkerLimit.clock(entry.usage.resetAt)}`,
      )
    } else if (entry.price) {
      parts.push(`$${entry.price.input} / $${entry.price.output} per 1M tokens in/out`)
    }
    const text = parts.join("")
    const cost = entry.route === "managed" ? " (costs you)" : ""
    return text ? ` — ${text}${cost}` : cost
  }

  export function render(info: Info): string {
    const lines: string[] = []
    for (const { role, entries } of info.roles) {
      const head = `${role}: `
      const pad = " ".repeat(head.length)
      const next = entries.find((entry) => entry.next)
      lines.push(next ? `${head}next = ${next.label}${figure(next)}` : `${head}next = none available now`)
      for (const entry of entries.filter((item) => item !== next))
        lines.push(`${pad}then = ${entry.label}${figure(entry)}${entry.skipped ? ` (skipped: ${entry.skipped})` : ""}`)
    }
    if (info.grants) {
      const { defaultUsd, floorUsd, model } = info.grants
      const bits = [
        defaultUsd ? `default ${defaultUsd} on ${model}` : undefined,
        floorUsd ? `floor ${floorUsd} for a ${BRIEF_TOKENS / 1000}K brief` : undefined,
      ].filter(Boolean)
      lines.push(`grants: ${bits.join("; ")}`)
    }
    const wallet = [
      info.walletCapLeft ? `Wallet cap ${info.walletCapLeft} left` : undefined,
      info.walletBalance ? `Wallet balance ${info.walletBalance}` : undefined,
    ].filter(Boolean) as string[]
    if (info.pools) {
      const pools = info.pools
      lines.push(
        `pools: ${["dollars " + pools.usdLeft + " left of " + pools.usdLimit, `tokens ${tokens(pools.tokensLeft)} left of ${tokens(pools.tokensLimit)}`, ...wallet].join(" · ")}`,
      )
    } else if (wallet.length > 0) lines.push(`wallet: ${wallet.join(" · ")}`)
    const seen = new Set<string>()
    const cooling = info.roles
      .flatMap((role) => role.entries)
      .filter((entry) => entry.cooling && !seen.has(entry.label) && seen.add(entry.label))
      .map((entry) =>
        entry.route === "managed"
          ? `${entry.label} (${entry.cooling!.reason})`
          : `${entry.label} until ${WorkerLimit.clock(entry.cooling!.until)} (${entry.cooling!.reason})`,
      )
    lines.push(`cooling down: ${cooling.length ? cooling.join("; ") : "none"}`)
    return lines.join("\n")
  }
}
