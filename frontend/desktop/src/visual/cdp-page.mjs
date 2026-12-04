// Scripts the DevTools-Protocol executor runs inside a visual page, sent as
// source. The isolated-world functions cannot be changed by the page's own
// scripts, and each must be self-contained. No Electron import: tested from bun.

/**
 * @param {{ tagName: string, type?: string, value?: unknown, textContent?: string | null,
 *   rect: { x: number, y: number, width: number, height: number } }[]} elements
 */
export function describeElements(elements) {
  return elements.map((el) => {
    const tag = String(el.tagName).toLowerCase()
    const text = String(el.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500)
    const { x, y, width, height } = el.rect
    /** @type {{ tag: string, text: string, box: object, value?: string }} */
    const out = { tag, text, box: { x, y, width, height } }
    const password = tag === "input" && String(el.type ?? "").toLowerCase() === "password"
    if (el.value !== undefined && el.value !== null && !password) out.value = String(el.value).slice(0, 500)
    return out
  })
}

/**
 * Every element a model-given selector names, in document order. Plain CSS goes to
 * querySelectorAll unchanged; `<css>:has-text("…")` and `text="…"` / `text=…` match
 * the innermost visible elements whose visible text (hidden descendants left out)
 * contains the string (case-insensitive, whitespace-collapsed); never <html> or
 * <body>, so text found only in hidden elements matches nothing. Self-contained: its source is sent into the page beside
 * the script that uses it. A selector that is no CSS throws "Not a valid selector".
 * @param {string} selector
 */
export function findAll(selector) {
  const invalid = () =>
    new Error(
      `Not a valid selector: ${selector}. Use CSS (e.g. a[href*="login"]) or text="Log in" / a:has-text("Log in").`,
    )
  const unquote = (raw) => {
    const t = raw.trim()
    const q = t[0]
    return (q === '"' || q === "'") && t.length > 1 && t[t.length - 1] === q
      ? t.slice(1, -1).replace(/\\(.)/g, "$1")
      : t
  }
  const hasText = /^([\s\S]*?):has-text\(\s*((?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))\s*\)\s*$/.exec(selector)
  const bare = /^\s*text=([\s\S]*)$/.exec(selector)
  if (!hasText && !bare) {
    try {
      return Array.from(document.querySelectorAll(selector))
    } catch {
      throw invalid()
    }
  }
  const css = hasText ? hasText[1].trim() : ""
  // Read through this world's prototypes: a form's named controls shadow the
  // form's own properties (<input name="parentElement"> would make a cycle).
  const getter = (name) => {
    for (let proto = window.Element.prototype; proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, name)
      if (own?.get) return own.get
    }
  }
  const [parentOf, typeOf, nameOf, childrenOf] = ["parentElement", "nodeType", "localName", "childNodes"].map(getter)
  const words = (text) => text.replace(/\s+/g, " ").trim().toLowerCase()
  const needle = words(unquote(hasText ? hasText[2] : bare[1]))
  let pool
  try {
    pool = Array.from(document.querySelectorAll(css || "*"))
  } catch {
    throw invalid()
  }
  const visible = (el) => {
    for (let node = el; node && typeOf.call(node) === 1; node = parentOf.call(node)) {
      if (/^(script|style|noscript|template|head)$/i.test(nameOf.call(node))) return false
      const style = window.getComputedStyle(node)
      if (style.display === "none" || style.visibility === "hidden") return false
    }
    return true
  }
  // An element's visible text: its text nodes and its children's, leaving out
  // what is not drawn (display:none, visibility:hidden, scripts and styles).
  const shown = new Map()
  const textIn = (el) => {
    if (shown.has(el)) return shown.get(el)
    let out = ""
    const style = window.getComputedStyle(el)
    if (/^(script|style|noscript|template|head)$/i.test(nameOf.call(el)) || style.display === "none") out = ""
    else {
      const kids = childrenOf.call(el)
      for (let i = 0; i < kids.length; i++) {
        const type = typeOf.call(kids[i])
        // A text node has no named controls to shadow its data.
        if (type === 3 && style.visibility !== "hidden") out += kids[i].data
        else if (type === 1) out += textIn(kids[i])
      }
    }
    shown.set(el, out)
    return out
  }
  const matches = pool.filter(
    (el) => !/^(html|body)$/i.test(nameOf.call(el)) && visible(el) && words(textIn(el)).includes(needle),
  )
  const outer = new Set()
  for (const el of matches) {
    for (let up = parentOf.call(el); up && !outer.has(up); up = parentOf.call(up)) outer.add(up)
  }
  return matches.filter((el) => !outer.has(el))
}

/** @param {string} selector @param {typeof findAll} find */
function gatherElements(selector, find) {
  return find(selector)
    .slice(0, 50)
    .map((el) => {
      const r = el.getBoundingClientRect()
      return {
        tagName: el.tagName,
        type: el.type,
        value: el.value,
        textContent: el.textContent,
        rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      }
    })
}

/** The viewport (selector null), or the box of the first match, scrolled into view when asked. */
function locate(selector, scroll, find) {
  const view = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    dpr: window.devicePixelRatio || 1,
  })
  if (selector === null) {
    const v = view()
    return { box: { x: 0, y: 0, width: v.width, height: v.height }, view: v }
  }
  const el = find(selector)[0]
  if (!el) return { box: null, view: view() }
  if (scroll) el.scrollIntoView({ block: "nearest", inline: "nearest" })
  const r = el.getBoundingClientRect()
  return { box: { x: r.x, y: r.y, width: r.width, height: r.height }, view: view() }
}

function focusElement() {
  this.focus()
}

export const FOCUS = focusElement.toString()

// Two animation frames, waited for here because the page cannot replace this
// world's requestAnimationFrame (a time-control harness often does in its own).
// Bounded, so a page that never paints is still captured instead of timing out.
// True when both frames came, false when the limit ran out first.
function twoFrames(limitMs) {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(false), limitMs)
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        window.clearTimeout(timer)
        resolve(true)
      }),
    )
  })
}

export const FRAME_WAIT_MS = 1_000
export const TWO_FRAMES = `(${twoFrames})(${FRAME_WAIT_MS})`

/** Every match's tag, text, box and value (never a password's), at most 50. */
export const describeExpression = (selector) =>
  `(${describeElements})((${gatherElements})(${JSON.stringify(selector)}, ${findAll}))`

/** @param {string | null} selector @param {boolean} scroll */
export const locateExpression = (selector, scroll) => `(${locate})(${JSON.stringify(selector)}, ${scroll}, ${findAll})`

/** The first match, as an object handle (evaluate with returnByValue: false). */
export const queryExpression = (selector) => `((${findAll})(${JSON.stringify(selector)})[0] ?? null)`

// Main-world expressions: the page's own JavaScript lives there, so whatever
// they return is page data.
export const HAS_CLOCK = `typeof window.visualTime?.set === "function"`
export const STATE = `typeof window.visualState === "function" ? window.visualState() : null`
export const setTimeExpression = (t) =>
  `Promise.resolve(window.visualTime.set(${JSON.stringify(t)})).then(() => undefined)`
