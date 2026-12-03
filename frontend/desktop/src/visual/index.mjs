// Assembles the visual engine: the file roots, the control lock, one page host
// with its hidden host window, the DevTools-Protocol executor, one overlay per
// window showing a page, the loopback channel the sidecar calls and the note
// pusher that tells the sidecar about take-overs.
import { realpathSync } from "node:fs"
import { app, BrowserWindow, ipcMain } from "electron"
import { createExecutor } from "./cdp.mjs"
import { createNotePusher, startChannel } from "./channel.mjs"
import { createControl } from "./control.mjs"
import { createRoots } from "./files.mjs"
import { TAKE_OVER_CHANNEL, createCursor, createOverlayView, setOverlayMode } from "./overlay.mjs"
import { createPages } from "./pages.mjs"
import { createPagePolicy } from "./policy.mjs"

const HOST_WINDOW_TITLE = "OpenScience visual host"

/** @type {{ stop(): Promise<void>, engine: object } | undefined} */
let running

// Linux only for now (developers elsewhere opt in), and never without the
// renderer sandbox: the pages run code the agent wrote.
function enabled() {
  const platform = process.platform === "linux" || process.env.OPENSCIENCE_VISUAL_ENGINE === "1"
  // Electron disables the sandbox when the variable is set at all, even empty.
  const sandbox = !app.commandLine.hasSwitch("no-sandbox") && process.env.ELECTRON_DISABLE_SANDBOX === undefined
  return platform && sandbox
}

/** The running engine, if any (for the visual smoke's harness, which runs in the app's main process). */
export function visualEngine() {
  return running?.engine
}

/**
 * @param {{
 *   windows: { local(window: Electron.BrowserWindow): boolean },
 *   sidecar: () => string | undefined,
 *   libDir: string,
 * }} options
 */
export async function startVisualEngine({ windows, sidecar, libDir }) {
  if (!enabled()) return undefined
  if (running) throw new Error("The visual engine is already running")

  const roots = createRoots()
  const control = createControl()
  // A page nobody is looking at is parked in a visible workspace window while
  // the agent renders it, overlapping its corner by one pixel under a shield
  // (see pages.mjs); only when there is no such window, here. Hidden,
  // this window paints a page once and then no more (measured on Wayland), so
  // the page host shows it, inactive and unfocusable, while it holds a page, at
  // a position off every screen (a Wayland compositor places it itself).
  const hostWindow = new BrowserWindow({
    show: false,
    x: -32_000,
    y: -32_000,
    width: 1280,
    height: 800,
    title: HOST_WINDOW_TITLE,
    paintWhenInitiallyHidden: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  /** sessionID -> the window it was last shown in: its first choice for parking. */
  const lastShown = new Map()
  const usable = (window) =>
    Boolean(window) && !window.isDestroyed() && windows.local(window) && window.isVisible() && !window.isMinimized()
  // The window the conversation was shown in, else the focused one, else any visible one.
  const parking = (sessionID) =>
    [lastShown.get(sessionID), BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()].find(usable)
  const host = createPages({ policy: createPagePolicy(), roots, libDir, hostWindow, parking })

  /** window -> { view, cursor, sessionID (the page shown there), rect, on (overlay in the window) } */
  const overlays = new Map()

  function shownIn(sessionID) {
    for (const [window, entry] of overlays) if (entry.sessionID === sessionID) return window
  }

  // The overlay covers the page while the agent has control and is out of the
  // window while the person has it. Adding it again keeps it above the page.
  function sync(window) {
    const entry = overlays.get(window)
    if (!entry || window.isDestroyed()) return
    if (entry.sessionID !== undefined && control.state(entry.sessionID).control === "agent") {
      window.contentView.addChildView(entry.view)
      entry.view.setBounds(entry.rect)
      if (!entry.on) void setOverlayMode(entry.view, "agent")
      entry.on = true
    } else if (entry.on) {
      window.contentView.removeChildView(entry.view)
      entry.cursor.hide()
      entry.on = false
    }
  }

  function overlayFor(window) {
    let entry = overlays.get(window)
    if (entry) return entry
    const view = createOverlayView()
    entry = { view, cursor: createCursor(view), sessionID: undefined, rect: undefined, on: false }
    overlays.set(window, entry)
    // The window's page goes with it, and so does its conversation's control state.
    window.once("closed", () => {
      for (const [sessionID, shown] of lastShown) if (shown === window) lastShown.delete(sessionID)
      const closing = overlays.get(window)
      overlays.delete(window)
      if (!closing) return
      if (closing.sessionID !== undefined) {
        host.destroy(closing.sessionID)
        control.forget(closing.sessionID)
      }
      if (!closing.view.webContents.isDestroyed()) closing.view.webContents.close()
    })
    return entry
  }

  function release(sessionID) {
    const window = shownIn(sessionID)
    if (!window) return
    overlays.get(window).sessionID = undefined
    sync(window)
  }

  const pages = {
    ...host,
    // Sessions are memoised by the exact project path, so a symlinked path must not make a second one.
    ensure: (sessionID, projectDir) => host.ensure(sessionID, realpathSync(projectDir)),
    // A page back from the host window is added on top; the overlay goes back above it.
    async withRendering(sessionID, fn) {
      try {
        return await host.withRendering(sessionID, fn)
      } finally {
        const window = shownIn(sessionID)
        if (window) sync(window)
      }
    },
  }

  const cursor = {
    show(label, box, sessionID) {
      const window = shownIn(sessionID)
      if (!window || !pages.isAttached(sessionID) || !overlays.get(window).on) return Promise.resolve()
      return overlays.get(window).cursor.show(label, box)
    },
    hide(sessionID) {
      const window = shownIn(sessionID)
      if (window) overlays.get(window).cursor.hide()
    },
  }

  const channel = await startChannel({ control, execute: createExecutor({ pages, control, cursor }) })
  const notes = createNotePusher({ sidecar, token: channel.token })

  function takeOver(sessionID) {
    if (control.state(sessionID).control === "person") return
    cursor.hide(sessionID)
    control.takeOver(sessionID)
    notes.push(sessionID, "took_over")
  }

  // Only an overlay's own top frame may take over, and only the conversation it covers.
  function onTakeOver(event) {
    for (const entry of overlays.values()) {
      if (entry.view.webContents !== event.sender) continue
      if (event.senderFrame !== event.sender.mainFrame || !entry.on || entry.sessionID === undefined) return
      takeOver(entry.sessionID)
      return
    }
  }
  ipcMain.on(TAKE_OVER_CHANNEL, onTakeOver)

  const unsubscribe = control.onChange((sessionID) => {
    const window = shownIn(sessionID)
    if (window) sync(window)
  })

  const engine = {
    control,
    pages,
    roots,
    cursor,
    takeOver,
    /** Shows the conversation's page in a local window at `rect`, under its overlay. */
    attach(sessionID, window, rect) {
      if (!windows.local(window)) throw new Error("Visual pages are shown only in a local workspace window")
      const entry = overlayFor(window)
      if (entry.sessionID !== undefined && entry.sessionID !== sessionID) host.detach(entry.sessionID)
      const elsewhere = shownIn(sessionID)
      if (elsewhere && elsewhere !== window) release(sessionID)
      pages.attach(sessionID, window, rect)
      lastShown.set(sessionID, window)
      entry.sessionID = sessionID
      entry.rect = rect
      sync(window)
    },
    detach(sessionID) {
      release(sessionID)
      host.detach(sessionID)
    },
    /** The conversation is gone: its page, root ids and control state go too. */
    forget(sessionID) {
      lastShown.delete(sessionID)
      release(sessionID)
      host.forget(sessionID)
      control.forget(sessionID)
    },
  }

  let stopping
  running = {
    engine,
    stop() {
      stopping ??= (async () => {
        ipcMain.removeListener(TAKE_OVER_CHANNEL, onTakeOver)
        unsubscribe()
        notes.close()
        await channel.close()
        host.stop()
        for (const [window, entry] of overlays) {
          if (!window.isDestroyed() && entry.on) window.contentView.removeChildView(entry.view)
          if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
        }
        overlays.clear()
        if (!hostWindow.isDestroyed()) hostWindow.destroy()
        running = undefined
      })()
      return stopping
    },
  }
  return { url: channel.url, token: channel.token, stop: running.stop, engine }
}
