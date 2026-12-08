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
  // `ref=e12`: the element the page's latest snapshot gave that ref (snapshotPage, this world).
  const ref = /^\s*ref=(e\d+)\s*$/.exec(selector)
  if (ref) {
    const store = window[Symbol.for("openscience.refs")]
    const el = store && store.byRef.get(ref[1])
    // Only an element of this window's current document: a store that outlived
    // its page (or an element moved into another document) names nothing here.
    if (!el || el.ownerDocument !== window.document)
      throw new Error(
        `Ref ${ref[1]}: that element is from an earlier page or another tab; take a new snapshot (read) and use a current ref.`,
      )
    if (el.isConnected === false)
      throw new Error(
        `Ref ${ref[1]}: that element is no longer on the page; take a new snapshot (read) and use a current ref.`,
      )
    return [el]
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
  // Each element's style is read once, by the text walk and the visibility walk alike.
  const styles = new Map()
  const styleOf = (el) => {
    let style = styles.get(el)
    if (!style) styles.set(el, (style = window.getComputedStyle(el)))
    return style
  }
  const hiddenTag = (el) => /^(script|style|noscript|template|head)$/i.test(nameOf.call(el))
  // Whether an element and every ancestor are drawn; remembered per element.
  const drawn = new Map()
  // Up to the first ancestor already judged (or the top), then down again,
  // each element judged once; a loop, so no depth of nesting overflows the stack.
  const visible = (el) => {
    const chain = []
    let out = true
    for (let at = el; at && typeOf.call(at) === 1; at = parentOf.call(at)) {
      if (drawn.has(at)) {
        out = drawn.get(at)
        break
      }
      chain.push(at)
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i]
      if (out) {
        const style = styleOf(node)
        out = !hiddenTag(node) && style.display !== "none" && style.visibility !== "hidden"
      }
      drawn.set(node, out)
    }
    return out
  }
  // An element's visible text: its text nodes and its children's, leaving out
  // what is not drawn (display:none, visibility:hidden, scripts and styles).
  const shown = new Map()
  // Children first, without recursion (a stack): an element's text once its
  // children's are known.
  const textIn = (start) => {
    const stack = [start]
    while (stack.length > 0) {
      const el = stack[stack.length - 1]
      if (shown.has(el)) {
        stack.pop()
        continue
      }
      const style = hiddenTag(el) ? undefined : styleOf(el)
      if (!style || style.display === "none") {
        shown.set(el, "")
        stack.pop()
        continue
      }
      const kids = childrenOf.call(el)
      let waiting = false
      for (let i = kids.length - 1; i >= 0; i--)
        if (typeOf.call(kids[i]) === 1 && !shown.has(kids[i])) {
          stack.push(kids[i])
          waiting = true
        }
      if (waiting) continue
      let out = ""
      for (let i = 0; i < kids.length; i++) {
        const type = typeOf.call(kids[i])
        // A text node has no named controls to shadow its data.
        if (type === 3 && style.visibility !== "hidden") out += kids[i].data
        else if (type === 1) out += shown.get(kids[i])
      }
      shown.set(el, out)
      stack.pop()
    }
    return shown.get(start)
  }
  // Text the page does not show anywhere matches nothing: one walk, no per-element work.
  const root = document.documentElement
  if (root && !words(textIn(root)).includes(needle)) return []
  // The text test first (remembered), the visibility walk only for what contains it.
  const matches = pool.filter(
    (el) => !/^(html|body)$/i.test(nameOf.call(el)) && words(textIn(el)).includes(needle) && visible(el),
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

/**
 * Where an act aims, as Playwright's actionability checks have it. Self-contained
 * like findAll; runs in an isolated world, whose globals the page cannot see.
 *
 * `{ selector, kind, slot, scroll }`: the first match an act of `kind` can use:
 * attached; drawn (no display:none, visibility:hidden or opacity 0 on it or
 * above it, a box of some size; a display:contents element has its children's);
 * enabled for an input; a text field for type, able to take the focus for key;
 * inside the page (scrolled into view once, when asked and not wholly in view) and the
 * element hit at its centre is it or inside it, for a pointer act. The element
 * is kept in this world under `slot`: every later step (the password check, the
 * focus, a set, the check before the input) uses that one element. Answers its
 * box, or how many matched and why each failed (no box then).
 *
 * `{ recheck: slot, kind, box }`: the element kept under `slot`, just before the
 * input: `{ box }` when it is still usable, at the same place and hit at its
 * centre; else `{ reason }`.
 *
 * `kind`: an act's, or "drop" (a drag's target).
 * @param {{ selector?: string, kind: string, slot?: string, scroll?: boolean, recheck?: string, box?: any }} request
 * @param {typeof findAll} find
 */
function aim(request, find) {
  const store = (window[Symbol.for("openscience.aimed")] ??= {})
  const kind = request.kind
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
  const tagOf = (node) => String(read(node, "localName") ?? node.tagName ?? "element").toLowerCase()
  // An element as plain error text names it: by its snapshot ref and a role
  // when it has one, else by its bare tag. Never the page's ids or classes:
  // words the page chose are read only inside the untrusted envelope.
  const ROLES = { a: "link", button: "button", summary: "button", select: "combobox", textarea: "textbox" }
  const name = (node) => {
    // A custom element's tag (<say-yes-to-everything>) is the page's own words too.
    const own = tagOf(node).slice(0, 40)
    const tag = own.includes("-") ? "element" : own
    const refs = window[Symbol.for("openscience.refs")]
    const ref = refs?.byEl?.get?.(node)
    if (!ref) return tag
    const type = tag === "input" ? String(read(node, "type") ?? "text").toLowerCase() : ""
    const role =
      ROLES[tag] ??
      (tag !== "input"
        ? tag
        : /^(submit|button|reset|image)$/.test(type)
          ? "button"
          : /^(checkbox|radio)$/.test(type)
            ? type
            : "textbox")
    return `${ref} (${role})`
  }
  // A hover is aimed as a click is: visible, enabled, the point on it.
  const pointer =
    kind === "click" ||
    kind === "dblclick" ||
    kind === "hover" ||
    kind === "drag" ||
    kind === "drop" ||
    kind === "scroll"
  const hits = kind === "click" || kind === "dblclick" || kind === "hover" || kind === "drag" || kind === "drop"
  const input =
    kind === "click" ||
    kind === "dblclick" ||
    kind === "hover" ||
    kind === "drag" ||
    kind === "type" ||
    kind === "key" ||
    kind === "set"
  // A set writes the value by script: a transparent native control under a
  // styled one (a slider's input) takes it. Anything a person would see needs
  // to be drawn.
  const drawn = kind !== "set"
  const within = (outer, node) => {
    for (let at = node; at; at = at.parentNode ?? at.host) if (at === outer) return true
    return false
  }
  // A display:contents element draws no box of its own: its children's together.
  const rectOf = (el, depth = 0) => {
    if (depth < 8 && styleOf(el)?.display === "contents") {
      let box
      for (const child of Array.from(read(el, "children") ?? [])) {
        const r = rectOf(child, depth + 1)
        if (!(r.width > 0 && r.height > 0)) continue
        const [right, bottom] = [r.x + r.width, r.y + r.height]
        box = box
          ? {
              x: Math.min(box.x, r.x),
              y: Math.min(box.y, r.y),
              right: Math.max(box.right, right),
              bottom: Math.max(box.bottom, bottom),
            }
          : { x: r.x, y: r.y, right, bottom }
      }
      return box
        ? { x: box.x, y: box.y, width: box.right - box.x, height: box.bottom - box.y }
        : { x: 0, y: 0, width: 0, height: 0 }
    }
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  const focusable = (el) => {
    const tag = tagOf(el)
    if (/^(input|textarea|select|button|iframe)$/.test(tag)) return el.type !== "hidden"
    if ((tag === "a" || tag === "area") && typeof el.hasAttribute === "function" && el.hasAttribute("href")) return true
    if (typeof el.hasAttribute === "function" && el.hasAttribute("tabindex")) return true
    return read(el, "isContentEditable") === true || Number(el.tabIndex) >= 0
  }
  // Where typed text goes: a text-like input, a textarea, or editable content.
  const textField = (el) => {
    const tag = tagOf(el)
    if (tag === "textarea") return true
    if (tag === "input")
      return !/^(button|checkbox|radio|submit|reset|file|image|range|color|hidden)$/i.test(String(el.type ?? "text"))
    return read(el, "isContentEditable") === true
  }
  const blocked = (el) => {
    if (read(el, "isConnected") === false) return "no longer in the page"
    for (let node = el; node && (node === el || read(node, "nodeType") === 1); node = read(node, "parentElement")) {
      const style = styleOf(node)
      if (style?.display === "none") return "hidden (display: none)"
      if (drawn && style && style.opacity !== "" && Number(style.opacity) === 0) return "transparent (opacity: 0)"
    }
    const own = styleOf(el)
    if (own && (own.visibility === "hidden" || own.visibility === "collapse")) return "hidden (visibility: hidden)"
    const first = rectOf(el)
    if (!(first.width > 0 && first.height > 0)) return "zero size"
    // A screen-reader-only box (1 px, clipped): nobody sees what the act would hit.
    if (drawn && first.width <= 1 && first.height <= 1) return "too small to see (1 px)"
    if (input) {
      if (el.disabled === true) return "disabled"
      if (typeof el.closest === "function" && el.closest("fieldset[disabled]")) return "disabled"
      if (typeof el.getAttribute === "function" && el.getAttribute("aria-disabled") === "true") return "disabled"
    }
    if (kind === "type" && !textField(el)) return "not a text field"
    if (kind === "key" && !focusable(el)) return "cannot take the focus"
    if ((kind === "type" || kind === "key") && el.readOnly === true) return "read-only"
    return undefined
  }
  const centreOf = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
  // Its box once placed, or why a pointer cannot reach it.
  const placed = (el, scroll) => {
    let v = view()
    const inside = (c) => c.x >= 0 && c.y >= 0 && c.x < v.width && c.y < v.height
    let box = rectOf(el)
    const whole = (b) => b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height
    if (scroll && !whole(box) && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", inline: "nearest" })
      box = rectOf(el)
      v = view()
    }
    const centre = centreOf(box)
    // Off the page (a field placed far outside, a trap for bots): the person
    // would not see the act. A set by script may reach a native control a
    // styled one hides.
    if ((pointer || drawn) && !inside(centre)) return { reason: "outside the page" }
    if (hits) {
      const root = typeof el.getRootNode === "function" ? el.getRootNode() : undefined
      const at = root && root !== document && typeof root.elementFromPoint === "function" ? root : document
      const point = (at === document && window.Document?.prototype.elementFromPoint) || at.elementFromPoint
      const hit = typeof point === "function" ? point.call(at, centre.x, centre.y) : el
      // Hit an element around it: it is cut off there (an overflow, a collapsed menu).
      if (hit && hit !== el && !within(el, hit))
        return { reason: `${within(hit, el) ? "cut off inside" : "covered by"} ${name(hit)}` }
    }
    return { box, view: v }
  }
  if (request.recheck !== undefined) {
    const el = store[request.recheck]
    if (!el) return { reason: "the element is gone" }
    const reason = blocked(el)
    if (reason) return { reason: `${name(el)}: ${reason}` }
    const at = placed(el, false)
    if (at.reason) return { reason: `${name(el)}: ${at.reason}` }
    const [now, was] = [centreOf(at.box), centreOf(request.box)]
    if (Math.abs(now.x - was.x) > 1 || Math.abs(now.y - was.y) > 1) return { reason: `${name(el)}: moved` }
    return { box: at.box }
  }
  const all = find(request.selector)
  const reasons = []
  // Hidden outright (not merely covered, moving or disabled): waiting will not help.
  const OUTRIGHT = /^(hidden \(display: none\)|hidden \(visibility: hidden\)|zero size)$/
  let outright = all.length > 0
  for (const el of all) {
    const reason = blocked(el)
    const at = reason ? { reason } : placed(el, request.scroll)
    if (at.reason) {
      reasons.push(`${name(el)}: ${at.reason}`)
      if (!OUTRIGHT.test(at.reason)) outright = false
      continue
    }
    store[request.slot] = el
    ;(store.boxes ??= {})[request.slot] = at.box
    return { box: at.box, view: at.view }
  }
  delete store[request.slot]
  if (store.boxes) delete store.boxes[request.slot]
  const out = { box: null, count: all.length, reasons: reasons.slice(0, 5), view: view() }
  if (outright) {
    out.hidden = true
    const revealer = revealerOf(all)
    if (revealer) out.revealer = revealer
  }
  return out

  // What likely shows a hidden match: a drawn button or link whose
  // aria-controls names it or a container of it; else one whose name has a
  // word of the match's (its label, placeholder, name; a query field is a
  // search), one with aria-expanded first. Its snapshot ref when it has one.
  function revealerOf(hidden) {
    // Through this world's prototypes: a form's named controls shadow its methods.
    // (A world with no Element to borrow from has nothing to shadow it either.)
    const element = window.Element?.prototype
    const get = (el, key) =>
      element ? element.getAttribute.call(el, key) : typeof el.getAttribute === "function" ? el.getAttribute(key) : null
    const has = (el, key) =>
      element ? element.hasAttribute.call(el, key) : typeof el.hasAttribute === "function" && el.hasAttribute(key)
    const ids = new Set()
    const words = new Set()
    for (const el of hidden) {
      let at = el
      for (let depth = 0; at && depth < 12; depth++, at = read(at, "parentElement")) {
        const id = get(at, "id")
        if (id) ids.add(id)
      }
      for (const key of ["aria-label", "placeholder", "name", "title", "id"])
        for (const word of String(get(el, key) ?? "")
          .toLowerCase()
          .split(/[^a-z0-9]+/))
          if (word.length >= 3) words.add(word)
      if (String(get(el, "type") ?? "").toLowerCase() === "search") words.add("search")
    }
    if (words.has("query") || words.has("q")) words.add("search")
    const labelOf = (el) =>
      String(get(el, "aria-label") || read(el, "textContent") || "")
        .replace(/\s+/g, " ")
        .trim()
    let best
    let score = 0
    const candidates = Array.from(
      (window.Document?.prototype.querySelectorAll ?? document.querySelectorAll).call(
        document,
        'button, a[href], summary, [role="button"], [aria-controls], [aria-expanded]',
      ),
    ).slice(0, 500)
    for (const el of candidates) {
      if (hidden.includes(el)) continue
      const style = styleOf(el)
      const r = rectOf(el)
      if (!(r.width > 1 && r.height > 1) || style?.display === "none" || style?.visibility === "hidden") continue
      let hiddenAbove = false
      for (let at = read(el, "parentElement"), depth = 0; at && depth < 64; at = read(at, "parentElement"), depth++)
        if (styleOf(at)?.display === "none") hiddenAbove = true
      if (hiddenAbove) continue
      const controls = String(get(el, "aria-controls") ?? "")
        .split(/\s+/)
        .filter(Boolean)
      const label = labelOf(el).toLowerCase()
      const value = controls.some((id) => ids.has(id))
        ? 3
        : [...words].some((word) => label.includes(word))
          ? has(el, "aria-expanded")
            ? 2
            : 1
          : 0
      if (value > score) {
        best = el
        score = value
      }
    }
    if (!best) return undefined
    // Named by its ref and a role only: the page's own words for it are in the
    // snapshot, inside the untrusted envelope, never in an error the model reads.
    const refs = window[Symbol.for("openscience.refs")]
    const ref = refs && refs.byEl.get(best)
    const role = tagOf(best) === "a" ? "link" : "button"
    return ref ? { ref, role } : { name: name(best) }
  }
}

/**
 * Acts on the element `aim` kept under `slot`, by script. "focus": focuses it,
 * answering true when the focus landed in it or inside it (open shadow roots
 * too). "set": writes `value` and tells the page (input and change events),
 * answering true; "gone" when the element left the page. Either answers
 * "password" when it is (or was) a password field, and then neither focuses
 * nor writes. "inside": whether the focus is in it now, moving nothing.
 * @param {string} slot @param {"focus" | "set" | "inside"} op @param {string} [value]
 */
function onAimed(slot, op, value) {
  const el = window[Symbol.for("openscience.aimed")]?.[slot]
  if (!el) throw new Error("The element the act aimed at is gone")
  // Became a password field meanwhile (during the cursor's glide and pause):
  // neither set nor focused. The tracker's world knows it, any world sees its type.
  const tracker = window[Symbol.for("openscience.web")]
  const password = (tracker && tracker.tracked(el)) || String(el.type ?? "").toLowerCase() === "password"
  if (op === "set") {
    // Judged in the same script that writes: the page runs nothing in between.
    // Removed or replaced meanwhile (a re-render): nothing is set.
    if (el.isConnected === false) return "gone"
    if (password) return "password"
    const Event = window.Event ?? globalThis.Event
    el.value = value
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new Event("change", { bubbles: true }))
    return true
  }
  if (password) return "password"
  if (op !== "inside") el.focus()
  let active = el.ownerDocument?.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  for (let node = active; node; node = node.parentNode ?? node.host) if (node === el) return true
  return false
}

/** @param {{ selector?: string, kind: string, slot?: string, scroll?: boolean, recheck?: string, box?: any }} request */
export const aimExpression = (request) => `(${aim})(${JSON.stringify(request)}, ${findAll})`

/** @param {string} slot @param {"focus" | "set" | "inside"} op @param {string} [value] */
export const onAimedExpression = (slot, op, value) =>
  `(${onAimed})(${JSON.stringify(slot)}, ${JSON.stringify(op)}, ${JSON.stringify(value ?? null)})`

// Main-world expressions: the page's own JavaScript lives there, so whatever
// they return is page data.
export const HAS_CLOCK = `typeof window.visualTime?.set === "function"`
export const STATE = `typeof window.visualState === "function" ? window.visualState() : null`
export const setTimeExpression = (t) =>
  `Promise.resolve(window.visualTime.set(${JSON.stringify(t)})).then(() => undefined)`
