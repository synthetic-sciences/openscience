// One visual page per conversation: a sandboxed WebContentsView in its
// project's isolated session. Pages off screen stay out of every window, so
// Chromium freezes them; withRendering() parks one while the agent needs it
// painted. A hidden window stops painting after its first frame, so a parked
// page goes into a visible workspace window, all but one pixel beyond its
// bottom-right corner; a one-pixel shield in the window's background colour
// covers that pixel and takes its input. Only when no workspace window is
// visible does it go into the host window, shown, inactive, while it holds one.
import os from "node:os"
import path from "node:path"
import { View, WebContentsView } from "electron"
import { assertVisualRoot, visualURL } from "./files.mjs"
import { LOAD_TIMEOUT_CODE, allowedNavigation, createRootLedger, pageOnScreen } from "./policy.mjs"
import { visualSession, visualSessionReady } from "./session.mjs"

export { createPagePolicy } from "./policy.mjs"

const LOAD_TIMEOUT_MS = 30_000
const SWEEP_MS = 60_000
const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 }
// Events that make a parking window unusable or move its corner: the page is parked again.
const MOVED = ["closed", "minimize", "hide", "resize"]

function visible(window) {
  return Boolean(window) && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

/**
 * `parking(sessionID)` names a visible, local window to park the page in while
 * it renders, or nothing (then the host window holds it).
 */
export function createPages({ policy, roots, libDir, hostWindow, parking = () => undefined }) {
  const ledger = createRootLedger(roots)
  // sessionID -> { view, projectDir, window (where the person sees it), parent (where it is now), bounds,
  // onClosed, rendering (withRendering calls in flight) }
  const pages = new Map()

  function get(sessionID) {
    const page = pages.get(sessionID)
    if (!page) throw new Error(`No visual page for session ${sessionID}`)
    return page
  }

  function touch(sessionID, page) {
    policy.touch(sessionID, { onScreen: pageOnScreen(page) })
  }

  // Shown while it holds a page, hidden otherwise; it never takes focus.
  function syncHost() {
    if (hostWindow.isDestroyed()) return
    const holds = [...pages.values()].some((page) => page.parent === hostWindow)
    if (holds && !hostWindow.isVisible()) hostWindow.showInactive()
    else if (!holds && hostWindow.isVisible()) hostWindow.hide()
  }

  function place(page, target, bounds) {
    if (page.parent !== target) {
      if (page.parent && !page.parent.isDestroyed()) page.parent.contentView.removeChildView(page.view)
      page.parent = target
      if (target) target.contentView.addChildView(page.view)
    }
    if (target) page.view.setBounds(bounds ?? page.bounds ?? DEFAULT_BOUNDS)
    syncHost()
  }

  function unpark(page) {
    const parked = page.parked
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
    const shield = new View()
    shield.setBackgroundColor(window.getBackgroundColor())
    window.contentView.addChildView(shield)
    shield.setBounds({ ...corner, width: 1, height: 1 })
    const lost = () => {
      if (pages.get(sessionID) !== page || page.parked?.window !== window) return
      if (window.isDestroyed()) page.parent = undefined
      park(sessionID, page)
    }
    page.parked = { window, lost, shield }
    for (const event of MOVED) window.once(event, lost)
  }

  function unwatch(page) {
    if (page.onClosed && page.window && !page.window.isDestroyed()) page.window.removeListener("closed", page.onClosed)
    page.onClosed = undefined
  }

  function create(projectDir) {
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        backgroundThrottling: true,
        spellcheck: false,
        // The agent's loads never take the keyboard from the workspace.
        focusOnNavigation: false,
        session: visualSession(projectDir, roots, libDir),
      },
    })
    const contents = view.webContents
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    const guard = (event) => {
      if (!allowedNavigation(event.url, contents.getURL(), event.isMainFrame)) event.preventDefault()
    }
    contents.on("will-navigate", guard)
    contents.on("will-frame-navigate", guard)
    contents.on("will-redirect", guard)
    return {
      view,
      projectDir,
      window: undefined,
      parent: undefined,
      bounds: undefined,
      onClosed: undefined,
      rendering: 0,
      parked: undefined,
    }
  }

  function sweep() {
    for (const sessionID of policy.evictions()) destroy(sessionID)
  }

  function ensure(sessionID, projectDir) {
    let page = pages.get(sessionID)
    if (page && page.projectDir !== projectDir) {
      destroy(sessionID)
      page = undefined
    }
    if (page) {
      touch(sessionID, page)
      return page.view
    }
    page = create(projectDir)
    pages.set(sessionID, page)
    touch(sessionID, page)
    sweep()
    return page.view
  }

  async function load(sessionID, fileAbs) {
    const page = get(sessionID)
    const dir = path.dirname(fileAbs)
    assertVisualRoot(dir, os.homedir())
    const id = roots.register(dir)
    ledger.hold(sessionID, id)
    touch(sessionID, page)
    await visualSessionReady(page.projectDir)
    const contents = page.view.webContents
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Stop the load so it does not keep running behind the rejection.
        if (!contents.isDestroyed()) contents.stop()
        reject(
          Object.assign(new Error("The page did not finish loading within 30 seconds"), { code: LOAD_TIMEOUT_CODE }),
        )
      }, LOAD_TIMEOUT_MS)
    })
    try {
      await Promise.race([contents.loadURL(visualURL(id, path.basename(fileAbs))), timeout])
    } finally {
      clearTimeout(timer)
    }
    return { title: contents.getTitle() }
  }

  function attach(sessionID, window, rect) {
    const page = get(sessionID)
    if (page.window !== window) {
      unwatch(page)
      page.window = window
      // The window closing under its page destroys the page and its roots, unless
      // the page moved to another window first (a "closed" listener already
      // being called still runs after it is removed).
      page.onClosed = () => {
        if (pages.get(sessionID) === page && page.window === window) destroy(sessionID)
      }
      window.once("closed", page.onClosed)
    }
    page.bounds = rect
    unpark(page)
    place(page, window, rect)
    touch(sessionID, page)
  }

  function detach(sessionID) {
    const page = pages.get(sessionID)
    if (!page) return
    unwatch(page)
    page.window = undefined
    // A page the agent is rendering stays painting, parked, until it is done.
    if (page.rendering > 0) park(sessionID, page)
    else place(page, undefined)
    touch(sessionID, page)
  }

  // Runs `fn` with the page painting: a page not in a visible window is parked.
  // While any call is in flight the page counts as on screen (no eviction) and a
  // detach parks it; the last call to finish takes it back where it belongs
  // (its window, or out of every window).
  async function withRendering(sessionID, fn) {
    const page = get(sessionID)
    page.rendering++
    touch(sessionID, page)
    if (!visible(page.window) && !page.parked && page.parent !== hostWindow) park(sessionID, page)
    try {
      return await fn(page.view)
    } finally {
      page.rendering--
      if (pages.get(sessionID) === page && page.rendering === 0) {
        if (page.parent !== page.window || page.parked) {
          unpark(page)
          place(page, page.window)
        }
        touch(sessionID, page)
      }
    }
  }

  // The page's webContents, for the DevTools-Protocol executor; undefined when there is no page.
  function contents(sessionID) {
    return pages.get(sessionID)?.view.webContents
  }

  // Whether the person can see the page now: attached to a window that is shown
  // and not minimised. The agent cursor is drawn only then.
  function isAttached(sessionID) {
    const page = pages.get(sessionID)
    return Boolean(page) && visible(page.window)
  }

  function destroy(sessionID) {
    const page = pages.get(sessionID)
    pages.delete(sessionID)
    policy.forget(sessionID)
    ledger.release(sessionID)
    if (!page) return
    unwatch(page)
    unpark(page)
    if (page.parent && !page.parent.isDestroyed()) page.parent.contentView.removeChildView(page.view)
    page.parent = undefined
    page.window = undefined
    syncHost()
    if (!page.view.webContents.isDestroyed()) page.view.webContents.close()
  }

  // The conversation is gone: destroy() already drops its policy state and roots.
  function forget(sessionID) {
    destroy(sessionID)
  }

  const timer = setInterval(sweep, SWEEP_MS)
  timer.unref()

  function stop() {
    clearInterval(timer)
    for (const sessionID of [...pages.keys()]) destroy(sessionID)
  }

  return { ensure, load, attach, detach, withRendering, contents, isAttached, destroy, forget, stop }
}
