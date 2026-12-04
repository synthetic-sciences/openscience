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

/** Focuses the element; true when the focus landed in it (or in an element inside it). */
function focusElement() {
  this.focus()
  let active = this.ownerDocument?.activeElement
  // Into open shadow roots: the focus may sit inside one under this element.
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  if (active === this) return true
  for (let node = active; node; node = node.parentNode ?? node.host) if (node === this) return true
  return false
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

/** The match at `index` (the first by default), as an object handle (evaluate with returnByValue: false). */
export const queryExpression = (selector, index = 0) =>
  `((${findAll})(${JSON.stringify(selector)})[${Number(index) | 0}] ?? null)`

/**
 * The first match an act of `kind` can use, as Playwright's actionability
 * checks have it: attached; drawn (no display:none, visibility:hidden or
 * opacity 0 on it or above it, a box of some size); enabled for an input; one
 * that can take the focus for type and key; inside the page once scrolled into
 * view, and the element hit at its centre is it or inside it, for a pointer
 * act. Answers its index and box, or why each match failed (no box then).
 * Self-contained, like findAll. `kind`: an act's, or "drop" (a drag's target).
 * @param {string} selector @param {string} kind @param {boolean} scroll @param {typeof findAll} find
 */
function aim(selector, kind, scroll, find) {
  const view = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    dpr: window.devicePixelRatio || 1,
  })
  // Through this world's prototypes, where there are any: a form's named
  // controls shadow the form's own properties.
  const read = (node, name) => {
    for (let proto = window.Element?.prototype; proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, name)
      if (own?.get) return own.get.call(node)
    }
    return node[name]
  }
  const styleOf = (node) => (typeof window.getComputedStyle === "function" ? window.getComputedStyle(node) : undefined)
  const name = (node) => {
    const tag = String(read(node, "localName") ?? node.tagName ?? "element").toLowerCase()
    const id = typeof node.id === "string" && node.id ? `#${node.id}` : ""
    const classes = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean) : []
    return (
      tag +
      id +
      classes
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join("")
    )
  }
  const pointer = kind === "click" || kind === "dblclick" || kind === "drag" || kind === "drop" || kind === "scroll"
  const hits = kind === "click" || kind === "dblclick" || kind === "drag" || kind === "drop"
  const input =
    kind === "click" || kind === "dblclick" || kind === "drag" || kind === "type" || kind === "key" || kind === "set"
  const focusing = kind === "type" || kind === "key"
  // A set writes the value by script: a transparent native control under a
  // styled one (a slider's input) takes it. Anything a person would see needs
  // to be drawn.
  const drawn = kind !== "set"
  const within = (outer, node) => {
    for (let at = node; at; at = at.parentNode ?? at.host) if (at === outer) return true
    return false
  }
  const focusable = (el) => {
    const tag = String(read(el, "localName") ?? el.tagName ?? "").toLowerCase()
    if (/^(input|textarea|select|button|iframe)$/.test(tag)) return el.type !== "hidden"
    if ((tag === "a" || tag === "area") && typeof el.hasAttribute === "function" && el.hasAttribute("href")) return true
    if (typeof el.hasAttribute === "function" && el.hasAttribute("tabindex")) return true
    return read(el, "isContentEditable") === true || Number(el.tabIndex) >= 0
  }
  const why = (el) => {
    if (read(el, "isConnected") === false) return "no longer in the page"
    for (let node = el; node && (node === el || read(node, "nodeType") === 1); node = read(node, "parentElement")) {
      const style = styleOf(node)
      if (style?.display === "none") return "hidden (display: none)"
      if (drawn && style && style.opacity !== "" && Number(style.opacity) === 0) return "transparent (opacity: 0)"
    }
    const own = styleOf(el)
    if (own && (own.visibility === "hidden" || own.visibility === "collapse")) return "hidden (visibility: hidden)"
    const first = el.getBoundingClientRect()
    if (!(first.width > 0 && first.height > 0)) return "zero size"
    if (input) {
      if (el.disabled === true) return "disabled"
      if (typeof el.closest === "function" && el.closest("fieldset[disabled]")) return "disabled"
      if (typeof el.getAttribute === "function" && el.getAttribute("aria-disabled") === "true") return "disabled"
    }
    if (focusing && !focusable(el)) return "cannot take the focus"
    if (focusing && el.readOnly === true) return "read-only"
    return undefined
  }
  const all = find(selector)
  const reasons = []
  for (let index = 0; index < all.length; index++) {
    const el = all[index]
    const reason = why(el)
    if (reason) {
      reasons.push(`${name(el)}: ${reason}`)
      continue
    }
    if (scroll && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest", inline: "nearest" })
    const r = el.getBoundingClientRect()
    const box = { x: r.x, y: r.y, width: r.width, height: r.height }
    const centre = { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    const v = view()
    if (pointer && (centre.x < 0 || centre.y < 0 || centre.x >= v.width || centre.y >= v.height)) {
      reasons.push(`${name(el)}: outside the page`)
      continue
    }
    if (hits) {
      const root = typeof el.getRootNode === "function" ? el.getRootNode() : undefined
      const at = root && root !== document && typeof root.elementFromPoint === "function" ? root : document
      const point = (at === document && window.Document?.prototype.elementFromPoint) || at.elementFromPoint
      const hit = typeof point === "function" ? point.call(at, centre.x, centre.y) : el
      if (hit && hit !== el && !within(el, hit)) {
        // Hit an element around it: it is cut off there (an overflow, a collapsed menu).
        reasons.push(`${name(el)}: ${within(hit, el) ? "cut off inside" : "covered by"} ${name(hit)}`)
        continue
      }
    }
    return { index, box, view: v }
  }
  return { box: null, count: all.length, reasons: reasons.slice(0, 5), view: view() }
}

/** @param {string} selector @param {string} kind @param {boolean} scroll */
export const aimExpression = (selector, kind, scroll) =>
  `(${aim})(${JSON.stringify(selector)}, ${JSON.stringify(kind)}, ${Boolean(scroll)}, ${findAll})`

// Main-world expressions: the page's own JavaScript lives there, so whatever
// they return is page data.
export const HAS_CLOCK = `typeof window.visualTime?.set === "function"`
export const STATE = `typeof window.visualState === "function" ? window.visualState() : null`
export const setTimeExpression = (t) =>
  `Promise.resolve(window.visualTime.set(${JSON.stringify(t)})).then(() => undefined)`
