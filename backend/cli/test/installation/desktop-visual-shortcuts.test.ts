import { expect, test } from "bun:test"
import { forwardedKey, shouldForward } from "../../../../frontend/desktop/src/visual/shortcuts.mjs"

const key = (value: string, flags: Record<string, boolean> = {}, type = "keyDown") => ({
  type,
  key: value,
  code: /^[a-z]$/i.test(value) ? `Key${value.toUpperCase()}` : value,
  shift: false,
  control: false,
  alt: false,
  meta: false,
  isAutoRepeat: false,
  modifiers: Object.keys(flags).filter((name) => flags[name]),
  ...flags,
})
const person = { control: "person" as const, busy: false, platform: "linux" }

test("the person's workspace shortcuts leave the page for the workspace", () => {
  expect(shouldForward(key("k", { control: true }), person)).toBe(true)
  expect(shouldForward(key("k", { control: true }, "keyUp"), person)).toBe(true)
  expect(shouldForward(key("k", { meta: true }), { ...person, platform: "darwin" })).toBe(true)
  expect(shouldForward(key("=", { control: true }), person)).toBe(true)
  expect(shouldForward(key("1", { alt: true }), person)).toBe(true)
})

test("in-page editing combos always stay in the page", () => {
  for (const letter of ["c", "v", "x", "a", "z", "y"]) {
    expect(shouldForward(key(letter, { control: true }), person)).toBe(false)
    expect(shouldForward(key(letter, { meta: true }), { ...person, platform: "darwin" })).toBe(false)
  }
  expect(shouldForward(key("Z", { control: true, shift: true }), person)).toBe(false)
  // A non-Latin layout: the physical key decides.
  expect(shouldForward({ ...key("я", { control: true }), code: "KeyZ" }, person)).toBe(false)
})

test("nothing is forwarded while the agent drives or a command is in flight", () => {
  // Input the agent dispatches through the DevTools Protocol may reach this hook too.
  expect(shouldForward(key("k", { control: true }), { ...person, control: "agent" })).toBe(false)
  expect(shouldForward(key("k", { control: true }), { ...person, busy: true })).toBe(false)
  expect(shouldForward(key("k", { control: true, shift: true }), { ...person, control: "agent" })).toBe(false)
})

test("plain typing, lone modifiers and Alt outside Linux stay in the page", () => {
  expect(shouldForward(key("k"), person)).toBe(false)
  expect(shouldForward(key("K", { shift: true }), person)).toBe(false)
  expect(shouldForward(key("Control", { control: true }), person)).toBe(false)
  expect(shouldForward(key("Alt", { alt: true }), person)).toBe(false)
  expect(shouldForward(key("1", { alt: true }), { ...person, platform: "darwin" })).toBe(false)
  expect(shouldForward({ ...key("k", { control: true }), type: "char" }, person)).toBe(false)
})

test("a forwarded key keeps its type and modifiers in sendInputEvent's terms", () => {
  expect(forwardedKey(key("k", { control: true, isAutoRepeat: true }))).toEqual({
    type: "keyDown",
    keyCode: "k",
    modifiers: ["control", "isAutoRepeat"],
  })
  expect(forwardedKey(key("+", { control: true, shift: true }, "keyUp"))).toEqual({
    type: "keyUp",
    keyCode: "Plus",
    modifiers: ["shift", "control"],
  })
  expect(forwardedKey(key("ArrowLeft", { alt: true })).keyCode).toBe("Left")
  expect(forwardedKey(key(" ", { control: true })).keyCode).toBe("Space")
  expect(forwardedKey(key("F", { control: true, shift: true })).keyCode).toBe("f")
})

test("moving and deleting by word or line with Ctrl or Cmd stays in the page", () => {
  for (const name of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Backspace", "Delete", "Home", "End"]) {
    expect(shouldForward(key(name, { control: true }), person)).toBe(false)
    expect(shouldForward(key(name, { control: true, shift: true }), person)).toBe(false)
    expect(shouldForward(key(name, { meta: true }), { ...person, platform: "darwin" })).toBe(false)
  }
  // Without Ctrl or Cmd they were never the workspace's; other named keys still go.
  expect(shouldForward(key("ArrowLeft", { alt: true }), person)).toBe(true)
  expect(shouldForward(key("PageDown", { control: true }), person)).toBe(true)
})
