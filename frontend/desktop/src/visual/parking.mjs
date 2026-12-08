// Where a page goes while the agent needs it painted and the person does not
// see it. Pages off screen stay out of every window, so Chromium freezes them;
// park() puts one where it keeps painting. A hidden window stops painting after
// its first frame, so a parked page goes into a visible workspace window, all
// but one pixel beyond its bottom-right corner; a one-pixel shield in the
// window's background colour covers that pixel and takes its input. Only when
// no workspace window is visible does it go into the host window, shown,
// inactive, while it holds a page. Visual pages (pages.mjs) and website tabs
// (web-pages.mjs) share the host window. No "electron" import: `View` is
// passed in, so the module is tested from bun.

import { labelOf, trace, traceView } from "./trace.mjs"

const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 }
// Events that make a parking window unusable or move its corner: the page is parked again.
const MOVED = ["closed", "minimize", "hide", "resize"]

// hostWindow -> the page sources (one per host of pages) that may put pages in it.
const hosts = new WeakMap()

// The pages keepShown() holds shown, and those it watches for a new document.
const held = new WeakSet()
const watched = new WeakSet()

/**
 * Electron 44 leaves a view's page hidden once it has left a window and is
 * added again: no frames, so the person sees black or a stale frame, and an
 * overlay draws nothing (measured on Hyprland and on weston, Wayland and X11).
 * Only something that keeps the page visible brings it back: the engine's
 * debugger does while the agent drives a website tab (focus emulation),
 * background throttling off does always. So a page in a window runs with
 * throttling off, and gets it back as it leaves, so a page out of every window
 * still freezes. Throttling off reaches only the widget the page has now; the
 * next document (the person follows a link) may get a new widget, hidden like
 * the page, so it is turned off again on every navigation while held: a
 * committed one (did-navigate), one that ends in an error page (did-fail-load
 * in the main frame, no did-navigate), and at the end of every load
 * (did-stop-loading, idempotent). A crashed page is not reloaded here: the
 * engine crashes and reloads hung pages itself (cdp-core), and any reload,
 * by it, the person or the agent, commits and so is shown again. The
 * cost: with throttling off the view keeps its window drawing frames, also
 * while the window is minimised and the pane has not yet reported itself
 * hidden (then the page leaves the window); that costs power, not correctness.
 */
export function keepShown(view, shown) {
  const contents = view?.webContents
  if (!contents || contents.isDestroyed() || typeof contents.setBackgroundThrottling !== "function") return
  trace("keep-shown", { view: labelOf(view), shown })
  if (shown) held.add(contents)
  else held.delete(contents)
  contents.setBackgroundThrottling(!shown)
  if (!shown || watched.has(contents) || typeof contents.on !== "function") return
  watched.add(contents)
  const show = () => {
    if (held.has(contents) && !contents.isDestroyed()) contents.setBackgroundThrottling(false)
  }
  contents.on("did-navigate", show)
  contents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) show()
  })
  contents.on("did-stop-loading", show)
}

/** Whether the person can see `window`: shown and not minimised. */
export function visible(window) {
  return Boolean(window) && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

/**
 * A page is any object with `view` (a WebContentsView), `parent` (the window it
 * is in now), `bounds` (its last size) and `parked`, all kept by this module
 * but `view` and `bounds`. `parking(sessionID)` names a visible, local window
 * to park a page in, or nothing (then the host window holds it). `pages()`
 * lists the pages of this host; `current(sessionID, page)` says whether a page
 * is still live, so a parking window moving under a gone page does nothing.
 * `onAdded(window)` runs after a view goes into a window (on top of its views).
 */
export function createParking({ hostWindow, parking = () => undefined, View, pages, current, onAdded = () => {} }) {
  let sources = hosts.get(hostWindow)
  if (!sources) hosts.set(hostWindow, (sources = new Set()))
  sources.add(pages)

  // Shown while any host's page is in it, hidden otherwise; it never takes focus.
  function syncHost() {
    if (hostWindow.isDestroyed()) return
    let holds = false
    for (const source of sources) {
      for (const page of source()) if (page.parent === hostWindow) holds = true
    }
    if (holds && !hostWindow.isVisible()) hostWindow.showInactive()
    else if (!holds && hostWindow.isVisible()) hostWindow.hide()
  }

  function place(page, target, bounds) {
    trace("place", { view: labelOf(page.view), from: page.parent?.id, to: target?.id, bounds })
    // Out of every window it may freeze again, also when its window closed
    // first (that clears `parent` before the page is released).
    if (!target) keepShown(page.view, false)
    if (page.parent !== target) {
      if (page.parent && !page.parent.isDestroyed()) {
        keepShown(page.view, false)
        page.parent.contentView.removeChildView(page.view)
      }
      page.parent = target
      if (target) {
        target.contentView.addChildView(page.view)
        keepShown(page.view, true)
        onAdded(target)
      }
    }
    if (target) page.view.setBounds(bounds ?? page.bounds ?? DEFAULT_BOUNDS)
    syncHost()
  }

  function unpark(page) {
    const parked = page.parked
    if (parked) trace("unpark", { view: labelOf(page.view) })
    page.parked = undefined
    if (!parked || parked.window.isDestroyed()) return
    for (const event of MOVED) parked.window.removeListener(event, parked.lost)
    parked.window.contentView.removeChildView(parked.shield)
  }

  // Chromium sizes and paints a view only where it meets its window (one wholly
  // outside it gets no size, and its screenshots never return), so a parked page
  // overlaps the window's bottom-right corner by one pixel, at the size it last
  // had. A one-pixel shield in the window's background colour covers that pixel
  // and takes any input there. The host window holds the page only when no
  // workspace window is visible. A parking window that closes, hides, is
  // minimised or resized parks the page again.
  function park(sessionID, page) {
    trace("park", { view: labelOf(page.view), sessionID })
    unpark(page)
    const window = parking(sessionID)
    if (!window || window.isDestroyed() || !visible(window)) {
      place(page, hostWindow)
      return
    }
    const size = page.bounds ?? DEFAULT_BOUNDS
    const [width, height] = window.getContentSize()
    const corner = { x: width - 1, y: height - 1 }
    place(page, window, { ...corner, width: size.width, height: size.height })
    const shield = traceView(new View(), "parking shield")
    shield.setBackgroundColor(window.getBackgroundColor())
    window.contentView.addChildView(shield)
    shield.setBounds({ ...corner, width: 1, height: 1 })
    onAdded(window)
    const lost = () => {
      if (!current(sessionID, page) || page.parked?.window !== window) return
      if (window.isDestroyed()) page.parent = undefined
      park(sessionID, page)
    }
    page.parked = { window, lost, shield }
    for (const event of MOVED) window.once(event, lost)
  }

  // While the agent renders a page: one not in a visible window is parked.
  function paint(sessionID, page) {
    if (!visible(page.window) && !page.parked && page.parent !== hostWindow) park(sessionID, page)
  }

  // After the last render: the page goes back where it belongs (its window, or out of every window).
  function settle(page) {
    if (page.parent !== page.window || page.parked) {
      unpark(page)
      place(page, page.window)
    }
  }

  // This host's pages no longer count toward the host window.
  function dispose() {
    sources.delete(pages)
    syncHost()
  }

  return { place, park, unpark, paint, settle, syncHost, dispose }
}
