import { describe, expect, test } from "bun:test"
import { matchKeybind, parseKeybind, recordShortcut, shortcutConflicts } from "./command"

function key(input: { key: string; code?: string; ctrl?: boolean; shift?: boolean; meta?: boolean; alt?: boolean }) {
  return {
    key: input.key,
    code: input.code ?? "",
    ctrlKey: input.ctrl ?? false,
    shiftKey: input.shift ?? false,
    metaKey: input.meta ?? false,
    altKey: input.alt ?? false,
  } as KeyboardEvent
}

describe("matchKeybind", () => {
  test("matches the shifted backtick by physical key, not the layout-shifted symbol", () => {
    const binding = parseKeybind("ctrl+shift+`")
    expect(matchKeybind(binding, key({ key: "~", code: "Backquote", ctrl: true, shift: true }))).toBe(true)
    expect(matchKeybind(binding, key({ key: "`", code: "Backquote", ctrl: true, shift: true }))).toBe(true)
    expect(matchKeybind(binding, key({ key: "`", code: "Backquote", ctrl: true }))).toBe(false)
  })

  test("keeps the unshifted backtick binding and unrelated keys apart", () => {
    const toggle = parseKeybind("ctrl+`")
    expect(matchKeybind(toggle, key({ key: "`", code: "Backquote", ctrl: true }))).toBe(true)
    expect(matchKeybind(toggle, key({ key: "~", code: "Backquote", ctrl: true, shift: true }))).toBe(false)
    expect(matchKeybind(toggle, key({ key: "k", code: "KeyK", ctrl: true }))).toBe(false)
  })
})

describe("workspace shortcut customization", () => {
  test("normalizes punctuation and command aliases while leaving editing and fixed global shortcuts alone", () => {
    expect(recordShortcut(key({ key: ",", ctrl: true }))).toBe("ctrl+comma")
    expect(recordShortcut(key({ key: "~", code: "Backquote", ctrl: true, shift: true }))).toBe("ctrl+shift+`")
    for (const name of ["k", "n", "v", "f", "s"]) {
      expect(recordShortcut(key({ key: name, meta: true }))).toBeUndefined()
      expect(recordShortcut(key({ key: name, ctrl: true }))).toBeUndefined()
    }
    expect(recordShortcut(key({ key: "x" }))).toBeUndefined()
  })
  test("checks effective assignments, preserving alternative bindings when one moves", () => {
    const get = (id: string) => (id === "project.compute" ? "ctrl+q,control+shift+u" : undefined)
    expect(shortcutConflicts("project.files", "ctrl+shift+u", get)).toEqual([
      { id: "project.compute", title: "Open project compute", remaining: "ctrl+q" },
    ])
    expect(shortcutConflicts("project.files", "mod+shift+f", get)).toEqual([])
    expect(shortcutConflicts("session.tasks", "shift+mod+f", get).map((item) => item.id)).toEqual(["project.files"])
    expect(shortcutConflicts("session.tasks", "shift+mod+f", () => "none")).toEqual([])
    expect(shortcutConflicts("session.tasks", "none", get)).toEqual([])
  })
})
