// Which keys pressed in a visual page belong to the workspace: its shortcuts
// keep working while the page has focus. Pure module: no Electron import, so it
// is tested from bun.

// Copy, paste, cut, select all, undo and redo belong to whatever has focus in the
// page, and so do moving and deleting by word or line (Ctrl or Cmd with an arrow,
// Backspace, Delete, Home or End).
const EDITING_KEYS = new Set(["a", "c", "v", "x", "y", "z"])
const EDITING_CODES = new Set(["KeyA", "KeyC", "KeyV", "KeyX", "KeyY", "KeyZ"])
const EDITING_NAMED = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End"])
const MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "AltGraph", "Shift", "OS", "Super", "Hyper"])
// KeyboardEvent.key names that differ from Electron's accelerator key codes.
const KEY_CODES = {
  "+": "Plus",
  " ": "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
}

/**
 * Whether a key the page received goes to the workspace instead. Only while the
 * person has control and no agent command is in flight: input the agent sends
 * through the DevTools Protocol may reach the same hook, and agent input must
 * never reach the workspace.
 * @param {{ type: string, key: string, code?: string, control?: boolean, meta?: boolean, alt?: boolean }} input
 * @param {{ control: "agent" | "person", busy: boolean, platform?: string }} context
 */
export function shouldForward(input, { control, busy, platform = process.platform }) {
  if (control !== "person" || busy) return false
  if (input.type !== "keyDown" && input.type !== "keyUp") return false
  if (MODIFIER_KEYS.has(input.key)) return false
  const command = Boolean(input.control || input.meta)
  if (!command && !(platform === "linux" && input.alt)) return false
  if (
    command &&
    (EDITING_KEYS.has(String(input.key).toLowerCase()) ||
      EDITING_CODES.has(input.code ?? "") ||
      EDITING_NAMED.has(input.key))
  )
    return false
  return true
}

/**
 * The key as `webContents.sendInputEvent` takes it.
 * @param {{ type: string, key: string, shift?: boolean, control?: boolean, alt?: boolean, meta?: boolean, isAutoRepeat?: boolean }} input
 * @returns {{ type: "keyDown" | "keyUp", keyCode: string, modifiers: string[] }}
 */
export function forwardedKey(input) {
  const key = String(input.key)
  const keyCode = KEY_CODES[key] ?? (key.length === 1 ? key.toLowerCase() : key)
  const modifiers = ["shift", "control", "alt", "meta", "isAutoRepeat"].filter((name) => input[name])
  return { type: input.type === "keyUp" ? "keyUp" : "keyDown", keyCode, modifiers }
}
