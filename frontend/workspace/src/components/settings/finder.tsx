import { For, Show, createMemo, createSignal, type ParentComponent } from "solid-js"
import { Icon } from "@synsci/ui/icon"
import { formatKeybind } from "@/context/command"
import { useLanguage } from "@/context/language"
import { SETTINGS_PANELS, findPanel, type SettingsPanelId } from "./registry"

export type SettingsDestination = { id: SettingsPanelId; anchor?: string }
type Choice = SettingsDestination & { label: string; scope: string; terms?: string }

const keywords: Partial<Record<SettingsPanelId, string>> = {
  browser:
    "website navigation history sign-ins cookies domains research sites browser profiles personal work institution",
  connectors: "MCP integration server",
  permissions: "trust approvals folders tools",
  sandbox: "isolation terminal commands",
  storage: "data directory location cache files",
  usage: "cost spending tokens",
}

const shortcuts: Choice[] = [
  {
    id: "general",
    anchor: "keyboard-shortcuts",
    label: "Keyboard shortcuts",
    scope: "This device",
    terms: "keybind keyboard customize keys conflicts hotkeys",
  },
  {
    id: "general",
    anchor: "appearance",
    label: "Appearance",
    scope: "This device",
    terms: "theme color scheme light dark mode language compact comfortable workspace density spacing",
  },
  {
    id: "general",
    anchor: "notifications",
    label: "System notifications",
    scope: "This device",
    terms:
      "response ready alert errors permissions agent approvals and questions test notification previews show names in alerts lock screen",
  },
  {
    id: "general",
    anchor: "sounds",
    label: "Sound effects",
    scope: "This device",
    terms: "play sound volume audio mute permission requests",
  },
  {
    id: "general",
    anchor: "updates",
    label: "Updates",
    scope: "This device",
    terms: "update release notes version startup",
  },
  {
    id: "subagents",
    anchor: "subagent-defaults",
    label: "Subagent models",
    scope: "This device",
    terms: "subagents worker model deep fast",
  },
  {
    id: "subagents",
    anchor: "subagent-limits",
    label: "Subagent limits",
    scope: "This device",
    terms: "subagents bounded runs allowance budget deadline",
  },
  {
    id: "subagents",
    anchor: "agent-messages",
    label: "Messages between agents",
    scope: "This device",
    terms: "subagents send message collaborate experimental",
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
    anchor: "chatgpt-accounts",
    label: "ChatGPT accounts",
    scope: "This device",
    terms: "Codex subscription sign in sign-in device code account profile",
  },
  {
    id: "models",
    anchor: "anthropic-keys",
    label: "Anthropic API keys",
    scope: "This device",
    terms: "Claude profile key endpoint base URL",
  },
  {
    id: "models",
    anchor: "research-search",
    label: "Web search",
    scope: "Firecrawl / Exa",
    terms: "Firecrawl Exa web search research provider",
  },
  {
    id: "credentials",
    anchor: "nvidia-credential",
    label: "NVIDIA API",
    scope: "This device",
    terms: "NVIDIA key NIM",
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
    anchor: "exa-credential",
    label: "Exa credential",
    scope: "This device",
    terms: "Exa search key",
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
    terms: "working folder file access project color icon",
  },
  {
    id: "compute",
    anchor: "compute-runtimes",
    label: "Compute runtimes",
    scope: "",
    terms: "runtime local python R",
  },
  {
    id: "compute",
    anchor: "compute-sandboxes",
    label: "Cloud sandboxes",
    scope: "",
    terms: "modal",
  },
  {
    id: "compute",
    anchor: "compute-gpu",
    label: "GPU credentials",
    scope: "",
    terms: "GPU provider accelerator",
  },
]

export function findSettings(query: string, panelLabel: (id: SettingsPanelId) => string, webSearch?: string): Choice[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const exact = words.join(" ")
  const panels = SETTINGS_PANELS.map((panel) => ({
    id: panel.id,
    label: panelLabel(panel.id),
    scope: "",
    terms: [panel.title, keywords[panel.id]].join(" "),
  }))
  return [...shortcuts, ...panels]
    .map((item) => {
      const choice =
        webSearch && "anchor" in item && item.anchor === "research-search" ? { ...item, label: webSearch } : item
      const title = choice.label.toLowerCase()
      const text = [title, choice.terms, panelLabel(choice.id)].join(" ").toLowerCase()
      const rank = title === exact ? -1 : words.every((word) => title.includes(word)) ? 0 : 1
      return { choice, rank: words.every((word) => text.includes(word)) ? rank : 2 }
    })
    .filter(({ rank }) => rank < 2)
    .sort((a, b) => a.rank - b.rank)
    .map(({ choice }) => choice)
}

export const SettingsFinder: ParentComponent<{ open: (destination: SettingsDestination) => void }> = (props) => {
  const language = useLanguage()
  const [query, setQuery] = createSignal("")
  const results = createMemo(() =>
    findSettings(query(), (id) => language.t(`settings.shell.panel.${id}`), language.t("settings.search.title")),
  )
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined

  const clear = () => {
    setQuery("")
    input?.focus()
    list?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" })
  }

  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape"].includes(event.key)) return
    const buttons = Array.from(list?.querySelectorAll("button") ?? [])
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (event.key === "Escape" && query()) {
      clear()
    } else if (event.key === "ArrowDown") {
      buttons[Math.min(index + 1, buttons.length - 1)]?.focus()
    } else if (event.key === "ArrowUp") {
      if (index <= 0) input?.focus()
      else buttons[index - 1]?.focus()
    } else if (event.key === "Home" && index >= 0) {
      buttons[0]?.focus()
    } else if (event.key === "End" && index >= 0) {
      buttons.at(-1)?.focus()
    } else if (event.key === "Enter" && event.target === input && results()[0]) {
      props.open(results()[0]!)
    } else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div class="settings-nav__finder" on:keydown={keydown} data-dialog-escape-scope={query() ? "true" : undefined}>
      <div class="settings-nav__search" data-focus-frame>
        <Icon name="magnifying-glass" size="small" />
        <input
          ref={input}
          type="search"
          aria-keyshortcuts="Control+f Meta+f"
          placeholder="Find a setting"
          aria-label="Find a setting"
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <Show when={query()} fallback={<kbd aria-hidden="true">{formatKeybind("mod+f")}</kbd>}>
          <button class="settings-nav__clear" type="button" aria-label="Clear search" onClick={clear}>
            <Icon name="close" size="small" />
          </button>
        </Show>
      </div>
      <div ref={list} class="settings-nav__list">
        <Show when={query().trim()} fallback={props.children}>
          <span class="settings-nav__matches" role="status">
            {results().length === 1
              ? "1 matching setting"
              : results().length
                ? `${results().length} matching settings`
                : "No matching settings"}
          </span>
          <For each={results()}>
            {(item) => (
              <button class="settings-nav__item settings-nav__result" type="button" onClick={() => props.open(item)}>
                <Icon name={findPanel(item.id).icon} size="normal" />
                <span>
                  {item.label}
                  <Show when={item.anchor}>
                    <small>
                      {language.t(`settings.shell.panel.${item.id}`)}
                      {item.scope && ` · ${item.scope}`}
                    </small>
                  </Show>
                </span>
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}
