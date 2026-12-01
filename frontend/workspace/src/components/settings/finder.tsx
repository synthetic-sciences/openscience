import { For, Show, createMemo, createSignal, type ParentComponent } from "solid-js"
import { Icon } from "@synsci/ui/icon"
import { useLanguage } from "@/context/language"
import { SETTINGS_PANELS, type SettingsPanelId } from "./registry"

export type SettingsDestination = { id: SettingsPanelId; anchor?: string }
type Choice = SettingsDestination & { label: string; scope: string; terms?: string }

const shortcuts: Choice[] = [
  {
    id: "general",
    anchor: "subagent-defaults",
    label: "Subagent defaults",
    scope: "This device",
    terms: "worker model allowance deadline",
  },
  {
    id: "ace",
    anchor: "funding-workspace",
    label: "Funding workspace",
    scope: "Ace account",
    terms: "wallet billing switch organization",
  },
  {
    id: "models",
    anchor: "provider-api-keys",
    label: "Provider API keys",
    scope: "This device",
    terms: "BYOK connect credentials API key",
  },
  {
    id: "models",
    anchor: "research-search",
    label: "Research search",
    scope: "Search access",
    terms: "Firecrawl Parallel web search research",
  },
  {
    id: "credentials",
    anchor: "firecrawl-credential",
    label: "Firecrawl credential",
    scope: "This device",
    terms: "Firecrawl key",
  },
  {
    id: "credentials",
    anchor: "parallel-credential",
    label: "Parallel credential",
    scope: "This device",
    terms: "Parallel search key",
  },
  {
    id: "permissions",
    anchor: "trace-sharing",
    label: "Trace sharing",
    scope: "This device",
    terms: "privacy data share session traces",
  },
  {
    id: "workspaces",
    anchor: "project-folders",
    label: "Working folders",
    scope: "Selected project",
    terms: "working folder file access",
  },
  {
    id: "compute",
    anchor: "compute-runtimes",
    label: "Compute runtimes",
    scope: "Compute",
    terms: "runtime local python R",
  },
  {
    id: "compute",
    anchor: "compute-gpu",
    label: "GPU credentials",
    scope: "Compute",
    terms: "GPU provider accelerator",
  },
]

export function findSettings(query: string, panelLabel: (id: SettingsPanelId) => string): Choice[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const panels = SETTINGS_PANELS.map((panel) => ({
    id: panel.id,
    label: panelLabel(panel.id),
    scope: "",
    terms: panel.title,
  }))
  return [...shortcuts, ...panels]
    .map((choice) => {
      const title = choice.label.toLowerCase()
      const text = [title, choice.terms, panelLabel(choice.id)].join(" ").toLowerCase()
      const rank = words.every((word) => title.includes(word)) ? 0 : 1
      return { choice, rank: words.every((word) => text.includes(word)) ? rank : 2 }
    })
    .filter(({ rank }) => rank < 2)
    .sort((a, b) => a.rank - b.rank)
    .map(({ choice }) => choice)
}

export const SettingsFinder: ParentComponent<{ open: (destination: SettingsDestination) => void }> = (props) => {
  const language = useLanguage()
  const [query, setQuery] = createSignal("")
  const results = createMemo(() => findSettings(query(), (id) => language.t(`settings.shell.panel.${id}`)))
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined

  const keydown = (event: KeyboardEvent) => {
    if (!query().trim()) return
    const buttons = Array.from(list?.querySelectorAll("button") ?? [])
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (event.key === "Escape") {
      setQuery("")
      input?.focus()
    } else if (event.key === "ArrowDown") {
      buttons[Math.min(index + 1, buttons.length - 1)]?.focus()
    } else if (event.key === "ArrowUp") {
      if (index <= 0) input?.focus()
      else buttons[index - 1]?.focus()
    } else if (event.key === "Enter" && event.target === input && results()[0]) {
      props.open(results()[0]!)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div
      class="settings-nav__finder"
      on:keydown={keydown}
      data-dialog-escape-scope={query().trim() ? "true" : undefined}
    >
      <label class="settings-nav__search">
        <Icon name="magnifying-glass" size="small" />
        <input
          ref={input}
          type="search"
          placeholder="Find a setting"
          aria-label="Find a setting"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <Show when={query().trim()} fallback={props.children}>
        <div ref={list} class="settings-nav__section">
          <span class="settings-nav__label" role="status">
            {results().length ? `${results().length} matching settings` : "No matching settings"}
          </span>
          <For each={results()}>
            {(item) => (
              <button class="settings-nav__item settings-nav__result" type="button" onClick={() => props.open(item)}>
                <span>{item.label}</span>
                <Show when={item.anchor}>
                  <small>
                    {language.t(`settings.shell.panel.${item.id}`)} · {item.scope}
                  </small>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
