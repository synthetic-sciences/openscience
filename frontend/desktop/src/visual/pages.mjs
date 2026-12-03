// One visual page per conversation: a sandboxed WebContentsView in its
// project's isolated session. Pages off screen stay out of every window, so
// Chromium freezes them; withRendering() parks one while the agent needs it
// painted (parking.mjs says where).
import os from "node:os"
import path from "node:path"
import { View, WebContentsView } from "electron"
import { assertVisualRoot, visualURL } from "./files.mjs"
import { createParking, visible } from "./parking.mjs"
import { LOAD_TIMEOUT_CODE, allowedNavigation, createRootLedger, pageOnScreen } from "./policy.mjs"
import { visualSession, visualSessionReady } from "./session.mjs"

export { createPagePolicy } from "./policy.mjs"

const LOAD_TIMEOUT_MS = 30_000
const SWEEP_MS = 60_000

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

  const { place, park, unpark, syncHost, dispose } = createParking({
    hostWindow,
    parking,
    View,
    pages: () => pages.values(),
    current: (sessionID, page) => pages.get(sessionID) === page,
  })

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
    dispose()
  }

  return { ensure, load, attach, detach, withRendering, contents, isAttached, destroy, forget, stop }
}
