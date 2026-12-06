// Pages the person opened themselves in a conversation's website tabs count
// as approved for that conversation's agent: reading, extracting, capturing
// and acting on them do not ask. Only navigations the person started count:
//
// - their own browsing from the pane (an address they entered, back, forward,
//   reload, a link from the link bar), marked before the load starts, and
// - a navigation their click or Enter/Space started: a main-frame
//   navigation that starts within GESTURE_MS of a primary-button mouseup or
//   an Enter or Space keydown in that tab (Chrome's user activation,
//   tightened: no other buttons or keys). What the page does in response
//   within that second counts too, as in Chrome (its click handler setting
//   a timer, a keypress handler navigating). Electron 44 reports no
//   user-gesture flag on its navigation events (WebContentsDidStartNavigation
//   EventParams has url, isSameDocument, isMainFrame, frame, initiator), so
//   the gesture is the tab's own before-mouse-event / before-input-event,
//   which the agent's input never counts as: input and navigations while an
//   agent window drives the tab are ignored. One gesture starts at most one
//   navigation. Enter or Space counts only when the page's focus is not in
//   an editable field (a text input, a text area, an editable area): typing
//   a space in a page's text box opens no window. The focus is read when the
//   key comes (editableFocus); unread by the time the page commits, or
//   unreadable, the key does not count.
//
// Server redirects within that navigation are part of it: the origin
// recorded is the one it commits on. A navigation the page starts by
// itself with no gesture before it (script on load, meta refresh, a timer)
// or an in-page change (pushState) is not the person's, and the agent is
// asked as before when it acts there.
// Only https origins, without credentials. Kept for the conversation's life
// in this app run; the sidecar also records each one in the conversation's
// approvals when a command reports it.

/**
 * Run in the tab's page (the shell's isolated world): whether its focus is in
 * an editable field. Into open shadow roots and same-origin frames; a
 * cross-origin frame's focus can't be seen, so it counts as editable.
 */
export const EDITABLE_FOCUS = `(() => {
  const NOT_TYPED = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color", "hidden"])
  let el = document.activeElement
  for (let depth = 0; el && depth < 32; depth++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
    else if (el.localName === "iframe" || el.localName === "frame") {
      let inner
      try { inner = el.contentDocument } catch {}
      if (!inner) return true
      el = inner.activeElement
    } else break
  }
  if (!el) return false
  if (el.isContentEditable) return true
  if (el.localName === "textarea") return true
  if (el.localName === "input") return !NOT_TYPED.has(String(el.type || "text").toLowerCase())
  return false
})()`

/** How soon after the person's mouse button or key a navigation counts as theirs. */
export const GESTURE_MS = 1_000
/** How long the pane's mark for a history step (back, forward, reload) waits for it to start. */
export const PANE_MS = 2_000

/**
 * @param {{ driving: (contents: any) => boolean, now?: () => number, editableFocus?: (contents: any) => Promise<boolean> }} options
 *   `editableFocus`: whether the page's focus is in an editable field (without it, no key counts).
 */
export function createPersonSites({ driving, now = Date.now, editableFocus = async () => true }) {
  /** sessionID -> https origins the person opened in its tabs, in order. */
  const sites = new Map()
  /** sessionID + tab id -> the pane's own load about to start: its address, or any for a history step. */
  const paneLoads = new Map()
  /**
   * contents -> the person's last gesture in it (not while the agent drove):
   * when, and whether it counts (a key's `counts` stays undefined until the
   * focus is read, then false in an editable field or when it can't be read).
   * @type {WeakMap<any, { at: number, counts: boolean | undefined }>}
   */
  const gestures = new WeakMap()
  /** contents -> its navigation in flight: the pane's own, or the gesture it started from. */
  const pending = new WeakMap()
  const attached = new WeakSet()

  const keyOf = (sessionID, tabId) => `${sessionID}\u0000${tabId}`

  function originOf(url) {
    const parsed = URL.parse(String(url ?? ""))
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) return
    return parsed.origin
  }

  const normal = (url) => URL.parse(String(url ?? ""))?.href

  /** The person's own load from the pane in a tab, marked before it starts (`url` undefined: a history step). */
  function paneLoad(sessionID, tabId, url) {
    paneLoads.set(keyOf(sessionID, tabId), { url: url === undefined ? undefined : normal(url), at: now() })
  }

  /** Watches one tab's contents (each time a tab gets new contents). */
  function attach(sessionID, tabId, contents) {
    if (!contents || attached.has(contents) || typeof sessionID !== "string") return
    attached.add(contents)
    // A primary-button release, or Enter or Space pressed outside an editable
    // field: what activates a link or a form.
    contents.on?.("before-mouse-event", (_event, mouse) => {
      if (mouse?.type === "mouseUp" && mouse.button === "left" && !driving(contents))
        gestures.set(contents, { at: now(), counts: true })
    })
    contents.on?.("before-input-event", (_event, input) => {
      if (input?.type !== "keyDown" && input?.type !== "rawKeyDown") return
      if (input.key !== "Enter" && input.key !== " " && input.code !== "Space") return
      if (driving(contents)) return
      const record = { at: now(), counts: /** @type {boolean | undefined} */ (undefined) }
      gestures.set(contents, record)
      Promise.resolve()
        .then(() => editableFocus(contents))
        .then(
          (editable) => (record.counts = editable === false),
          () => (record.counts = false),
        )
    })
    contents.on?.("did-start-navigation", (details, url, isInPlace, isMainFrame) => {
      const main = details?.isMainFrame ?? isMainFrame
      const sameDocument = details?.isSameDocument ?? isInPlace
      if (!main || sameDocument) return
      const target = normal(details?.url ?? url)
      const key = keyOf(sessionID, tabId)
      const mark = paneLoads.get(key)
      paneLoads.delete(key)
      const pane = mark !== undefined && (mark.url === undefined ? now() - mark.at <= PANE_MS : mark.url === target)
      const gesture = gestures.get(contents)
      const gestured = gesture !== undefined && gesture.counts !== false && now() - gesture.at <= GESTURE_MS
      // One gesture starts one navigation.
      if (gestured) gestures.delete(contents)
      pending.set(contents, driving(contents) ? undefined : { pane, gesture: gestured ? gesture : undefined })
    })
    contents.on?.("did-navigate", (_event, url) => {
      // A key's focus is read well before a page commits; still unread, it does not count.
      const started = pending.get(contents)
      const person = started !== undefined && (started.pane || started.gesture?.counts === true)
      pending.delete(contents)
      if (!person) return
      const origin = originOf(url)
      if (!origin) return
      let set = sites.get(sessionID)
      if (!set) sites.set(sessionID, (set = new Set()))
      set.add(origin)
    })
  }

  /** The origins the person opened in the conversation's tabs. */
  function of(sessionID) {
    return [...(sites.get(sessionID) ?? [])]
  }

  /** A command's site lists with the person's origins added (the same lists when there are none). */
  function merge(sessionID, lists) {
    const own = of(sessionID)
    if (!lists || !Array.isArray(lists.origins) || own.length === 0) return lists
    const origins = [...lists.origins]
    for (const origin of own) if (!origins.includes(origin)) origins.push(origin)
    return { ...lists, origins }
  }

  function forget(sessionID) {
    sites.delete(sessionID)
    for (const key of [...paneLoads.keys()]) if (key.startsWith(`${sessionID}\u0000`)) paneLoads.delete(key)
  }

  return { attach, paneLoad, of, merge, forget }
}
