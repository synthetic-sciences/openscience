import { For, Show, createMemo, createSignal } from "solid-js"
import type { Component } from "solid-js"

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
  const known = createMemo(() => new Map(props.options.map((option) => [workerEntryKey(option), option])))
  const chosen = createMemo(() => new Set(props.entries.map(workerEntryKey)))
  const matches = createMemo(() => {
    const needle = query().trim().toLowerCase()
    const all = needle
      ? props.options.filter((option) => `${option.label} ${option.byline}`.toLowerCase().includes(needle))
      : props.options
    return all.slice(0, SHOWN)
  })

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
        <ol class="flex flex-col gap-1 list-none m-0 p-0">
          <For each={props.entries}>
            {(entry, index) => {
              const option = () => lookup(entry)
              const usage = () => props.usage[workerEntryKey(entry)]
              return (
                <li class="settings-card flex items-center gap-3 min-w-0 px-3 py-2" data-worker-row>
                  <span class="text-12-medium text-text-weak w-5 shrink-0" data-worker-position>
                    {index() + 1}
                  </span>
                  <div class="min-w-0 flex-1">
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
                  <div class="flex items-center gap-1 shrink-0">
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
        <div class="settings-card flex flex-col gap-2 min-w-0 p-3" data-worker-picker>
          <input
            aria-label={`Search ${props.role} models`}
            class="settings-field w-full"
            type="text"
            placeholder="Search connected models"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <Show
            when={props.options.length > 0}
            fallback={<p class="text-12-regular text-text-weak">Connect a model in Models to add it here.</p>}
          >
            <ul class="flex flex-col gap-1 list-none m-0 p-0 max-h-64 overflow-y-auto">
              <For each={matches()}>
                {(option) => (
                  <li>
                    <label class="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label={`${option.label} (${option.byline})`}
                        checked={chosen().has(workerEntryKey(option))}
                        disabled={props.disabled || chosen().has(workerEntryKey(option))}
                        onChange={() => add(option)}
                      />
                      <span class="min-w-0">
                        <span class="text-13-medium text-text-strong block truncate">{option.label}</span>
                        <span class="text-12-regular text-text-weak block truncate">{option.byline}</span>
                      </span>
                    </label>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
    </div>
  )
}
