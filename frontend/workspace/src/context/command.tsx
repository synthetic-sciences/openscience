import { createEffect, createMemo, onCleanup, onMount, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "@synsci/ui/context"
import { useDialog } from "@synsci/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { Persist, persisted } from "@/utils/persist"

const IS_MAC = typeof navigator === "object" && /(Mac|iPod|iPhone|iPad)/.test(navigator.platform)

const SUGGESTED_PREFIX = "suggested."

function actionId(id: string) {
  if (!id.startsWith(SUGGESTED_PREFIX)) return id
  return id.slice(SUGGESTED_PREFIX.length)
}

function normalizeKey(key: string) {
  if (key === ",") return "comma"
  if (key === "+") return "plus"
  if (key === " ") return "space"
  return key.toLowerCase()
}

function signature(key: string, ctrl: boolean, meta: boolean, shift: boolean, alt: boolean) {
  const mask = (ctrl ? 1 : 0) | (meta ? 2 : 0) | (shift ? 4 : 0) | (alt ? 8 : 0)
  return `${key}:${mask}`
}

// Shift changes `event.key` for symbol keys (Shift+` reports "~" on US layouts),
// so a binding written as ctrl+shift+` never matched. The physical key code is
// layout-stable for the one symbol key we bind.
function eventKey(event: KeyboardEvent) {
  if (event.code === "Backquote") return "`"
  return normalizeKey(event.key)
}

function signatureFromEvent(event: KeyboardEvent) {
  return signature(eventKey(event), event.ctrlKey, event.metaKey, event.shiftKey, event.altKey)
}

export type KeybindConfig = string

export interface Keybind {
  key: string
  ctrl: boolean
  meta: boolean
  shift: boolean
  alt: boolean
}

export interface CommandOption {
  id: string
  title: string
  description?: string
  category?: string
  keybind?: KeybindConfig
  slash?: string
  suggested?: boolean
  disabled?: boolean
  onSelect?: (source?: "palette" | "keybind" | "slash") => void
  onHighlight?: () => (() => void) | void
}

export type CommandCatalogItem = {
  title: string
  description?: string
  category?: string
  keybind?: KeybindConfig
  slash?: string
}

export function parseKeybind(config: string): Keybind[] {
  if (!config || config === "none") return []

  return config.split(",").map((combo) => {
    const parts = combo.trim().toLowerCase().split("+")
    const keybind: Keybind = {
      key: "",
      ctrl: false,
      meta: false,
      shift: false,
      alt: false,
    }

    for (const part of parts) {
      switch (part) {
        case "ctrl":
        case "control":
          keybind.ctrl = true
          break
        case "meta":
        case "cmd":
        case "command":
          keybind.meta = true
          break
        case "mod":
          if (IS_MAC) keybind.meta = true
          else keybind.ctrl = true
          break
        case "alt":
        case "option":
          keybind.alt = true
          break
        case "shift":
          keybind.shift = true
          break
        default:
          keybind.key = part
          break
      }
    }

    return keybind
  })
}

export function matchKeybind(keybinds: Keybind[], event: KeyboardEvent): boolean {
  const key = eventKey(event)

  for (const kb of keybinds) {
    const keyMatch = kb.key === key
    const ctrlMatch = kb.ctrl === (event.ctrlKey || false)
    const metaMatch = kb.meta === (event.metaKey || false)
    const shiftMatch = kb.shift === (event.shiftKey || false)
    const altMatch = kb.alt === (event.altKey || false)

    if (keyMatch && ctrlMatch && metaMatch && shiftMatch && altMatch) {
      return true
    }
  }

  return false
}

export function formatKeybind(config: string): string {
  if (!config || config === "none") return ""

  const keybinds = parseKeybind(config)
  if (keybinds.length === 0) return ""

  const kb = keybinds[0]
  const parts: string[] = []

  if (kb.ctrl) parts.push(IS_MAC ? "⌃" : "Ctrl")
  if (kb.alt) parts.push(IS_MAC ? "⌥" : "Alt")
  if (kb.shift) parts.push(IS_MAC ? "⇧" : "Shift")
  if (kb.meta) parts.push(IS_MAC ? "⌘" : "Meta")

  if (kb.key) {
    const keys: Record<string, string> = {
      arrowup: "↑",
      arrowdown: "↓",
      arrowleft: "←",
      arrowright: "→",
      comma: ",",
      plus: "+",
      space: "Space",
    }
    const key = kb.key.toLowerCase()
    const displayKey = keys[key] ?? (key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1))
    parts.push(displayKey)
  }

  return IS_MAC ? parts.join("") : parts.join("+")
}

// Availability changes by route and platform. Include inactive actions in
// conflict checks so a shortcut assigned on Home also works inside a project.
export const workspaceShortcuts: Record<string, Pick<CommandCatalogItem, "title" | "keybind">> = {
  "project.files": { title: "Open project files", keybind: "mod+shift+f" },
  "project.compute": { title: "Open project compute" },
  "project.autoresearch": { title: "Open project autoresearch" },
  "session.changes": { title: "Open changes", keybind: "mod+shift+d" },
  "session.sidechat": { title: "Open side chat", keybind: "mod+;" },
  "session.tasks": { title: "Open background tasks" },
  "session.browser": { title: "Open browser", keybind: "mod+shift+b" },
  "settings.open": { title: "Open settings" },
  "project.home": { title: "Back to projects" },
  "terminal.toggle": { title: "Toggle terminal", keybind: "ctrl+`" },
  "terminal.new": { title: "New terminal", keybind: "ctrl+shift+`" },
  "workspace.reopen": { title: "Reopen closed tab", keybind: "mod+shift+t" },
}

export function recordShortcut(event: KeyboardEvent) {
  const key = eventKey(event)
  if (
    !(event.metaKey || event.ctrlKey) ||
    event.isComposing ||
    event.getModifierState?.("AltGraph") ||
    !/^(?:[a-z0-9]|f(?:[1-9]|1[0-2])|comma|plus|space|[;./'=\-`])$/u.test(key)
  )
    return
  if (
    !event.shiftKey &&
    !event.altKey &&
    ["a", "c", "f", "k", "l", "n", "q", "r", "s", "v", "w", "x", "y", "z"].includes(key)
  )
    return
  if (event.shiftKey && !event.altKey && ["c", "v", "z"].includes(key)) return
  return [event.ctrlKey && "ctrl", event.metaKey && "meta", event.shiftKey && "shift", event.altKey && "alt", key]
    .filter(Boolean)
    .join("+")
}

export function shortcutConflicts(action: string, value: string, custom: (id: string) => string | undefined) {
  const keys = (config: string) =>
    parseKeybind(config).map((kb) => signature(kb.key, kb.ctrl, kb.meta, kb.shift, kb.alt))
  const requested = new Set(keys(value))
  return Object.entries(workspaceShortcuts).flatMap(([id, option]) => {
    if (id === action) return []
    const current = custom(id) ?? option.keybind
    if (!current) return []
    const remaining = current
      .split(",")
      .filter((part) => !keys(part).some((key) => requested.has(key)))
      .join(",")
    return remaining === current ? [] : [{ id, title: option.title, remaining: remaining || "none" }]
  })
}

export const { use: useCommand, provider: CommandProvider } = createSimpleContext({
  name: "Command",
  init: () => {
    const dialog = useDialog()
    const settings = useSettings()
    const language = useLanguage()
    const [store, setStore] = createStore({
      registrations: [] as Accessor<CommandOption[]>[],
      suspendCount: 0,
    })

    const [catalog, setCatalog, _, catalogReady] = persisted(
      Persist.global("command.catalog.v1"),
      createStore<Record<string, CommandCatalogItem>>({}),
    )

    const bind = (id: string, def: KeybindConfig | undefined) => {
      const custom = settings.keybinds.get(actionId(id))
      const config = custom ?? def
      if (!config || config === "none") return
      return config
    }

    const registered = createMemo(() => {
      const seen = new Set<string>()
      const all: CommandOption[] = []

      for (const reg of store.registrations) {
        for (const opt of reg()) {
          if (seen.has(opt.id)) continue
          seen.add(opt.id)
          all.push({ ...opt, keybind: opt.keybind ?? workspaceShortcuts[opt.id]?.keybind })
        }
      }

      return all
    })

    createEffect(() => {
      if (!catalogReady()) return

      for (const opt of registered()) {
        const id = actionId(opt.id)
        setCatalog(id, {
          title: opt.title,
          description: opt.description,
          category: opt.category,
          keybind: opt.keybind,
          slash: opt.slash,
        })
      }
    })

    const catalogOptions = createMemo(() => Object.entries(catalog).map(([id, meta]) => ({ id, ...meta })))

    const options = createMemo(() => {
      const resolved = registered().map((opt) => ({
        ...opt,
        keybind: bind(opt.id, opt.keybind),
      }))

      const suggested = resolved.filter((x) => x.suggested && !x.disabled)

      return [
        ...suggested.map((x) => ({
          ...x,
          id: SUGGESTED_PREFIX + x.id,
          category: language.t("command.category.suggested"),
        })),
        ...resolved,
      ]
    })

    const suspended = () => store.suspendCount > 0

    const keymap = createMemo(() => {
      const map = new Map<string, CommandOption>()
      for (const option of options()) {
        if (option.id.startsWith(SUGGESTED_PREFIX)) continue
        if (option.disabled) continue
        if (!option.keybind) continue

        const keybinds = parseKeybind(option.keybind)
        for (const kb of keybinds) {
          if (!kb.key) continue
          const sig = signature(kb.key, kb.ctrl, kb.meta, kb.shift, kb.alt)
          if (map.has(sig)) continue
          map.set(sig, option)
        }
      }
      return map
    })

    const run = (id: string, source?: "palette" | "keybind" | "slash") => {
      for (const option of options()) {
        if (option.id === id || option.id === "suggested." + id) {
          option.onSelect?.(source)
          return
        }
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (suspended() || dialog.active || event.defaultPrevented || event.isComposing) return

      const sig = signatureFromEvent(event)
      const option = keymap().get(sig)
      if (!option) return
      event.preventDefault()
      option.onSelect?.("keybind")
    }

    onMount(() => {
      document.addEventListener("keydown", handleKeyDown)
    })

    onCleanup(() => {
      document.removeEventListener("keydown", handleKeyDown)
    })

    return {
      register(cb: () => CommandOption[]) {
        const results = createMemo(cb)
        setStore("registrations", (arr) => [results, ...arr])
        onCleanup(() => {
          setStore("registrations", (arr) => arr.filter((x) => x !== results))
        })
      },
      trigger(id: string, source?: "palette" | "keybind" | "slash") {
        run(id, source)
      },
      keybind(id: string) {
        const base = actionId(id)
        const option = options().find((x) => actionId(x.id) === base)
        if (option?.keybind) return formatKeybind(option.keybind)

        const meta = catalog[base]
        const config = bind(base, meta?.keybind)
        if (!config) return ""
        return formatKeybind(config)
      },
      keybinds(enabled: boolean) {
        setStore("suspendCount", (count) => count + (enabled ? -1 : 1))
      },
      suspended,
      get catalog() {
        return catalogOptions()
      },
      get options() {
        return options()
      },
    }
  },
})
