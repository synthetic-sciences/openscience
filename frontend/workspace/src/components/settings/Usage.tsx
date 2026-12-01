import { For, Show, createEffect, createMemo, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@synsci/ui/button"
import {
  usageCostTotals,
  usageCostLabels,
  type UsageCost,
  usageCsv,
  usageDate,
  usageModels,
  usageRange,
  usageTotals,
  type UsageRow,
} from "@synsci/util/usage"
import { downloadBlob } from "@/artifacts/bytes"
import { useGlobalSDK } from "@/context/global-sdk"
import { usePlatform } from "@/context/platform"
import { PanelBody, PanelHeader, PanelScroll } from "./_shared"
import { BillingImports } from "./BillingImports"
import { settingsApi } from "./api"
import { useSettingsNav } from "./nav"
import "./preference-panels.css"
import "./usage.css"

type Source = "managed" | "byok" | "local" | "subscription" | "unknown"
type Result = { connected: boolean; rows: UsageRow[] }
type Services = {
  sdk: Pick<ReturnType<typeof useGlobalSDK>, "url">
  platform: Pick<ReturnType<typeof usePlatform>, "fetch">
}
const sources: { id: Source; label: string }[] = [
  { id: "managed", label: "Managed" },
  { id: "byok", label: "API keys" },
  { id: "local", label: "Local models" },
  { id: "subscription", label: "Subscriptions" },
  { id: "unknown", label: "Unclassified" },
]
const number = (value: number) =>
  Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value)
const money = (value: number) =>
  value > 0 && value < 0.0001
    ? "<$0.0001"
    : `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: value < 1 ? 4 : 2 })}`
const modelName = (value: string) => value.split("/").pop() ?? value
const dateName = (value: string) =>
  new Date(`${value}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })

export default function Usage(props: { services?: Services } = {}) {
  const navigate = useSettingsNav()
  const sdk = props.services?.sdk ?? useGlobalSDK()
  const platform = props.services?.platform ?? usePlatform()
  const [state, setState] = createStore({
    ...usageRange(),
    source: "managed" as Source,
    model: "all",
    period: "30",
    basis: undefined as UsageCost["source"] | undefined,
    metric: "cost" as "tokens" | "cost" | "calls",
    active: "",
    refresh: 0,
    local: undefined as Result | undefined,
    managed: undefined as Result | undefined,
    loading: { local: false, managed: false },
    error: { local: "", managed: "" },
  })
  onMount(() => {
    const refresh = () => setState({ model: "all", refresh: state.refresh + 1 })
    window.addEventListener("openscience:account-changed", refresh)
    onCleanup(() => window.removeEventListener("openscience:account-changed", refresh))
  })
  const valid = createMemo(
    () =>
      usageDate(state.start) &&
      usageDate(state.end) &&
      state.start <= state.end &&
      (Date.parse(state.end) - Date.parse(state.start)) / 86_400_000 < 366,
  )
  createEffect(() => {
    const start = state.start
    const end = state.end
    state.refresh
    if (!valid()) return
    const controller = new AbortController()
    setState({ local: undefined, managed: undefined, active: "" })
    for (const source of ["local", "managed"] as const) {
      setState("loading", source, true)
      setState("error", source, "")
      void settingsApi<Result>(
        sdk.url,
        platform.fetch ?? fetch,
        `/settings/usage/${source}?${new URLSearchParams({ start, end })}`,
        { signal: controller.signal },
      )
        .then((result) => {
          if (!controller.signal.aborted) setState(source, result)
        })
        .catch((cause) => {
          if (!controller.signal.aborted)
            setState("error", source, cause instanceof Error ? cause.message : "Usage could not be loaded.")
        })
        .finally(() => {
          if (!controller.signal.aborted) setState("loading", source, false)
        })
    }
    onCleanup(() => controller.abort())
  })
  const dataset = () => (state.source === "managed" ? "managed" : "local")
  const loading = () => state.loading[dataset()]
  const available = () => state[dataset()]
  const filtered = createMemo(() =>
    (available()?.rows ?? []).filter((row) =>
      state.source === "byok"
        ? row.route === "byok" || row.route === "custom"
        : state.source === "subscription"
          ? row.route === "subscription" || row.route === "chatgpt"
          : row.route === state.source,
    ),
  )
  const options = createMemo(() => [...new Set(filtered().map((row) => row.model))].sort())
  const rows = createMemo(() => filtered().filter((row) => state.model === "all" || row.model === state.model))
  const costs = createMemo(() => usageCostTotals(rows()))
  const costBasis = createMemo(() => {
    if (state.source === "managed") return "wallet_receipt"
    if (state.basis && costs().some((cost) => cost.source === state.basis)) return state.basis
    const order: UsageCost["source"][] = ["provider_response", "imported_billing", "catalog_estimate"]
    return order.find((source) => costs().some((cost) => cost.source === source)) ?? costs()[0]?.source ?? "unknown"
  })
  const primaryCost = () => costs().find((cost) => cost.source === costBasis())
  const exact = (value: string | null) => {
    if (value === null) return "Unknown"
    const [whole, fraction = ""] = value.split(".")
    return `$${whole}.${fraction.padEnd(2, "0")}`
  }
  const totals = createMemo(() => usageTotals(rows()))
  const models = createMemo(() => usageModels(rows()))
  const days = createMemo(() => {
    if (!valid()) return []
    const count = Math.round((Date.parse(state.end) - Date.parse(state.start)) / 86_400_000) + 1
    return Array.from({ length: count }, (_, index) => {
      const date = new Date(Date.parse(state.start) + index * 86_400_000).toISOString().slice(0, 10)
      const items = rows().filter((row) => row.date === date)
      const cost = usageCostTotals(items).find((cost) => cost.source === costBasis())
      return {
        date,
        ...usageTotals(items),
        cost: Number(cost?.amountUSD ?? 0),
        costKnown: (cost?.known ?? 0) > 0,
        costUnknown: cost?.unknown ?? 0,
      }
    })
  })
  const max = () => Math.max(Number.EPSILON, ...days().map((day) => day[state.metric]))
  const active = () => days().find((day) => day.date === state.active) ?? days().at(-1)
  const axisLabel = (value: number) => (state.metric === "cost" ? money(value) : number(value))
  const inspectDay = (event: KeyboardEvent, index: number) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const last = days().length - 1
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? last
          : Math.max(0, Math.min(last, index + (event.key === "ArrowLeft" ? -1 : 1)))
    const group = (event.currentTarget as HTMLButtonElement).parentElement
    group?.querySelectorAll("button")[next]?.focus()
  }
  const exportCsv = () => {
    if (loading() || !valid() || !rows().length) return
    downloadBlob(
      `openscience-${state.source}-usage-${state.start}-${state.end}.csv`,
      new Blob(["\uFEFF", usageCsv(rows())], { type: "text/csv;charset=utf-8" }),
    )
  }
  return (
    <PanelScroll>
      <div class="settings-preferences-panel settings-usage">
        <PanelHeader
          title="Usage"
          description="Review spend and model activity by funding source."
          toolbar={
            <Button
              size="small"
              variant="secondary"
              disabled={loading() || !valid()}
              onClick={() => setState("refresh", (value) => value + 1)}
            >
              Refresh
            </Button>
          }
        />
        <PanelBody>
          <div class="usage-source-tabs" role="group" aria-label="Usage source">
            <For each={sources}>
              {(source) => (
                <button
                  type="button"
                  aria-pressed={state.source === source.id}
                  onClick={() =>
                    setState({
                      source: source.id,
                      model: "all",
                      active: "",
                      basis: undefined,
                      metric: source.id === "managed" || source.id === "byok" ? "cost" : "tokens",
                    })
                  }
                >
                  {source.label}
                </button>
              )}
            </For>
          </div>
          <div class="usage-controls">
            <label>
              Period
              <select
                value={state.period}
                onChange={(event) => {
                  const period = event.currentTarget.value
                  setState("period", period)
                  if (period !== "custom") setState(usageRange(Number(period)))
                }}
              >
                <option value="7">Last 7 days</option>
                <option value="30">Last 30 days</option>
                <option value="90">Last 90 days</option>
                <option value="custom">Custom dates</option>
              </select>
            </label>
            <Show when={state.period === "custom"}>
              <label>
                From
                <input
                  type="date"
                  aria-label="From date"
                  value={state.start}
                  max={state.end}
                  onInput={(event) => setState({ start: event.currentTarget.value, period: "custom" })}
                />
              </label>
              <label>
                To
                <input
                  type="date"
                  aria-label="To date"
                  value={state.end}
                  min={state.start}
                  onInput={(event) => setState({ end: event.currentTarget.value, period: "custom" })}
                />
              </label>
            </Show>
            <label>
              Model
              <select value={state.model} onChange={(event) => setState("model", event.currentTarget.value)}>
                <option value="all">All models</option>
                <For each={options()}>{(model) => <option value={model}>{modelName(model)}</option>}</For>
              </select>
            </label>
          </div>
          <Show when={!valid()}>
            <p class="settings-alert" data-tone="critical" role="alert">
              Choose valid dates in order, spanning no more than 366 days.
            </p>
          </Show>
          <Show when={state.error[dataset()]}>
            <div class="settings-alert" data-tone="critical" role="alert">
              {state.error[dataset()]}{" "}
              <button type="button" onClick={() => setState("refresh", (value) => value + 1)}>
                Retry
              </button>
            </div>
          </Show>
          <Show when={valid() && !state.error[dataset()]}>
            <Show
              when={!loading()}
              fallback={
                <div class="usage-empty" role="status">
                  Loading usage…
                </div>
              }
            >
              <Show
                when={available()?.connected !== false}
                fallback={
                  <div class="usage-empty">
                    Connect your Synthetic Sciences account in Ace to see managed usage. API-key and local activity are
                    available without signing in.
                    <Button size="small" variant="secondary" onClick={() => navigate("ace")}>
                      Open Ace
                    </Button>
                  </div>
                }
              >
                <dl class="usage-totals">
                  <div class="usage-headline">
                    <dt>{usageCostLabels[costBasis()]}</dt>
                    <dd>
                      {costBasis() === "subscription"
                        ? "Not allocated"
                        : primaryCost()
                          ? exact(primaryCost()!.amountUSD)
                          : rows().length
                            ? "Unknown"
                            : "No activity"}
                    </dd>
                    <Show when={(primaryCost()?.unknown ?? 0) > 0}>
                      <small>{primaryCost()!.unknown} unknown cost observations</small>
                    </Show>
                  </div>
                  <For each={costs().filter((cost) => cost.source !== costBasis())}>
                    {(cost) => (
                      <div>
                        <dt>{usageCostLabels[cost.source]}</dt>
                        <dd>
                          {cost.source === "subscription" ? "Not allocated" : exact(cost.amountUSD)}
                          {cost.unknown > 0 && cost.known > 0 ? " (partial)" : ""}
                        </dd>
                        <Show when={cost.unknown > 0 && cost.source !== "subscription"}>
                          <small>{cost.unknown} unknown cost observations</small>
                        </Show>
                      </div>
                    )}
                  </For>
                  <div>
                    <dt>Recorded tokens</dt>
                    <dd>{number(totals().tokens)}</dd>
                  </div>
                  <div>
                    <dt>Requests</dt>
                    <dd>{totals().calls.toLocaleString()}</dd>
                  </div>
                  <div>
                    <dt>Recorded cached input</dt>
                    <dd>{number(totals().cacheRead)}</dd>
                  </div>
                </dl>
                <section class="usage-chart" aria-label="Daily usage">
                  <header>
                    <h3>
                      {state.metric === "cost"
                        ? "Daily spend"
                        : state.metric === "calls"
                          ? "Daily requests"
                          : "Daily tokens"}
                    </h3>
                    <Show when={state.metric === "cost" && state.source !== "managed" && costs().length > 1}>
                      <label>
                        Cost category{" "}
                        <select
                          aria-label="Cost category"
                          value={costBasis()}
                          onChange={(event) => setState("basis", event.currentTarget.value as UsageCost["source"])}
                        >
                          <For each={costs()}>
                            {(cost) => <option value={cost.source}>{usageCostLabels[cost.source]}</option>}
                          </For>
                        </select>
                      </label>
                    </Show>
                    <select
                      aria-label="Chart metric"
                      value={state.metric}
                      onChange={(event) => setState("metric", event.currentTarget.value as typeof state.metric)}
                    >
                      <option value="tokens">Tokens</option>
                      <option value="cost">Cost (known amounts)</option>
                      <option value="calls">Requests</option>
                    </select>
                  </header>
                  <div class="usage-plot">
                    <div aria-hidden="true" class="usage-scale">
                      <span>{axisLabel(max() === Number.EPSILON ? 0 : max())}</span>
                      <span>{axisLabel(0)}</span>
                    </div>
                    <div class="usage-chart-scroll">
                      <div
                        class="usage-bars"
                        style={{
                          "grid-template-columns": `repeat(${days().length}, minmax(5px, 1fr))`,
                          "min-width": `${days().length * 7}px`,
                        }}
                      >
                        <For each={days()}>
                          {(day, index) => (
                            <button
                              type="button"
                              aria-label={`${day.date}: ${day.tokens.toLocaleString()} recorded tokens, ${day.calls} requests, ${usageCostLabels[costBasis()]} ${day.costKnown ? money(day.cost) : "Unknown"}${day.costUnknown > 0 ? " (partial or unknown)" : ""}`}
                              aria-pressed={active()?.date === day.date}
                              tabIndex={active()?.date === day.date ? 0 : -1}
                              onKeyDown={(event) => inspectDay(event, index())}
                              onFocus={() => setState("active", day.date)}
                              onClick={() => setState("active", day.date)}
                              onMouseEnter={() => setState("active", day.date)}
                            >
                              <span
                                style={{
                                  height: `${day[state.metric] > 0 ? Math.max(2, (day[state.metric] / max()) * 100) : 0}%`,
                                }}
                              />
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  </div>
                  <div class="usage-axis">
                    <span>{dateName(state.start)}</span>
                    <span>{dateName(state.end)}</span>
                  </div>
                  <p class="usage-chart-detail" aria-live="polite">
                    {active()
                      ? `${dateName(active()!.date)} · ${number(active()!.tokens)} tokens · ${active()!.calls} requests · ${usageCostLabels[costBasis()]} ${active()!.costKnown ? money(active()!.cost) : "Unknown"}${active()!.costUnknown > 0 ? " (partial or unknown)" : ""} (known amounts only)`
                      : "Select a day to see its activity."}
                  </p>
                </section>
                <p class="usage-scope">
                  {state.source === "managed"
                    ? "Settled Wallet charges for this funding workspace across devices."
                    : state.source === "byok"
                      ? "Personal-key activity on this device. Provider charges, estimates and imported bills are shown separately."
                      : state.source === "subscription"
                        ? "Subscription fees are billed by the provider and have no per-call allocation."
                        : state.source === "local"
                          ? "Local inference on this device has no provider charge."
                          : "Historical records on this device have an unknown funding route."}{" "}
                  Dates are in UTC.
                </p>
                <section class="usage-models">
                  <h3>
                    By model <span>{models().length}</span>
                  </h3>
                  <Show
                    when={models().length}
                    fallback={<div class="usage-empty">No activity for these dates and filters.</div>}
                  >
                    <div class="usage-table-scroll" role="region" aria-label="Model usage" tabIndex={0}>
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">Model</th>
                            <th scope="col">Requests</th>
                            <th scope="col">Recorded tokens</th>
                            <th scope="col">Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={models()}>
                            {(row) => (
                              <tr>
                                <td>
                                  <strong>{modelName(row.model)}</strong>
                                  <Show when={state.source !== "managed"}>
                                    <small>{row.provider}</small>
                                  </Show>
                                </td>
                                <td>{row.calls.toLocaleString()}</td>
                                <td>{number(row.tokens)}</td>
                                <td>
                                  <For each={usageCostTotals([row])}>
                                    {(cost) => (
                                      <div>
                                        {usageCostLabels[cost.source]}:{" "}
                                        {cost.source === "subscription" ? "Not allocated" : exact(cost.amountUSD)}
                                        {cost.unknown > 0 && cost.known > 0 ? " (partial)" : ""}
                                      </div>
                                    )}
                                  </For>
                                </td>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </section>
              </Show>
            </Show>
          </Show>
          <Show when={state.source === "byok" && valid()}>
            <BillingImports
              base={sdk.url}
              fetch={platform.fetch ?? fetch}
              start={state.start}
              end={state.end}
              changed={() => setState("refresh", (value) => value + 1)}
            />
          </Show>
          <footer class="usage-export">
            <div>
              <strong>Export usage</strong>
              <p>
                Daily totals by model for the selected source, dates, and model. Includes token details and costs in
                USD.
              </p>
            </div>
            <Button
              size="small"
              variant="secondary"
              disabled={loading() || !valid() || !!state.error[dataset()] || !rows().length}
              onClick={exportCsv}
            >
              Export CSV
            </Button>
          </footer>
        </PanelBody>
      </div>
    </PanelScroll>
  )
}
