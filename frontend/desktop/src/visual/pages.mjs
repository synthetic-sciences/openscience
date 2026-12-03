// One visual page per conversation: a sandboxed WebContentsView in its
// project's isolated session. Pages off screen stay out of every window, so
// Chromium freezes them; withRendering() parks one in the hidden host window
// only while the agent needs it painted.
import os from "node:os"
import path from "node:path"
import { WebContentsView } from "electron"
import { assertVisualRoot, visualURL } from "./files.mjs"
import { allowedNavigation, createRootLedger } from "./policy.mjs"
import { visualSession, visualSessionReady } from "./session.mjs"

export { createPagePolicy } from "./policy.mjs"

const LOAD_TIMEOUT_MS = 30_000
const SWEEP_MS = 60_000
const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 }

function visible(window) {
  return Boolean(window) && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

export function createPages({ policy, roots, libDir, hostWindow }) {
  const ledger = createRootLedger(roots)
  // sessionID -> { view, projectDir, window (where the person sees it), parent (where it is now), bounds, onClosed }
  const pages = new Map()

  function get(sessionID) {
    const page = pages.get(sessionID)
    if (!page) throw new Error(`No visual page for session ${sessionID}`)
    return page
  }

  function touch(sessionID, page) {
    policy.touch(sessionID, { onScreen: Boolean(page.window) })
  }

  function place(page, target) {
    if (page.parent === target) return
    if (page.parent && !page.parent.isDestroyed()) page.parent.contentView.removeChildView(page.view)
    page.parent = target
    if (!target) return
    target.contentView.addChildView(page.view)
    page.view.setBounds(page.bounds ?? DEFAULT_BOUNDS)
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
    return { view, projectDir, window: undefined, parent: undefined, bounds: undefined, onClosed: undefined }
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
      timer = setTimeout(() => reject(new Error("The page did not finish loading within 30 seconds")), LOAD_TIMEOUT_MS)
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
      // The window closing under its page destroys the page and its roots.
      page.onClosed = () => {
        if (pages.get(sessionID) === page) destroy(sessionID)
      }
      window.once("closed", page.onClosed)
    }
    page.bounds = rect
    place(page, window)
    page.view.setBounds(rect)
    touch(sessionID, page)
  }

  function detach(sessionID) {
    const page = pages.get(sessionID)
    if (!page) return
    unwatch(page)
    page.window = undefined
    place(page, undefined)
    touch(sessionID, page)
  }

  // Runs `fn` with the page painting: a page not in a visible window is put in
  // the hidden host window for the duration, then returned to where it was.
  async function withRendering(sessionID, fn) {
    const page = get(sessionID)
    touch(sessionID, page)
    if (visible(page.window)) return await fn(page.view)
    place(page, hostWindow)
    try {
      return await fn(page.view)
    } finally {
      if (pages.get(sessionID) === page && page.parent === hostWindow) place(page, page.window)
    }
  }

  function destroy(sessionID) {
    const page = pages.get(sessionID)
    pages.delete(sessionID)
    policy.forget(sessionID)
    ledger.release(sessionID)
    if (!page) return
    unwatch(page)
    if (page.parent && !page.parent.isDestroyed()) page.parent.contentView.removeChildView(page.view)
    page.parent = undefined
    page.window = undefined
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

  return { ensure, load, attach, detach, withRendering, destroy, forget, stop }
}
