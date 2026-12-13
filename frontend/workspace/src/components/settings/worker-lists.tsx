import { For, Show, createMemo, createSignal } from "solid-js"
import type { Component } from "solid-js"
import { Icon } from "@synsci/ui/icon"
import { COMPOSER_MODEL_ROSTER, logicalModelKey, type ModelFunding, type RouteFilter } from "@/context/model-catalog"
import { ModelMark, RouteFilterChips, modelMenuRow } from "../model-settings-popover"
import "../model-settings-popover.css"
import "./worker-lists.css"

export type WorkerRoute = "managed" | "byok" | "chatgpt" | "subscription" | "local" | "custom"
export type WorkerEntry = { providerID: string; modelID: string; route: WorkerRoute | null } & Record<string, unknown>
export type RouteOption = {
  providerID: string
  modelID: string
  route: WorkerRoute
  label: string
  /** "Subscription · OpenAI · 500K context": what funds the route, who serves it, how much it holds. */
  byline: string
}

/** Identity of a list entry or a pickable option: the same model on two routes is two choices. */
export const workerEntryKey = (entry: { providerID: string; modelID: string; route: WorkerRoute | null }) =>
  `${entry.providerID}/${entry.modelID}/${entry.route ?? ""}`

const TITLES = {
  deep: {
    title: "Deep workers",
    description: "Tried in order for hard assignments. The first model that is connected and not cooling down runs.",
  },
  fast: {
    title: "Fast workers",
    description:
      "Tried in order for quick, bounded assignments. The first model that is connected and not cooling down runs.",
  },
} as const

const SHOWN = 60
/** The access filter's name for each worker route; a custom route has none and shows only under All. */
const ROUTE_FUNDING: Record<WorkerRoute, ModelFunding | undefined> = {
  chatgpt: "Subscription",
  subscription: "Subscription",
  managed: "Wallet",
  byok: "Your key",
  local: "Local",
  custom: undefined,
}
const FUNDING_ORDER: readonly ModelFunding[] = ["Subscription", "Wallet", "Your key", "Local"]

const ROSTER = COMPOSER_MODEL_ROSTER.map((model) => model.key)

/** The provider that serves the model: the vendor in an aggregator's id ("anthropic/claude-…"), else the provider. */
const vendorIcon = (option: RouteOption) => {
  const id = option.modelID.replace(/^~/, "")
  const vendor = id.includes("/") ? id.slice(0, id.indexOf("/")) : option.providerID
  return vendor === "z-ai" ? "zai" : vendor
}
/** The byline names the serving provider second: "Your key · Anthropic · 1M context". */
const vendorName = (option: RouteOption) => option.byline.split(" · ")[1] ?? option.providerID

const windowName = (minutes: number) =>
  minutes >= 10_080
    ? "weekly"
    : minutes >= 1_440
      ? `${Math.round(minutes / 1_440)}-day`
      : `${Math.round(minutes / 60)}-hour`

/** One line for a subscription row, from the worker status route's figures. */
export function workerUsageLine(status: {
  route: string
  usage?: { usedPercent: number; windowMinutes: number; resetAt: number }
  cooling?: { until: number; reason: string }
}): string | undefined {
  const parts: string[] = []
  if (status.usage && (status.route === "chatgpt" || status.route === "subscription")) {
    const who = status.route === "chatgpt" ? "ChatGPT" : "Subscription"
    const reset = new Date(status.usage.resetAt).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    parts.push(
      `${who} ${Math.round(status.usage.usedPercent)}% of ${windowName(status.usage.windowMinutes)} limit, resets ${reset}`,
    )
  }
  if (status.cooling) parts.push(`cooling down: ${status.cooling.reason}`)
  return parts.length ? parts.join(" · ") : undefined
}

export const WorkerLists: Component<{
  role: "deep" | "fast"
  entries: WorkerEntry[]
  options: RouteOption[]
  usage: Record<string, string>
  /** False until the connected-model catalog has loaded, so a saved entry is not flagged before it can be matched. */
  optionsReady?: boolean
  /** The other list has entries: an empty list borrows it rather than falling back to the lead's model. */
  borrows?: boolean
  disabled?: boolean
  onChange: (entries: WorkerEntry[]) => void
}> = (props) => {
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal("")
  const [filter, setFilter] = createSignal<RouteFilter>("All")
  /** One chip per kind of access the options use; none when there is only one kind. */
  const filters = createMemo(() => {
    const present = new Set(props.options.map((option) => ROUTE_FUNDING[option.route]))
    const kinds = FUNDING_ORDER.filter((funding) => present.has(funding))
    return kinds.length > 1 ? kinds : []
  })
  const routeFilter = createMemo<RouteFilter>(() =>
    filter() !== "All" && filters().includes(filter() as ModelFunding) ? filter() : "All",
  )
  const known = createMemo(() => new Map(props.options.map((option) => [workerEntryKey(option), option])))
  const chosen = createMemo(() => new Set(props.entries.map(workerEntryKey)))
  /** Rows found by the search, or every option when the search is empty. */
  const found = createMemo(() => {
    const needle = query().trim().toLowerCase()
    const access = routeFilter()
    const options =
      access === "All" ? props.options : props.options.filter((option) => ROUTE_FUNDING[option.route] === access)
    return needle
      ? options.filter((option) => `${option.label} ${option.byline}`.toLowerCase().includes(needle))
      : options
  })
  /** The chat composer's curated models come first, in its order, as they do in the chat picker. */
  const suggested = createMemo(() => {
    const rank = (option: RouteOption) => ROSTER.indexOf(logicalModelKey(option.providerID, option.modelID))
    return found()
      .filter((option) => rank(option) >= 0)
      .sort((a, b) => rank(a) - rank(b))
  })
  const rest = createMemo(() => {
    const top = new Set(suggested().map(workerEntryKey))
    return found().filter((option) => !top.has(workerEntryKey(option)))
  })
  /** The other models, grouped under the provider that serves them, alphabetically. */
  const groups = createMemo(() => {
    const byVendor = new Map<string, RouteOption[]>()
    for (const option of rest().slice(0, SHOWN)) {
      const name = vendorName(option)
      byVendor.set(name, [...(byVendor.get(name) ?? []), option])
    }
    return [...byVendor.entries()].sort(([a], [b]) => a.localeCompare(b))
  })
  const hidden = () => Math.max(0, rest().length - SHOWN)

  const Choice: Component<{ option: RouteOption }> = (choice) => {
    const listed = () => chosen().has(workerEntryKey(choice.option))
    return (
      <button
        type="button"
        class={modelMenuRow}
        data-worker-option
        aria-disabled={props.disabled || listed() ? "true" : undefined}
        aria-label={`${choice.option.label} (${choice.option.byline})${listed() ? ", added" : ""}`}
        data-listed={listed() ? "" : undefined}
        onClick={() => add(choice.option)}
      >
        <ModelMark id={vendorIcon(choice.option)} name={vendorName(choice.option)} />
        <span class="model-settings-model">
          <strong>{choice.option.label}</strong>
          <small>{choice.option.byline}</small>
        </span>
        <Show when={listed()}>
          <Icon name="check" size="small" class="model-settings-check" aria-hidden="true" />
        </Show>
      </button>
    )
  }

  const add = (option: RouteOption) => {
    if (props.disabled || chosen().has(workerEntryKey(option))) return
    props.onChange([...props.entries, { providerID: option.providerID, modelID: option.modelID, route: option.route }])
  }
  const move = (index: number, by: -1 | 1) => {
    const target = index + by
    if (target < 0 || target >= props.entries.length) return
    const next = [...props.entries]
    ;[next[index], next[target]] = [next[target]!, next[index]!]
    props.onChange(next)
  }
  const remove = (index: number) => props.onChange(props.entries.filter((_, at) => at !== index))

  /** A migrated entry has no route yet: it matches its model on any route. */
  const lookup = (entry: WorkerEntry): { label: string; byline: string } | undefined => {
    const exact = known().get(workerEntryKey(entry))
    if (exact || entry.route !== null) return exact
    const same = props.options.filter(
      (option) => option.providerID === entry.providerID && option.modelID === entry.modelID,
    )
    if (same.length === 0) return undefined
    return { label: same[0]!.label, byline: same.length === 1 ? same[0]!.byline : "route chosen at first use" }
  }
  const name = (entry: WorkerEntry) => lookup(entry)?.label ?? `${entry.providerID}/${entry.modelID}`

  return (
    <div class="flex flex-col gap-2 min-w-0" data-worker-list={props.role}>
      <div class="px-1">
        <p class="text-14-medium text-text-strong">{TITLES[props.role].title}</p>
        <p class="text-12-regular text-text-weak">{TITLES[props.role].description}</p>
      </div>
      <Show
        when={props.entries.length > 0}
        fallback={
          <p class="text-12-regular text-text-weak px-1">
            {props.borrows
              ? `No models yet. Uses the ${props.role === "deep" ? "Fast" : "Deep"} list.`
              : "No models yet. Workers use the calling agent's model."}
          </p>
        }
      >
        <ol class="settings-card worker-list">
          <For each={props.entries}>
            {(entry, index) => {
              const option = () => lookup(entry)
              const usage = () => props.usage[workerEntryKey(entry)]
              return (
                <li class="worker-list__row" data-worker-row>
                  <span class="worker-list__position text-12-medium text-text-weak" data-worker-position>
                    {index() + 1}
                  </span>
                  <div class="worker-list__text">
                    <p class="text-13-medium text-text-strong truncate">
                      <span data-worker-name>{name(entry)}</span>
                      <Show when={!option() && (props.optionsReady ?? true)}>
                        <span class="text-text-weak"> (not connected)</span>
                      </Show>
                      <Show when={entry.route === "managed"}>
                        <span class="text-12-regular text-text-weak ml-2" data-worker-cost>
                          costs you
                        </span>
                      </Show>
                    </p>
                    <Show when={option()}>
                      <p class="text-12-regular text-text-weak truncate">{option()!.byline}</p>
                    </Show>
                    <Show when={usage()}>
                      <p class="text-12-regular text-text-weak" data-worker-usage>
                        {usage()}
                      </p>
                    </Show>
                  </div>
                  <div class="worker-list__actions">
                    <button
                      type="button"
                      class="settings-button"
                      aria-label={`Move up ${name(entry)}`}
                      disabled={props.disabled || index() === 0}
                      onClick={() => move(index(), -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      class="settings-button"
                      aria-label={`Move down ${name(entry)}`}
                      disabled={props.disabled || index() === props.entries.length - 1}
                      onClick={() => move(index(), 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      class="settings-button"
                      aria-label={`Remove ${name(entry)}`}
                      disabled={props.disabled}
                      onClick={() => remove(index())}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              )
            }}
          </For>
        </ol>
      </Show>
      <div>
        <button
          type="button"
          class="settings-button"
          aria-label="Add models"
          aria-expanded={open()}
          disabled={props.disabled}
          onClick={() => setOpen(!open())}
        >
          Add models
        </button>
      </div>
      <Show when={open()}>
        <div class="settings-card worker-list__picker" data-model-control-group data-worker-picker>
          <input
            aria-label={`Search ${props.role} models`}
            class="settings-field w-full"
            type="text"
            placeholder="Search connected models"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <RouteFilterChips filters={filters()} value={routeFilter()} onChange={setFilter} />
          <Show
            when={props.options.length > 0}
            fallback={<p class="text-12-regular text-text-weak">Connect a model in Models to add it here.</p>}
          >
            <div class="worker-list__menu model-settings-models">
              <Show when={suggested().length > 0}>
                <p class="worker-list__section">Suggested</p>
                <For each={suggested()}>{(option) => <Choice option={option} />}</For>
              </Show>
              <For each={groups()}>
                {([vendor, items]) => (
                  <>
                    <p class="worker-list__section">{vendor}</p>
                    <For each={items}>{(option) => <Choice option={option} />}</For>
                  </>
                )}
              </For>
              <Show when={hidden() > 0}>
                <p class="worker-list__section">{`${hidden()} more. Search to find them.`}</p>
              </Show>
              <Show when={query().trim() && suggested().length + groups().length === 0}>
                <p class="worker-list__section">No connected model matches.</p>
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  )
}
