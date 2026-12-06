// Pure builders for the DevTools-Protocol input the agent's `act` sends, and
// the release events that make sure nothing stays pressed when an act stops
// part way. No Electron import: tested from bun.

/** @typedef {{ x: number, y: number, width: number, height: number }} Box */
/** @typedef {{ method: string, params: Record<string, any> }} CdpEvent */

const DRAG_STEPS = 12
const TYPE_CHUNK = 40

// Bits of the `modifiers` field: Alt=1, Ctrl=2, Meta/Command=4, Shift=8.
const MODIFIERS = {
  Alt: { bit: 1, code: "AltLeft", keyCode: 18 },
  Control: { bit: 2, code: "ControlLeft", keyCode: 17 },
  Meta: { bit: 4, code: "MetaLeft", keyCode: 91 },
  Shift: { bit: 8, code: "ShiftLeft", keyCode: 16 },
}

/** @type {Record<string, { code: string, keyCode: number, text?: string }>} */
const KEYS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  " ": { code: "Space", keyCode: 32, text: " " },
}

/** @param {string} key */
function describeKey(key) {
  if (key === "Space") key = " "
  const known = KEYS[key]
  if (known) return { key, ...known }
  if (key.length === 1) {
    const upper = key.toUpperCase()
    if (/[A-Z]/.test(upper)) return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key }
    if (/[0-9]/.test(key)) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key }
    return { key, code: "", keyCode: 0, text: key }
  }
  // F5, Insert and other named keys: sent by name, without text.
  return { key, code: key, keyCode: 0 }
}

/** @param {"mouseMoved" | "mousePressed" | "mouseReleased"} type @param {{ x: number, y: number }} at */
function mouse(type, at, extra = {}) {
  return { method: "Input.dispatchMouseEvent", params: { type, x: at.x, y: at.y, ...extra } }
}

const LEFT_DOWN = { button: "left", buttons: 1 }
const LEFT_UP = { button: "left", buttons: 0 }

/** @param {Box} box */
const centre = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })

/** @param {string} combo e.g. "Enter", "a", "Control+Shift+z" */
function keyEvents(combo) {
  const parts = combo.length > 1 ? combo.split(/\+(?=.)/) : [combo]
  const main = describeKey(parts.pop() ?? "")
  /** @type {CdpEvent[]} */
  const downs = []
  /** @type {CdpEvent[]} */
  const ups = []
  let modifiers = 0
  for (const name of parts) {
    const modifier = MODIFIERS[/** @type {keyof typeof MODIFIERS} */ (name)]
    if (!modifier) throw new Error(`Unknown modifier key: ${name}`)
    modifiers |= modifier.bit
    const params = { key: name, code: modifier.code, windowsVirtualKeyCode: modifier.keyCode }
    downs.push({ method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", ...params, modifiers } })
    ups.unshift({
      method: "Input.dispatchKeyEvent",
      params: { type: "keyUp", ...params, modifiers: modifiers & ~modifier.bit },
    })
  }
  const params = { key: main.key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers }
  // A held modifier turns the key into a shortcut: it must not type its character.
  const text = modifiers === 0 ? main.text : undefined
  downs.push({
    method: "Input.dispatchKeyEvent",
    params:
      text === undefined
        ? { type: "rawKeyDown", ...params }
        : { type: "keyDown", ...params, text, unmodifiedText: text },
  })
  ups.unshift({ method: "Input.dispatchKeyEvent", params: { type: "keyUp", ...params } })
  return [...downs, ...ups]
}

// Runs in the page's isolated world, on the target element (`this`). Setting
// `value` from the isolated world goes around a framework's value tracker, so
// the input and change events below are seen as a real change.
function setValue(value) {
  this.value = value
  this.dispatchEvent(new Event("input", { bubbles: true }))
  this.dispatchEvent(new Event("change", { bubbles: true }))
}

export const SET_VALUE = setValue.toString()

/**
 * The browser's `type`: what a person does to replace a field's text. Select
 * all (Control+A, carried out by the editor's selectAll command whatever the
 * platform), then one key per character, so the page's key handlers and
 * autocomplete run as for a person and the selection is replaced. A control
 * character (a new line, a tab) goes in as text, never as its key: Enter would
 * submit a form, Tab would move the focus. `piece` marks where each run of
 * TYPE_CHUNK characters starts (the select-all starts the first); the caller
 * checks the focus before each.
 * @param {string} text
 * @returns {(CdpEvent & { piece?: true })[]}
 */
export function replaceTextEvents(text) {
  const all = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: MODIFIERS.Control.bit }
  /** @type {(CdpEvent & { piece?: true })[]} */
  const events = [
    { method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", ...all, commands: ["selectAll"] }, piece: true },
    { method: "Input.dispatchKeyEvent", params: { type: "keyUp", ...all } },
  ]
  let count = 0
  for (const char of Array.from(text)) {
    const piece = count > 0 && count % TYPE_CHUNK === 0 ? { piece: /** @type {true} */ (true) } : {}
    count++
    if (/[\u0000-\u001f\u007f]/.test(char)) {
      events.push({ method: "Input.insertText", params: { text: char }, ...piece })
      continue
    }
    events.push({
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: char, text: char, unmodifiedText: char },
      ...piece,
    })
    events.push({ method: "Input.dispatchKeyEvent", params: { type: "keyUp", key: char } })
  }
  return events
}

/**
 * The events an act sends, in order. `set` gives one Runtime.callFunctionOn;
 * the caller adds the element's `objectId`.
 * @param {{ kind: string, label?: string, text?: string, key?: string, value?: string, dx?: number, dy?: number }} act
 * @param {Box} box
 * @param {Box} [toBox] the drop target of a drag
 * @returns {CdpEvent[]}
 */
export function inputEvents(act, box, toBox) {
  const at = centre(box)
  switch (act.kind) {
    case "click":
      return [
        mouse("mouseMoved", at, { button: "none", buttons: 0 }),
        mouse("mousePressed", at, { ...LEFT_DOWN, clickCount: 1 }),
        mouse("mouseReleased", at, { ...LEFT_UP, clickCount: 1 }),
      ]
    case "hover":
      return [mouse("mouseMoved", at, { button: "none", buttons: 0 })]
    case "dblclick":
      return [
        mouse("mouseMoved", at, { button: "none", buttons: 0 }),
        mouse("mousePressed", at, { ...LEFT_DOWN, clickCount: 1 }),
        mouse("mouseReleased", at, { ...LEFT_UP, clickCount: 1 }),
        mouse("mousePressed", at, { ...LEFT_DOWN, clickCount: 2 }),
        mouse("mouseReleased", at, { ...LEFT_UP, clickCount: 2 }),
      ]
    case "drag": {
      if (!toBox) throw new Error("A drag needs a target")
      const end = centre(toBox)
      const moves = []
      for (let i = 1; i <= DRAG_STEPS; i++) {
        const point =
          i === DRAG_STEPS
            ? end
            : { x: at.x + ((end.x - at.x) * i) / DRAG_STEPS, y: at.y + ((end.y - at.y) * i) / DRAG_STEPS }
        moves.push(mouse("mouseMoved", point, LEFT_DOWN))
      }
      return [
        mouse("mouseMoved", at, { button: "none", buttons: 0 }),
        mouse("mousePressed", at, { ...LEFT_DOWN, clickCount: 1 }),
        ...moves,
        mouse("mouseReleased", end, { ...LEFT_UP, clickCount: 1 }),
      ]
    }
    case "scroll":
      return [
        {
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseWheel", x: at.x, y: at.y, deltaX: act.dx ?? 0, deltaY: act.dy ?? 0 },
        },
      ]
    case "key":
      if (!act.key) throw new Error("act key needs `key`")
      return keyEvents(act.key)
    case "type": {
      const text = act.text ?? ""
      const events = []
      for (let i = 0; i < text.length; i += TYPE_CHUNK) {
        events.push({ method: "Input.insertText", params: { text: text.slice(i, i + TYPE_CHUNK) } })
      }
      return events
    }
    case "set":
      return [
        {
          method: "Runtime.callFunctionOn",
          params: {
            functionDeclaration: SET_VALUE,
            arguments: [{ value: String(act.value ?? "") }],
            awaitPromise: true,
            returnByValue: true,
          },
        },
      ]
    default:
      throw new Error(`Unknown act kind: ${act.kind}`)
  }
}

/**
 * Release events for whatever `sent` left pressed: a mouseReleased at the last
 * pointer position for each button still down, and a keyUp for each key still
 * held, the last pressed first.
 * @param {CdpEvent[]} sent
 * @returns {CdpEvent[]}
 */
export function releaseFor(sent) {
  /** @type {Set<string>} */
  const buttons = new Set()
  /** @type {Map<string, Record<string, any>>} */
  const keys = new Map()
  let at = { x: 0, y: 0 }
  for (const { method, params } of sent) {
    if (method === "Input.dispatchMouseEvent") {
      if (typeof params.x === "number" && typeof params.y === "number") at = { x: params.x, y: params.y }
      if (params.type === "mousePressed") buttons.add(params.button)
      else if (params.type === "mouseReleased") buttons.delete(params.button)
    } else if (method === "Input.dispatchKeyEvent") {
      if (params.type === "keyDown" || params.type === "rawKeyDown") {
        keys.delete(params.key)
        keys.set(params.key, params)
      } else if (params.type === "keyUp") keys.delete(params.key)
    }
  }
  return [
    ...[...buttons].map((button) => mouse("mouseReleased", at, { button, buttons: 0, clickCount: 1 })),
    ...[...keys.values()].reverse().map((down) => ({
      method: "Input.dispatchKeyEvent",
      params: {
        type: "keyUp",
        key: down.key,
        code: down.code,
        windowsVirtualKeyCode: down.windowsVirtualKeyCode,
        modifiers: 0,
      },
    })),
  ]
}
