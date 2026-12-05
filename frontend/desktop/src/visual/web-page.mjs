// Scripts the shell runs inside website pages, sent as source. No Electron
// import: tested from bun.
//
// Frame contract. Each script runs inside ONE frame's isolated world (Electron's
// fixed world for the main frame and same-origin frames, a world created per CDP
// frame session for cross-origin frames). It touches only its own frame's
// `document`, keeps its state on that world's `window`, and assumes nothing about
// being the top frame or about reaching other frames. Whoever installs them runs
// them once per frame: `readPage` reports the fields of its own frame, and the
// executor merges frames and sets `frame`; `refusePassword` with no target checks
// the element focused in this frame.
//
// Page content is hostile. So: no element's `.value` is ever read (one
// exception: snapshotPage shows an ordinary text field's value, never a
// password, masked, card, one-time-code or hidden field's; see there); globals are
// taken from this world's `window`, which the page's scripts cannot change; a
// page element's methods are called through this world's prototypes, because a
// form's named controls shadow the form's own properties (`<input
// name="getAttribute">`); and caps stop the walk early instead of trimming a
// string already built. Each function is self-contained (it is stringified and
// sent alone), so small helpers repeat between them.

import { findAll } from "./cdp-page.mjs"

export const READ_CAPS = { text: 20_000, links: 200, fields: 100 }
/** What readPage looks at to tell a sign-in page in view: no text, links or fields kept. */
export const SIGN_IN_CAPS = { text: 0, links: 0, fields: 0, viewport: true }
/**
 * A snapshot's size: elements listed (in view first); the longest name, value
 * and heading; candidates looked at and the time spent (then it stops); refs
 * kept per document.
 */
export const SNAPSHOT_CAPS = {
  elements: 60,
  text: 80,
  headings: 8,
  scan: 3_000,
  // Elements looked at for open shadow roots, and how many roots.
  nodes: 20_000,
  roots: 50,
  ms: 1_500,
  refs: 600,
}
export const EXTRACT_CAPS = { rows: 500, chars: 50_000 }

/**
 * Marks every input that is or ever was a password field (type=password, or
 * autocomplete current-password/new-password, which also marks a textarea) in a
 * WeakSet on this world's window. Idempotent; re-observes when the frame's document was replaced.
 */
export function passwordTracker() {
  const key = Symbol.for("openscience.web")
  const existing = window[key]
  if (existing) {
    existing.watch()
    return true
  }
  const element = window.Element.prototype
  const attr = (el, name) => element.getAttribute.call(el, name)
  const passwords = new WeakSet()
  const sensitive = (type, autocomplete) => {
    if (
      String(type ?? "")
        .trim()
        .toLowerCase() === "password"
    )
      return true
    const tokens = String(autocomplete ?? "")
      .toLowerCase()
      .split(/\s+/)
    return tokens.includes("current-password") || tokens.includes("new-password")
  }
  const field = (el) => el instanceof window.HTMLInputElement || el instanceof window.HTMLTextAreaElement
  const mark = (el) => {
    if (!field(el)) return
    const type = el instanceof window.HTMLInputElement ? attr(el, "type") : ""
    if (sensitive(type, attr(el, "autocomplete"))) passwords.add(el)
  }
  const scan = (root) => {
    mark(root)
    const query = root instanceof window.Element ? element.querySelectorAll : window.Document.prototype.querySelectorAll
    for (const el of query.call(root, "input, textarea")) mark(el)
  }
  const handle = (records) => {
    for (const record of records) {
      if (record.type !== "attributes") {
        for (const node of record.addedNodes) if (node instanceof window.Element) scan(node)
        continue
      }
      mark(record.target)
      // Created as a password and retyped before this callback ran: the old value tells.
      if (!field(record.target)) continue
      const old = record.oldValue
      const type = record.target instanceof window.HTMLInputElement ? old : ""
      if (record.attributeName === "type" ? sensitive(type, "") : sensitive("", old)) passwords.add(record.target)
    }
  }
  const observer = new window.MutationObserver(handle)
  const state = {
    document: null,
    watch() {
      if (state.document === document) return
      observer.disconnect()
      state.document = document
      observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["type", "autocomplete"],
      })
      scan(document)
    },
    /** Until when (ms since the epoch) keys bound for a password field are stopped; 0 stops none. */
    guardUntil: 0,
    /** Stops keys and text bound for a password field for `ms` (0: no more). */
    guard(ms) {
      state.guardUntil = ms > 0 ? Date.now() + ms : 0
      return true
    },
    /** True when the element is or ever was a password field. Reads no value. */
    tracked(el) {
      handle(observer.takeRecords())
      mark(el)
      return passwords.has(el)
    },
  }
  // Backstop for fields the observer cannot see (open shadow roots) or has not
  // reached yet: whatever is focused or typed into is checked at that moment.
  // While an agent act types (`state.guard`), a key or text bound for a
  // password field is stopped here, in the renderer: the page cannot move the
  // focus into one between the act's last check and its keys.
  const backstop = (event) => {
    const path = event.composedPath()
    const target = path.length > 0 ? path[0] : event.target
    mark(target)
    if (event.type === "input" || event.type === "focusin" || !(state.guardUntil > Date.now())) return
    if (field(target) && passwords.has(target)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }
  for (const type of ["focusin", "beforeinput", "input", "keydown", "keypress"])
    window.addEventListener(type, backstop, true)
  Object.defineProperty(window, key, { value: state })
  state.watch()
  return true
}

/**
 * The frame's text (main content first), links and form fields, capped while
 * walking. Never a field's value; a tracked password field is reported as
 * type "password" even when a reveal toggle made it type=text.
 * @param {{ text: number, links: number, fields: number, viewport?: boolean, region?: { x: number, y: number, width: number, height: number } }} caps
 */
export function readPage(caps) {
  const state = window[Symbol.for("openscience.web")]
  if (!state) throw new Error("the password tracker is not installed in this world")
  const element = window.Element.prototype
  const attr = (el, name) => element.getAttribute.call(el, name)
  const MAX_NODES = 100_000
  const DROP = /^(script|style|noscript|template|iframe|textarea|select)$/
  const BLOCK =
    /^(address|article|aside|blockquote|br|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/
  const LANDMARK_ROLE = /^(navigation|banner|contentinfo|complementary)$/
  // Matched on names split into words (camelCase, `_`, `.`), so "pin" is a word,
  // not part of "shipping" or "spinner".
  const OTP = /otp|2fa|code|token|verif|passcode|\bpin\b/i
  const words = (s) =>
    String(s ?? "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^A-Za-z0-9]+/g, " ")
  const clip = (s, n) =>
    String(s ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, n)

  const kids = (node) => {
    if (node.shadowRoot) return node.shadowRoot.childNodes
    if (node.localName === "slot") {
      const assigned = node.assignedNodes()
      if (assigned.length > 0) return assigned
    }
    return node.childNodes
  }
  // What the person cannot see. aria-hidden is not here: it hides text from
  // reading (see `walk`), never a field the person can see.
  const hiddenSelf = (el) => {
    if (attr(el, "hidden") !== null) return true
    const style = window.getComputedStyle(el)
    return (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      style.opacity === "0" ||
      style.contentVisibility === "hidden"
    )
  }
  const parent = (el) => el.parentElement ?? el.parentNode?.host ?? null
  const ariaHidden = (el) => String(attr(el, "aria-hidden")).toLowerCase() === "true"
  const readable = (el) => {
    for (let n = el; n instanceof window.Element; n = parent(n)) if (hiddenSelf(n) || ariaHidden(n)) return false
    return true
  }
  // A page cannot scroll above or left of its origin: a box wholly there is never seen.
  // With `caps.viewport`, on screen is in the viewport now; with `caps.region`
  // (viewport coordinates, possibly past its edges), in the area a capture takes.
  const onScreen = (el) => {
    const box = element.getBoundingClientRect.call(el)
    if (caps.viewport || caps.region) {
      const area = caps.region ?? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
      return (
        box.width > 0 &&
        box.height > 0 &&
        box.right > area.x &&
        box.bottom > area.y &&
        box.left < area.x + area.width &&
        box.top < area.y + area.height
      )
    }
    return box.right + window.scrollX >= 0 && box.bottom + window.scrollY >= 0
  }
  // Bounded text of a subtree, for link text, labels and measuring.
  const textOf = (root, max) => {
    let out = ""
    const stack = [root]
    let budget = 2_000
    while (stack.length > 0 && out.length < max && budget-- > 0) {
      const node = stack.pop()
      if (node.nodeType === 3) {
        out += node.data.slice(0, max * 2 + 64).replace(/\s+/g, " ")
        continue
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) continue
      if (node.nodeType === 1 && (DROP.test(node.localName) || attr(node, "hidden") !== null)) continue
      if (node.nodeType === 1 && BLOCK.test(node.localName) && !out.endsWith(" ")) out += " "
      const list = kids(node)
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i])
    }
    return clip(out, max)
  }
  const labelOf = (el) => {
    const by = attr(el, "aria-labelledby")
    if (by) {
      const text = by
        .split(/\s+/)
        .slice(0, 16)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((node) => textOf(node, 200))
        .join(" ")
      if (text.trim()) return clip(text, 200)
    }
    const aria = attr(el, "aria-label")
    if (aria && aria.trim()) return clip(aria, 200)
    for (const label of el.labels ?? []) {
      const text = textOf(label, 200)
      if (text) return text
    }
    return clip(attr(el, "placeholder") || attr(el, "title") || "", 200)
  }

  let truncated = false
  let budget = MAX_NODES
  const parts = []
  let length = 0
  let textFull = false
  let lastChar = "\n"
  const add = (s) => {
    if (!s) return
    if (textFull) {
      if (s.trim()) truncated = true
      return
    }
    const room = caps.text - length
    const piece = s.length > room ? s.slice(0, room) : s
    if (piece.length < s.length) {
      textFull = true
      truncated = true
    }
    if (!piece) return
    parts.push(piece)
    length += piece.length
    lastChar = piece[piece.length - 1]
  }
  const addText = (data) => {
    if (textFull) return add(data)
    const room = caps.text - length
    const normal = data.slice(0, room * 2 + 64).replace(/\s+/g, " ")
    const trimmed = lastChar === " " || lastChar === "\n" ? normal.replace(/^ /, "") : normal
    add(trimmed)
  }
  const breakLine = () => {
    if (lastChar !== "\n") add("\n")
  }

  const links = []
  const later = []
  const seenLinks = new Set()
  const addLink = (el, quiet) => {
    if (seenLinks.has(el)) return
    seenLinks.add(el)
    const list = quiet ? later : links
    if (list.length >= caps.links) {
      truncated = true
      return
    }
    const raw = attr(el, "href")
    if (raw === null) return
    const href = (() => {
      try {
        return new URL(raw.trim(), document.baseURI)
      } catch {
        return null
      }
    })()
    if (!href || (href.protocol !== "http:" && href.protocol !== "https:")) return
    const text = textOf(el, 200) || clip(attr(el, "aria-label") || attr(el, "title") || "", 200)
    list.push({ text, href: href.href.slice(0, 2048) })
  }

  const fields = []
  // `incomplete`: the walk ran out before the end, so no field found is no clearance.
  const signIn = { password: false, otp: false, incomplete: false }
  // A field that could take a short code: numeric keyboard, tel/number, a
  // digits-only pattern, or a short text box.
  const codeShaped = (el) => {
    if (!(el instanceof window.HTMLInputElement)) return false
    const type = String(el.type).toLowerCase()
    if (type === "tel" || type === "number") return true
    if (String(attr(el, "inputmode") ?? "").toLowerCase() === "numeric") return true
    const pattern = String(attr(el, "pattern") ?? "").trim()
    if (pattern && !pattern.replace(/\\d|\[0-9 ?\]|\{\d+(?:,\d*)?\}|[*+?^$()\s]/g, "")) return true
    const max = Number(attr(el, "maxlength"))
    return (type === "text" || type === "search") && max > 0 && max <= 10
  }
  const addField = (el) => {
    if (el instanceof window.HTMLInputElement && String(el.type).toLowerCase() === "hidden") return
    const password = state.tracked(el)
    const name = clip(attr(el, "name") || attr(el, "id") || "", 200)
    if (password && onScreen(el)) signIn.password = true
    const oneTime = String(attr(el, "autocomplete") ?? "")
      .toLowerCase()
      .split(/\s+/)
      .includes("one-time-code")
    const candidate = !oneTime && !signIn.otp && codeShaped(el)
    const listed = fields.length < caps.fields
    if (!listed) truncated = true
    // Labels cost a text walk each: only for fields returned or checked as a code.
    const label = listed || candidate ? labelOf(el) : ""
    const otp = oneTime || (candidate && OTP.test(words(`${name} ${attr(el, "id") ?? ""} ${label}`)))
    if (otp && onScreen(el)) signIn.otp = true
    if (listed) fields.push({ name, type: password ? "password" : String(el.type).toLowerCase(), label })
  }

  const QUIET_END = {}
  const LOUD_END = {}
  const walk = (root, skip) => {
    const stack = [root, false]
    while (stack.length > 0) {
      const quiet = stack.pop()
      const node = stack.pop()
      if (node === LOUD_END) {
        breakLine()
        continue
      }
      if (node === QUIET_END) continue
      if (budget-- <= 0) {
        truncated = true
        signIn.incomplete = true
        return
      }
      if (node.nodeType === 3) {
        if (!quiet) addText(node.data)
        continue
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) continue
      if (node === skip) continue
      if (node.nodeType === 1) {
        const tag = node.localName
        if (/^(script|style|noscript|template|iframe)$/.test(tag)) continue
        if (hiddenSelf(node)) continue
        if (
          node instanceof window.HTMLInputElement ||
          node instanceof window.HTMLSelectElement ||
          node instanceof window.HTMLTextAreaElement
        ) {
          addField(node)
          continue
        }
        if (tag === "a") addLink(node, quiet)
        if (tag === "br" && !quiet) breakLine()
        const landmark =
          ariaHidden(node) ||
          tag === "nav" ||
          tag === "aside" ||
          LANDMARK_ROLE.test(String(attr(node, "role") ?? "")) ||
          ((tag === "header" || tag === "footer") &&
            !(
              node.parentElement &&
              element.closest.call(
                node.parentElement,
                "article, aside, main, nav, section, [role=main], [role=article]",
              )
            ))
        const inner = quiet || landmark
        const block = BLOCK.test(tag)
        if (block && !inner) breakLine()
        if (block) stack.push(inner ? QUIET_END : LOUD_END, inner)
        const list = kids(node)
        for (let i = list.length - 1; i >= 0; i--) stack.push(list[i], inner)
        continue
      }
      const list = kids(node)
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i], quiet)
    }
  }

  const body = document.body ?? document.documentElement
  const main = (() => {
    for (const selector of ["main", "[role=main]", "article"]) {
      const found = document.querySelectorAll(selector)
      for (let i = 0; i < found.length && i < 10; i++) {
        if (readable(found[i]) && textOf(found[i], 200).length >= 200) return found[i]
      }
    }
    return null
  })()
  if (main) walk(main, null)
  if (body) walk(body, main)

  const all = links.concat(later)
  if (all.length > caps.links) truncated = true
  return {
    title: clip(document.title, 500),
    text: parts.join("").trim(),
    links: all.slice(0, caps.links),
    fields,
    signIn,
    truncated,
  }
}

/**
 * Tables, lists or links inside the elements matching a selector, as data.
 * Read-only; reads text only, never a field's value.
 * @param {string} selector @param {"table" | "list" | "links"} kind
 * @param {{ rows: number, chars: number }} caps @param {(selector: string) => Element[]} find
 */
export function extractPage(selector, kind, caps, find, first = false) {
  if (kind !== "table" && kind !== "list" && kind !== "links") throw new Error(`unknown kind: ${kind}`)
  const element = window.Element.prototype
  const attr = (el, name) => element.getAttribute.call(el, name)
  const within = (el, query) => element.querySelectorAll.call(el, query)
  const DROP = /^(script|style|noscript|template|iframe|textarea|select)$/
  const BLOCK =
    /^(address|article|aside|blockquote|br|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/
  let truncated = false
  let rows = 0
  let chars = 0
  const text = (root, max = caps.chars) => {
    const room = Math.min(max, caps.chars - chars)
    let out = ""
    const stack = [root]
    let budget = 20_000
    while (stack.length > 0 && out.length <= room && budget-- > 0) {
      const node = stack.pop()
      if (node.nodeType === 3) {
        out += node.data.slice(0, room * 2 + 64).replace(/\s+/g, " ")
        continue
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) continue
      if (node.nodeType === 1 && DROP.test(node.localName)) continue
      if (node.nodeType === 1 && BLOCK.test(node.localName) && !out.endsWith(" ")) out += " "
      const list = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i])
    }
    const normal = out.replace(/\s+/g, " ").trim()
    // Clipped by the chars cap, not merely by a per-string limit such as a link's 200.
    if (normal.length > room && caps.chars - chars <= max) truncated = true
    const kept = normal.slice(0, room)
    chars += kept.length
    return kept
  }
  const full = () => {
    if (rows < caps.rows && chars < caps.chars) return false
    truncated = true
    return true
  }
  // No selector: the whole page (its first table drawn, for a table: a hidden
  // layout table before it is passed over).
  // The prototype's getters: a form's named controls shadow parentElement and
  // nodeType in every world (an endless walk otherwise); and a bounded walk.
  const parentOf = Object.getOwnPropertyDescriptor(window.Node.prototype, "parentElement").get
  const typeOf = Object.getOwnPropertyDescriptor(window.Node.prototype, "nodeType").get
  const drawn = (el) => {
    let steps = 0
    for (let at = el; at && typeOf.call(at) === 1 && steps < 512; at = parentOf.call(at), steps++)
      if (window.getComputedStyle(at).display === "none") return false
    return window.getComputedStyle(el).visibility !== "hidden"
  }
  const matches = first ? find(selector).filter(drawn).slice(0, 1) : find(selector).slice(0, 200)
  // A matched table or list is taken whole; inside any other match, only the
  // outermost ones (a nested one stays part of its cell or item).
  const outermost = (tags, from) => {
    const seen = new Set()
    for (const el of from) {
      if (element.matches.call(el, tags)) {
        seen.add(el)
        continue
      }
      for (const inner of within(el, tags)) {
        const outer = inner.parentElement && element.closest.call(inner.parentElement, tags)
        if (!outer || !el.contains(outer)) seen.add(inner)
      }
    }
    return Array.from(seen)
  }
  const children = (el, test) => Array.from(el.children).filter(test)
  const cells = (tr) => {
    const out = []
    for (const cell of children(tr, named("td", "th"))) {
      if (chars >= caps.chars) {
        truncated = true
        break
      }
      out.push(text(cell))
    }
    return out
  }
  const named =
    (...names) =>
    (el) =>
      names.includes(el.localName)

  if (kind === "table") {
    const items = []
    for (const table of outermost("table", matches)) {
      if (full()) break
      const trs = children(table, named("tr", "thead", "tbody", "tfoot")).flatMap((el) =>
        el.localName === "tr" ? [el] : children(el, named("tr")),
      )
      const head = children(table, named("thead"))[0]
      const first = trs[0]
      const headerRow =
        head && children(head, named("tr"))[0]
          ? children(head, named("tr"))[0]
          : first && children(first, named("td", "th")).every(named("th"))
            ? first
            : null
      const headers = headerRow ? cells(headerRow) : []
      const body = []
      for (const tr of trs) {
        if (tr === headerRow || (head && tr.parentElement === head)) continue
        if (full()) break
        body.push(cells(tr))
        rows++
      }
      items.push({ headers, rows: body })
    }
    return { items, truncated }
  }

  if (kind === "list") {
    const items = []
    const loose = matches.filter(named("li"))
    const lists = outermost(
      "ul, ol, menu",
      matches.filter((el) => !named("li")(el)),
    )
    const entries = (lis) => {
      const out = []
      for (const li of lis) {
        if (full()) break
        out.push(text(li))
        rows++
      }
      return out
    }
    for (const list of lists) {
      if (full()) break
      items.push(entries(children(list, named("li"))))
    }
    if (loose.length > 0 && !full()) items.push(entries(loose))
    return { items, truncated }
  }

  const items = []
  const anchors = new Set()
  for (const el of matches) {
    if (element.matches.call(el, "a[href]")) anchors.add(el)
    for (const inner of within(el, "a[href]")) anchors.add(inner)
  }
  for (const a of anchors) {
    if (full()) break
    const href = (() => {
      try {
        return new URL(String(attr(a, "href")).trim(), document.baseURI)
      } catch {
        return null
      }
    })()
    if (!href || (href.protocol !== "http:" && href.protocol !== "https:")) continue
    const label = text(a, 200) || String(attr(a, "aria-label") || attr(a, "title") || "").slice(0, 200)
    const url = href.href.slice(0, 2048)
    chars += url.length
    items.push({ text: label, href: url })
    rows++
  }
  return { items, truncated }
}

/**
 * True when typing at the target would go into a tracked password field: the
 * element there (`aimed`: the one an act kept under that slot), the element under its centre (where the executor clicks), or the
 * control of a label the element is in (by `for` or by wrapping). With no target, the element focused in this frame.
 * @param {{ aimed?: string, selector?: string, point?: { x: number, y: number } }} target @param {(selector: string) => Element[]} find
 */
export function refusePassword(target, find) {
  const state = window[Symbol.for("openscience.web")]
  if (!state) throw new Error("the password tracker is not installed in this world")
  const element = window.Element.prototype
  const at = (x, y) => {
    let el = window.Document.prototype.elementFromPoint.call(document, x, y)
    for (let depth = 0; el && el.shadowRoot && depth < 32; depth++) {
      const inner = el.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === el) break
      el = inner
    }
    return el
  }
  const refused = (el) => {
    if (!(el instanceof window.Element)) return false
    if (state.tracked(el)) return true
    const label = element.closest.call(el, "label")
    return (
      label instanceof window.HTMLLabelElement &&
      label.control instanceof window.Element &&
      state.tracked(label.control)
    )
  }
  // The element an act aimed at (kept by aim in cdp-page.mjs, in this world), or a selector's first match.
  if (typeof target.aimed === "string" || typeof target.selector === "string") {
    const el =
      typeof target.aimed === "string"
        ? window[Symbol.for("openscience.aimed")]?.[target.aimed]
        : find(target.selector)[0]
    if (!el) return false
    if (refused(el)) return true
    // The box the aim used (a display:contents element has its children's), else its own.
    const kept =
      typeof target.aimed === "string" ? window[Symbol.for("openscience.aimed")]?.boxes?.[target.aimed] : null
    const box = kept ?? element.getBoundingClientRect.call(el)
    if (!(box.width > 0 && box.height > 0)) return false
    return refused(at(box.x + box.width / 2, box.y + box.height / 2))
  }
  if (target.point) return refused(at(target.point.x, target.point.y))
  let focused = document.activeElement
  for (let depth = 0; focused && focused.shadowRoot && focused.shadowRoot.activeElement && depth < 32; depth++)
    focused = focused.shadowRoot.activeElement
  return refused(focused)
}

/**
 * Resolves on the next form submission in this frame with where it goes,
 * whether it carries a password field or a chosen file, and when (`at`, ms). Submissions made while no
 * watch was armed wait in a short queue, so re-arming loses none.
 * `form.submit()` fires no event: the request gate catches that case.
 */
export function submitWatch() {
  const state = window[Symbol.for("openscience.web")]
  if (!state) throw new Error("the password tracker is not installed in this world")
  if (!state.submits) {
    const element = window.Element.prototype
    const attr = (el, name) => element.getAttribute.call(el, name)
    const controls = Object.getOwnPropertyDescriptor(window.HTMLFormElement.prototype, "elements").get
    const submits = { queue: [], waiters: [] }
    state.submits = submits
    const describe = (event) => {
      const form = event.target
      const submitter =
        event.submitter instanceof window.HTMLElement && !(event.submitter instanceof window.HTMLFormElement)
          ? event.submitter
          : null
      const pick = (own, fallback) =>
        submitter && attr(submitter, own) !== null ? attr(submitter, own) : attr(form, fallback)
      const verb = String(pick("formmethod", "method") ?? "")
        .trim()
        .toLowerCase()
      const raw = String(pick("formaction", "action") ?? "").trim()
      const action = (() => {
        try {
          return new URL(raw || document.URL, document.baseURI).href
        } catch {
          return ""
        }
      })()
      const list = controls.call(form)
      let password = false
      let file = false
      for (let i = 0; i < list.length; i++) {
        const control = list[i]
        if (state.tracked(control)) password = true
        if (
          control instanceof window.HTMLInputElement &&
          String(control.type).toLowerCase() === "file" &&
          control.files &&
          control.files.length > 0
        )
          file = true
      }
      return { method: verb === "post" || verb === "dialog" ? verb : "get", action, password, file, at: Date.now() }
    }
    window.addEventListener(
      "submit",
      (event) => {
        if (!(event.target instanceof window.HTMLFormElement)) return
        const record = describe(event)
        const waiting = submits.waiters.splice(0)
        if (waiting.length > 0) return waiting.forEach((resolve) => resolve(record))
        submits.queue.push(record)
        if (submits.queue.length > 8) submits.queue.shift()
      },
      true,
    )
  }
  const queued = state.submits.queue.shift()
  if (queued) return Promise.resolve(queued)
  return new Promise((resolve) => state.submits.waiters.push(resolve))
}

/** Installs the tracker in this frame's isolated world (run on dom-ready and after each navigation). */
export const PASSWORD_TRACKER = `(${passwordTracker})()`

/** @param {{ text: number, links: number, fields: number }} [caps] */
export const readExpression = (caps = READ_CAPS) => `((${passwordTracker})(), (${readPage})(${JSON.stringify(caps)}))`

/** @param {string} selector @param {"table" | "list" | "links"} kind @param {{ rows: number, chars: number }} [caps] */
export const extractExpression = (selector, kind, caps = EXTRACT_CAPS) => {
  // No selector: every link or list on the page, or its first table.
  const scope = selector ?? (kind === "table" ? "table" : "body")
  return `(${extractPage})(${JSON.stringify(scope)}, ${JSON.stringify(kind)}, ${JSON.stringify(caps)}, ${findAll}, ${selector === undefined && kind === "table"})`
}

/** @param {{ aimed?: string, selector?: string, point?: { x: number, y: number } }} target */
export const refuseExpression = (target) =>
  `((${passwordTracker})(), (${refusePassword})(${JSON.stringify(target)}, ${findAll}))`

/** Stops keys bound for a password field in this frame for `ms` (0: no more); see passwordTracker. */
export const guardExpression = (ms) =>
  `((${passwordTracker})(), window[Symbol.for("openscience.web")].guard(${Number(ms) || 0}))`

/** A promise for the frame's next submission; the tab host re-arms it after each. */
export const SUBMIT_WATCH = `((${passwordTracker})(), (${submitWatch})())`

/**
 * The page as an agent acts on it: its main headings, and the interactive
 * elements drawn (links, buttons, fields, selects; into open shadow roots),
 * those in view first, then in document order, up to `caps.elements`; `more`
 * counts the rest (`partial`: the scan stopped at `caps.scan` candidates or
 * `caps.ms`, so there may be more). Not listed: what a person cannot see or
 * reach (display: none, visibility: hidden, opacity 0, clipped away by a
 * container, aria-hidden, inert). Each gets a ref ("e12") kept in this world
 * for the document: the same element keeps its ref, and findAll's `ref=e12`
 * names it. Refs start at `start`, which the shell keeps for the whole
 * conversation, so a ref from another tab or an earlier page never names an
 * element here. `name` is the accessible name; `text` the visible text when
 * it differs.
 *
 * The one exception to "no element's value is read": an ordinary text field's
 * value (and a select's chosen option), cut to `caps.text`, so the agent sees
 * what a field holds. Never a password field's (tracked, type=password, or
 * masked with -webkit-text-security: `password: true`), a hidden field's, one
 * whose autocomplete is current-/new-password, one-time-code or cc-*, nor one
 * readPage would take for a one-time code.
 * Runs in the shell's isolated world, after passwordTracker.
 * @param {{ elements: number, text: number, headings: number, scan: number, ms: number, refs: number }} caps
 * @param {number} start
 */
export function snapshotPage(caps, start) {
  // This world's clock (a page cannot reach an isolated world's globals).
  const now = () => window.Date.now()
  const began = now()
  const tracker = window[Symbol.for("openscience.web")]
  if (!tracker) throw new Error("the password tracker is not installed in this world")
  // Through this world's prototypes: a form's named controls shadow its own properties.
  const via = (node, name) => {
    for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, name)
      if (own) return own.get ? own.get.call(node) : own.value
    }
    return undefined
  }
  const call = (node, name, ...args) => {
    const fn = via(node, name)
    return typeof fn === "function" ? fn.apply(node, args) : undefined
  }
  const attr = (el, name) => window.Element.prototype.getAttribute.call(el, name)
  const all = (root, selector) => Array.from(call(root, "querySelectorAll", selector) ?? [])
  const parentOf = (el) => via(el, "parentElement")
  const clip = (value) =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, caps.text)
  const KEY = Symbol.for("openscience.refs")
  const store = window[KEY] ?? (window[KEY] = { byEl: new WeakMap(), byRef: new Map(), next: start })
  if (store.next < start) store.next = start
  const view = { width: window.innerWidth, height: window.innerHeight }
  // The element's container: its parent, or the host of the shadow root it is the top of.
  const upOf = (el) => {
    const parent = parentOf(el)
    if (parent) return parent
    const root = call(el, "getRootNode")
    return root && root !== document ? via(root, "host") : undefined
  }
  // Whether an element (with what holds it) is hidden from a person: not
  // shown, transparent, taken from assistive technology or input.
  const hides = (el, style) =>
    style.display === "none" ||
    (style.opacity !== "" && Number(style.opacity) === 0) ||
    attr(el, "aria-hidden") === "true" ||
    attr(el, "inert") !== null
  // Per container, once per snapshot: HIDDEN, or the chain of boxes that clip
  // (overflow hidden, clip) or scroll (scroll, auto) what is inside them, each
  // axis by its own property: the usual app pane is overflow-x hidden,
  // overflow-y auto, and what is below its fold is scrolled away, not cut off.
  const HIDDEN = { hidden: true }
  const kindOf = (value) => (/hidden|clip/.test(value) ? "clip" : /scroll|auto/.test(value) ? "scroll" : undefined)
  const chains = new Map()
  const chainOf = (at, depth = 0) => {
    if (!at || depth >= 256) return undefined
    if (chains.has(at)) return chains.get(at)
    const style = window.getComputedStyle(at)
    let out
    if (hides(at, style)) out = HIDDEN
    else {
      const up = chainOf(upOf(at), depth + 1)
      const x = kindOf(style.overflowX || style.overflow)
      const y = kindOf(style.overflowY || style.overflow)
      out = up === HIDDEN || (!x && !y) ? up : { x, y, box: call(at, "getBoundingClientRect"), up }
    }
    chains.set(at, out)
    return out
  }
  // Drawn and reachable: a box of more than 1 px on the page, and up its
  // containers (across shadow roots) nothing that hides it or clips it away.
  // Outside a scroll container's box it is drawn, scrolled `away`: aim
  // scrolls it into view.
  const drawn = (el) => {
    const r = call(el, "getBoundingClientRect")
    if (!r || !(r.width > 0 && r.height > 0) || (r.width <= 1 && r.height <= 1)) return undefined
    if (r.right + window.scrollX <= 0 || r.bottom + window.scrollY <= 0) return undefined
    const own = window.getComputedStyle(el)
    if (own.visibility === "hidden" || own.visibility === "collapse" || hides(el, own)) return undefined
    const chain = chainOf(upOf(el))
    if (chain === HIDDEN) return undefined
    let away = false
    for (let at = chain; at; at = at.up) {
      const box = at.box
      if (!box) continue
      const outX = Boolean(at.x) && (r.right <= box.left || r.left >= box.right)
      const outY = Boolean(at.y) && (r.bottom <= box.top || r.top >= box.bottom)
      if ((outX && at.x === "clip") || (outY && at.y === "clip")) return undefined
      if (outX || outY) away = true
    }
    return { r, away }
  }
  const roleOf = (el) => {
    const explicit = clip(attr(el, "role")).split(" ")[0]
    if (explicit) return explicit.slice(0, 20)
    const tag = String(via(el, "localName"))
    if (tag === "a") return "link"
    if (tag === "button" || tag === "summary") return "button"
    if (tag === "select") return via(el, "multiple") ? "listbox" : "combobox"
    if (tag === "textarea") return "textbox"
    if (tag === "input") {
      const type = String(via(el, "type") || "text").toLowerCase()
      if (/^(submit|button|reset|image)$/.test(type)) return "button"
      if (type === "checkbox" || type === "radio") return type
      if (type === "range") return "slider"
      if (type === "search") return "searchbox"
      if (type === "file") return "file"
      return "textbox"
    }
    return via(el, "isContentEditable") ? "textbox" : "generic"
  }
  const textOf = (el) => clip(via(el, "innerText") ?? via(el, "textContent"))
  const nameOf = (el) => {
    const aria = clip(attr(el, "aria-label"))
    if (aria) return aria
    const by = attr(el, "aria-labelledby")
    if (by) {
      const text = clip(
        by
          .split(/\s+/)
          .map((id) => {
            const target = call(document, "getElementById", id)
            return target ? via(target, "textContent") : ""
          })
          .join(" "),
      )
      if (text) return text
    }
    const labels = via(el, "labels")
    const labelled = clip(
      Array.from(labels ?? [])
        .map((label) => via(label, "textContent"))
        .join(" "),
    )
    if (labelled) return labelled
    const tag = String(via(el, "localName"))
    if (tag === "input" && /^(submit|button|reset)$/i.test(String(via(el, "type")))) return clip(via(el, "value"))
    if (tag === "input" || tag === "textarea" || tag === "select")
      return clip(attr(el, "placeholder") ?? attr(el, "title") ?? "")
    const own = textOf(el)
    if (own) return own
    const img = call(el, "querySelector", "img[alt]")
    return clip(img ? attr(img, "alt") : attr(el, "title"))
  }
  // As readPage judges a one-time-code field.
  const OTP = /otp|2fa|code|token|verif|passcode|\bpin\b/i
  const words = (s) =>
    String(s ?? "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^A-Za-z0-9]+/g, " ")
  const codeShaped = (el, type) => {
    if (type === "tel" || type === "number") return true
    if (String(attr(el, "inputmode") ?? "").toLowerCase() === "numeric") return true
    const pattern = String(attr(el, "pattern") ?? "").trim()
    if (pattern && !pattern.replace(/\\d|\[0-9 ?\]|\{\d+(?:,\d*)?\}|[*+?^$()\s]/g, "")) return true
    const max = Number(attr(el, "maxlength"))
    return (type === "text" || type === "search") && max > 0 && max <= 10
  }
  const SECRET = /^(current-password|new-password|one-time-code|cc-.*)$/
  const TEXT_LIKE = /^(text|search|email|url|tel|number)$/
  const password = (el) =>
    tracker.tracked(el) ||
    String(via(el, "type") ?? "").toLowerCase() === "password" ||
    String(window.getComputedStyle(el).getPropertyValue("-webkit-text-security") || "none") !== "none"
  // Whether a field's value may be shown: an ordinary text field, not a secret.
  const showable = (el, tag, name) => {
    const tokens = String(attr(el, "autocomplete") ?? "")
      .toLowerCase()
      .split(/\s+/)
    if (tokens.some((token) => SECRET.test(token))) return false
    if (tag === "select" || tag === "textarea") return true
    const type = String(via(el, "type") || "text").toLowerCase()
    if (!TEXT_LIKE.test(type)) return false
    return !(codeShaped(el, type) && OTP.test(words(`${attr(el, "name") ?? ""} ${attr(el, "id") ?? ""} ${name}`)))
  }
  const describe = (el) => {
    const role = roleOf(el)
    const name = nameOf(el)
    const out = { ref: "", role, name }
    const tag = String(via(el, "localName"))
    const field = tag === "input" || tag === "textarea" || tag === "select"
    if (!field && name) {
      // The page may name an element unlike what it shows ("Open PDF" on a "Delete").
      const text = textOf(el)
      if (text && text !== name) out.text = text
    }
    if (field && password(el)) out.password = true
    else if (tag === "input" && /^(checkbox|radio)$/i.test(String(via(el, "type"))))
      out.checked = via(el, "checked") === true
    else if (field && role !== "button" && role !== "file" && showable(el, tag, name)) {
      const value =
        tag === "select"
          ? clip(
              Array.from(via(el, "selectedOptions") ?? [])
                .map((option) => via(option, "textContent"))
                .join(", "),
            )
          : clip(via(el, "value"))
      if (value) out.value = value
    }
    if (via(el, "disabled") === true || attr(el, "aria-disabled") === "true") out.disabled = true
    return out
  }
  const INTERACTIVE =
    'a[href], button, input:not([type="hidden"]), select, textarea, summary, [contenteditable=""], [contenteditable="true"], ' +
    '[role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"], ' +
    '[role="switch"], [role="combobox"], [role="textbox"], [role="searchbox"]'
  // The document and its open shadow roots, those inside others too: each
  // root's elements are looked at for one, within caps.nodes, caps.roots and
  // the time. Past them the snapshot is `partial`.
  let partial = false
  const shadowOf = Object.getOwnPropertyDescriptor(window.Element.prototype, "shadowRoot")?.get
  const roots = [document]
  let looked = 0
  // A tree walker stops at the cap; a full element list would be built first.
  const walkerOf = (root) => call(document, "createTreeWalker", root, 1 /* NodeFilter.SHOW_ELEMENT */)
  for (let i = 0; i < roots.length && !partial; i++) {
    const walker = walkerOf(roots[i])
    if (!walker) continue
    for (let el = call(walker, "nextNode"); el; el = call(walker, "nextNode")) {
      if (looked >= caps.nodes || now() - began > caps.ms) {
        partial = true
        break
      }
      looked++
      const root = shadowOf ? shadowOf.call(el) : via(el, "shadowRoot")
      if (!root) continue
      if (roots.length >= caps.roots) {
        partial = true
        break
      }
      roots.push(root)
    }
  }
  const inView = []
  const below = []
  const seen = new Set()
  let scanned = 0
  for (const root of roots) {
    for (const el of all(root, INTERACTIVE)) {
      if (seen.has(el)) continue
      if (scanned >= caps.scan || now() - began > caps.ms) {
        partial = true
        break
      }
      seen.add(el)
      scanned++
      const shown = drawn(el)
      if (!shown) continue
      const { r, away } = shown
      const visible = !away && r.bottom > 0 && r.top < view.height && r.right > 0 && r.left < view.width
      ;(visible ? inView : below).push(el)
    }
    if (scanned >= caps.scan) break
  }
  const listed = inView.concat(below)
  const elements = listed.slice(0, caps.elements).map((el) => {
    let ref = store.byEl.get(el)
    if (!ref) {
      ref = `e${store.next++}`
      store.byEl.set(el, ref)
    }
    // Refreshed: the oldest refs go first when the map is trimmed.
    store.byRef.delete(ref)
    store.byRef.set(ref, el)
    const out = describe(el)
    out.ref = ref
    return out
  })
  // Bounded: refs to elements gone from the page, then the oldest beyond caps.refs.
  for (const [ref, el] of store.byRef) if (via(el, "isConnected") === false) store.byRef.delete(ref)
  for (const ref of store.byRef.keys()) {
    if (store.byRef.size <= caps.refs) break
    store.byRef.delete(ref)
  }
  const headings = []
  for (const el of all(document, "h1, h2, h3")) {
    if (headings.length >= caps.headings) break
    if (!drawn(el)) continue
    const text = clip(via(el, "textContent"))
    if (text) headings.push(text)
  }
  return {
    headings,
    elements,
    ...(listed.length > elements.length ? { more: listed.length - elements.length } : {}),
    ...(partial ? { partial: true } : {}),
    next: store.next,
  }
}

/** @param {number} start the conversation's next ref number */
export const snapshotExpression = (start, caps = SNAPSHOT_CAPS) =>
  `((${passwordTracker})(), (${snapshotPage})(${JSON.stringify(caps)}, ${Number(start) || 1}))`

/**
 * A CSS path (ids and :nth-of-type steps from the document) to the element a
 * `ref=` selector names, for the steps that take CSS only (upload). One in a
 * shadow root has none.
 */
function refPath(selector, find) {
  const via = (node, name) => {
    for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, name)
      if (own) return own.get ? own.get.call(node) : own.value
    }
    return undefined
  }
  const ref = selector.trim().slice(4)
  const el = find(selector)[0]
  if (!el || via(el, "getRootNode").call(el) !== document)
    throw new Error(`Ref ${ref}: that element is inside a shadow root; use a CSS selector for it.`)
  const query = (path) => window.Document.prototype.querySelectorAll.call(document, path)
  const steps = []
  for (let at = el, depth = 0; at && via(at, "nodeType") === 1 && depth < 256; at = via(at, "parentElement"), depth++) {
    const id = String(via(at, "id") ?? "")
    const tag = String(via(at, "localName"))
    // A plain id that names one element ends the path (no escaping needed).
    if (/^[A-Za-z][\w-]*$/.test(id) && query(`#${id}`).length === 1) {
      steps.unshift(`#${id}`)
      break
    }
    let index = 1
    for (let sibling = via(at, "previousElementSibling"); sibling; sibling = via(sibling, "previousElementSibling"))
      if (via(sibling, "localName") === tag) index++
    steps.unshift(`${tag}:nth-of-type(${index})`)
  }
  const path = steps.join(" > ")
  if (query(path)[0] !== el) throw new Error(`Ref ${ref}: that element cannot be named by CSS; use a selector.`)
  return path
}

/**
 * How the person's confirmation names the field aim kept under `slot`: its
 * label, placeholder, name or id, cut short; its tag when it has none.
 */
function aimedLabel(slot) {
  const el = window[Symbol.for("openscience.aimed")]?.[slot]
  if (!el) return ""
  const attr = (key) => window.Element.prototype.getAttribute.call(el, key)
  // Through the node's own prototypes: a form's named controls shadow its properties.
  const via = (node, name) => {
    for (let proto = Object.getPrototypeOf(node); proto; proto = Object.getPrototypeOf(proto)) {
      const own = Object.getOwnPropertyDescriptor(proto, name)
      if (own) return own.get ? own.get.call(node) : own.value
    }
    return undefined
  }
  const text = (node) => String(via(node, "textContent") ?? "")
  let labels = Array.from(via(el, "labels") ?? [])
  // A label naming it by `for`, where the element's own list is not there.
  if (labels.length === 0 && attr("id"))
    labels = Array.from(window.Document.prototype.getElementsByTagName.call(document, "label")).filter(
      (label) => window.Element.prototype.getAttribute.call(label, "for") === attr("id"),
    )
  const label = labels.map(text).join(" ")
  const pick = [attr("aria-label"), label, attr("placeholder"), attr("name"), attr("id")].find(
    (value) => value && String(value).trim(),
  )
  // What kind of field, in the app's words.
  const tag = String(via(el, "localName"))
  const type = String(via(el, "type") ?? "").toLowerCase()
  const kind =
    tag === "textarea"
      ? "text area"
      : tag === "select"
        ? "list"
        : tag === "input"
          ? ({
              email: "email field",
              search: "search field",
              url: "address field",
              tel: "phone field",
              number: "number field",
            }[type] ?? "text field")
          : "editable area"
  // A search field: type=search, role=searchbox, or named or labelled search,
  // query or q (what the agent types there is its own search, see usage logging).
  const searchWords = `${attr("name") ?? ""} ${attr("id") ?? ""} ${attr("aria-label") ?? ""} ${attr("placeholder") ?? ""} ${label}`
  const search =
    tag === "input" &&
    (type === "search" || type === "text" || type === "") &&
    (type === "search" ||
      String(attr("role") ?? "").toLowerCase() === "searchbox" ||
      /^q$/i.test(String(attr("name") ?? "")) ||
      /\b(search|query)\b/i.test(searchWords.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ")))
  return {
    label: String(pick ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80),
    kind,
    search,
  }
}

/** @param {string} slot */
export const aimedLabelExpression = (slot) => `(${aimedLabel})(${JSON.stringify(slot)})`

/** @param {string} selector a `ref=e12` selector */
export const refPathExpression = (selector) => `(${refPath})(${JSON.stringify(selector)}, ${findAll})`
