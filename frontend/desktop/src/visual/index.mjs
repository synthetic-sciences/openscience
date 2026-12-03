// Assembles the visual engine: the file roots, the control lock, one page host
// with its hidden host window, the DevTools-Protocol executor, one overlay per
// window showing a page, the loopback channel the sidecar calls and the note
// pusher that tells the sidecar about take-overs.
import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { app, BrowserWindow, ipcMain } from "electron"
import { createExecutor } from "./cdp.mjs"
import { createNotePusher, startChannel } from "./channel.mjs"
import { createControl } from "./control.mjs"
import { assertVisualRoot, createRoots } from "./files.mjs"
import { TAKE_OVER_CHANNEL, createCursor, createOverlayView, setOverlayMode, showStill } from "./overlay.mjs"
import { createPages } from "./pages.mjs"
import { createPagePolicy } from "./policy.mjs"
import { createRecorder } from "./recorder.mjs"
import { forwardedKey, shouldForward } from "./shortcuts.mjs"

const HOST_WINDOW_TITLE = "OpenScience visual host"
/** The workspace's channel for the pane state the shell pushes. */
export const STATE_CHANNEL = "openscience:visual-state"
const EXPORT_KINDS = new Set(["png", "svg", "webm", "offline"])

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

  // A still belongs to the conversation whose page it shows: once the window
  // shows another page, or none, it comes down, and that operation's own
  // removal is a no-op.
  function clearStill(entry) {
    if (!entry.still) return
    entry.still = undefined
    if (!entry.view.webContents.isDestroyed()) void showStill(entry.view, null)
  }

  // The overlay covers the page while the agent has control and is out of the
  // window while the person has it, except while it shows a still of the page
  // (then in "person" mode: no cursor, no take-over). Adding it again keeps it
  // above the page.
  function sync(window) {
    const entry = overlays.get(window)
    if (!entry || window.isDestroyed()) return
    if (entry.still && entry.still.sessionID !== entry.sessionID) clearStill(entry)
    const agent = entry.sessionID !== undefined && control.state(entry.sessionID).control === "agent"
    if (agent || entry.still) {
      window.contentView.addChildView(entry.view)
      entry.view.setBounds(entry.rect)
      const mode = agent ? "agent" : "person"
      if (!entry.on || entry.mode !== mode) void setOverlayMode(entry.view, mode)
      entry.mode = mode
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
    entry = {
      view,
      cursor: createCursor(view),
      sessionID: undefined,
      rect: undefined,
      on: false,
      mode: "",
      still: undefined,
    }
    overlays.set(window, entry)
    // The window's page goes to another window that shows its conversation; when
    // none does, the page goes with the window, and so does the conversation's state.
    window.once("closed", () => {
      for (const [sessionID, shown] of lastShown) if (shown === window) lastShown.delete(sessionID)
      const closing = overlays.get(window)
      overlays.delete(window)
      if (!closing) return
      const sessionID = closing.sessionID
      if (sessionID !== undefined) {
        const others = [...reports].filter(
          ([other, report]) => other !== window && !other.isDestroyed() && report.sessionID === sessionID,
        )
        if (others.length === 0) forget(sessionID)
        else {
          host.detach(sessionID)
          for (const [other] of others) place(other)
        }
      }
      if (!closing.view.webContents.isDestroyed()) closing.view.webContents.close()
    })
    return entry
  }

  function release(sessionID) {
    const window = shownIn(sessionID)
    if (!window) return
    const entry = overlays.get(window)
    clearStill(entry)
    entry.sessionID = undefined
    sync(window)
  }

  /** sessionID -> the agent command in flight, if any. */
  const busy = new Map()
  const forwarding = new WeakSet()

  // The person's workspace shortcuts keep working while the page has focus; see shortcuts.mjs.
  function forwardShortcuts(sessionID, contents) {
    if (forwarding.has(contents)) return
    forwarding.add(contents)
    contents.on("before-input-event", (event, input) => {
      const window = shownIn(sessionID)
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
      if (!shouldForward(input, { control: control.state(sessionID).control, busy: busy.has(sessionID) })) return
      event.preventDefault()
      window.webContents.sendInputEvent(forwardedKey(input))
    })
  }

  const pages = {
    ...host,
    // Sessions are memoised by the exact project path, so a symlinked path must not make a second one.
    ensure(sessionID, projectDir) {
      const view = host.ensure(sessionID, realpathSync(projectDir))
      forwardShortcuts(sessionID, view.webContents)
      return view
    },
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

  /**
   * A still of the page (`data`, a PNG screenshot of it as drawn) over it in
   * the window that shows it, until the returned function is called.
   */
  async function freeze(sessionID, data) {
    const window = shownIn(sessionID)
    if (!window || window.isDestroyed() || !pages.isAttached(sessionID)) return async () => {}
    const entry = overlays.get(window)
    // Counted per conversation: nested operations on one page share one still.
    if (entry.still?.sessionID !== sessionID) entry.still = { sessionID, count: 0 }
    const still = entry.still
    still.count += 1
    entry.cursor.hide()
    sync(window)
    await showStill(entry.view, data)
    let done = false
    return async () => {
      if (done) return
      done = true
      // Cleared meanwhile (the pane hidden, another page shown, a take-over): nothing left to do.
      if (entry.still !== still) return
      still.count -= 1
      if (still.count > 0) return
      entry.still = undefined
      if (entry.view.webContents.isDestroyed()) return
      await showStill(entry.view, null)
      if (!window.isDestroyed()) sync(window)
    }
  }

  const recorder = createRecorder()
  const execute = createExecutor({ pages, control, cursor, recorder, libDir, freeze })
  /** sessionID -> the project folder the agent's commands named: only the agent sets it. */
  const directories = new Map()
  /** sessionID -> the folder the person opened from, checked, while the agent has named none. */
  const personDirectories = new Map()
  const directoryOf = (sessionID) => directories.get(sessionID) ?? personDirectories.get(sessionID)

  // The agent's commands: the pane shows which one runs, and an open reveals the pane.
  async function agentExecute(command, signal) {
    busy.set(command.sessionID, command.action)
    push(command.sessionID)
    let opened = false
    try {
      const value = await execute(command, signal)
      if (command.action === "open") {
        directories.set(command.sessionID, command.directory)
        opened = true
      }
      return value
    } finally {
      busy.delete(command.sessionID)
      push(command.sessionID, opened)
    }
  }

  const channel = await startChannel({ control, execute: agentExecute })
  const notes = createNotePusher({ sidecar, token: channel.token })

  function takeOver(sessionID) {
    if (control.state(sessionID).control === "person") return
    // The person asked for the page: they see it as it is, mid-operation, rather than a still.
    const window = shownIn(sessionID)
    if (window) clearStill(overlays.get(window))
    cursor.hide(sessionID)
    control.takeOver(sessionID)
    notes.push(sessionID, "took_over")
  }

  // Control goes back to the agent, which is told; an open it asked for meanwhile runs now.
  function handBack(sessionID) {
    if (control.state(sessionID).control !== "person") return
    const { queuedOpen } = control.handBack(sessionID)
    notes.push(sessionID, "handed_back")
    const directory = directories.get(sessionID)
    if (!queuedOpen || directory === undefined) return
    const command = { sessionID, directory, action: "open", args: { file: queuedOpen.file } }
    void control
      .run(sessionID, "open", command.args, (signal) => agentExecute(command, signal))
      .catch((error) =>
        console.warn(`The queued visual open failed: ${error instanceof Error ? error.message : error}`),
      )
  }

  // The person opens a file in the page: it runs in turn with the agent's commands,
  // whoever has control (an action the control lock never queues or refuses).
  async function personOpen(sessionID, directory, file) {
    const outcome = await control.run(sessionID, "switch", { file }, (signal) =>
      execute({ sessionID, directory, action: "open", args: { file } }, signal),
    )
    if (outcome.status !== "ran") throw new Error("The visual could not be opened")
  }

  // The folder a person's open may name: the agent's, once it named one; before
  // that, any folder that is not the home folder or a root (the file is then
  // checked inside it, as the agent's are).
  async function personDirectory(sessionID, directory) {
    const recorded = directories.get(sessionID)
    if (recorded !== undefined) {
      if (path.resolve(directory) !== path.resolve(recorded))
        throw new Error("The visual must be opened from the conversation's project folder")
      return recorded
    }
    try {
      await fs.realpath(directory)
    } catch {
      throw new Error("The project folder does not exist")
    }
    assertVisualRoot(directory, os.homedir())
    return directory
  }

  /** window -> the pane its workspace last reported: { sessionID, rect, visible, occluded } */
  const reports = new Map()
  /** sessionID -> the file a page reload was tried for, so a failing one is not retried on every report. */
  const restored = new Map()

  function readReport(value) {
    if (!value || typeof value !== "object") return
    const sessionID = typeof value.sessionID === "string" && value.sessionID ? value.sessionID : undefined
    const r = value.rect
    const rect =
      r &&
      typeof r === "object" &&
      [r.x, r.y, r.width, r.height].every((n) => typeof n === "number" && Number.isFinite(n)) &&
      r.width >= 1 &&
      r.height >= 1
        ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
        : undefined
    return { sessionID, rect, visible: value.visible === true, occluded: value.occluded === true }
  }

  function stateFor(sessionID, window, reveal) {
    const current = control.state(sessionID)
    const shown = shownIn(sessionID)
    return {
      sessionID,
      tabs: current.tabs,
      ...(current.file !== undefined ? { active: current.file } : {}),
      control: current.control,
      shownElsewhere: Boolean(shown && shown !== window),
      ...(busy.has(sessionID) ? { busy: busy.get(sessionID) } : {}),
      ...(reveal ? { reveal: true } : {}),
    }
  }

  /** Tells every window that reports the conversation what its pane shows. */
  function push(sessionID, reveal = false) {
    for (const [window, report] of reports) {
      if (report.sessionID !== sessionID || window.isDestroyed() || window.webContents.isDestroyed()) continue
      window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, reveal))
    }
  }

  // A page evicted while nobody looked at it comes back from its file when the pane
  // shows again: tried once while it fails, and again after any later eviction.
  function restore(sessionID) {
    const { file } = control.state(sessionID)
    const directory = directoryOf(sessionID)
    if (file === undefined || directory === undefined || restored.get(sessionID) === file) return
    restored.set(sessionID, file)
    personOpen(sessionID, directory, file).then(
      () => restored.delete(sessionID),
      (error) => console.warn(`The visual could not be reopened: ${error instanceof Error ? error.message : error}`),
    )
  }

  // One page, one window: the first window that shows a conversation keeps its page
  // until it lets go; the native view is out of the window whenever the pane is
  // hidden or something of the workspace's is drawn over it.
  function place(window) {
    const report = reports.get(window)
    const showing = overlays.get(window)?.sessionID
    if (showing !== undefined && showing !== report?.sessionID) letGo(showing)
    const sessionID = report?.sessionID
    if (sessionID === undefined) return
    if (!report.visible || report.occluded || !report.rect) {
      if (shownIn(sessionID) === window) letGo(sessionID)
    } else if (!shownIn(sessionID) || shownIn(sessionID) === window) {
      if (pages.contents(sessionID)) {
        engine.attach(sessionID, window, report.rect)
        restored.delete(sessionID)
      } else restore(sessionID)
    }
    push(sessionID)
  }

  // A window stops showing the conversation: another window that has it on screen takes it.
  function letGo(sessionID) {
    engine.detach(sessionID)
    for (const [other, report] of reports) if (report.sessionID === sessionID) place(other)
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
    // A page that now exists (or no longer does) goes where its conversation is on screen.
    for (const [other, report] of reports) if (report.sessionID === sessionID) place(other)
  })

  function forget(sessionID) {
    lastShown.delete(sessionID)
    directories.delete(sessionID)
    personDirectories.delete(sessionID)
    restored.delete(sessionID)
    busy.delete(sessionID)
    release(sessionID)
    host.forget(sessionID)
    control.forget(sessionID)
  }

  async function closeTab(sessionID, file) {
    const before = control.state(sessionID).file
    control.closeTab(sessionID, file)
    const { tabs, file: next } = control.state(sessionID)
    if (tabs.length === 0) {
      // Nothing left to show: the page and its root ids go; control stays as it was.
      release(sessionID)
      host.destroy(sessionID)
      push(sessionID)
      return
    }
    const directory = directoryOf(sessionID)
    if (next !== before && next !== undefined && directory !== undefined) await personOpen(sessionID, directory, next)
  }

  const engine = {
    control,
    pages,
    roots,
    cursor,
    takeOver,
    /** The executor's freeze-frame (see freeze above); here for tests and the smoke. */
    freeze,
    /** Shows the conversation's page in a local window at `rect`, under its overlay. */
    attach(sessionID, window, rect) {
      if (!windows.local(window)) throw new Error("Visual pages are shown only in a local workspace window")
      const entry = overlayFor(window)
      if (entry.sessionID !== undefined && entry.sessionID !== sessionID) {
        host.detach(entry.sessionID)
        // The cursor marked a spot on the page just replaced: over this one it
        // would point at nothing (seen in the smoke as a ring and label left
        // where the previous conversation's agent last clicked).
        entry.cursor.hide()
      }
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
    forget,
    handBack,
    /**
     * The pane of a local window: which conversation it shows, where, and whether
     * it can be seen. `rect` is in window DIPs.
     */
    report(window, value) {
      if (!windows.local(window)) return
      const report = readReport(value)
      if (!report) return
      if (!reports.has(window)) {
        window.once("closed", () => {
          const last = reports.get(window)
          reports.delete(window)
          if (last?.sessionID !== undefined)
            for (const [other, r] of reports) if (r.sessionID === last.sessionID) place(other)
        })
      }
      reports.set(window, report)
      place(window)
    },
    /** A pane action of the person's, or "forget" when the workspace deleted the conversation. */
    async act(sessionID, action, file) {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (action === "take_over") return takeOver(sessionID)
      if (action === "hand_back") return handBack(sessionID)
      if (action === "forget") return forget(sessionID)
      if (action !== "switch_tab" && action !== "close_tab") throw new Error(`Unknown visual control action: ${action}`)
      if (control.state(sessionID).control === "agent" && busy.has(sessionID)) {
        throw new Error("The agent is using the visual: wait until it is done, or take over")
      }
      if (typeof file !== "string" || !control.state(sessionID).tabs.includes(file)) {
        throw new Error(`${file} is not open in this conversation`)
      }
      if (action === "close_tab") return closeTab(sessionID, file)
      const directory = directoryOf(sessionID)
      if (directory === undefined) throw new Error("The visual's project folder is not known")
      await personOpen(sessionID, directory, file)
    },
    /** "Open in Visual": the person opens a project file in the conversation's page. */
    async open(sessionID, directory, file) {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (typeof directory !== "string" || !path.isAbsolute(directory))
        throw new Error("directory must be an absolute path")
      if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("file must be an absolute path")
      const folder = await personDirectory(sessionID, directory)
      await personOpen(sessionID, folder, file)
      if (!directories.has(sessionID)) personDirectories.set(sessionID, folder)
    },
    /**
     * The pane's Export menu: a new file beside the visual, in its exports/
     * folder. In turn with the agent's commands, whoever has control.
     * @returns {Promise<string>} the file's absolute path
     */
    async exportAs(sessionID, kind, options) {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (!EXPORT_KINDS.has(kind)) throw new Error("Unknown visual export")
      const directory = directoryOf(sessionID)
      if (directory === undefined || control.state(sessionID).file === undefined)
        throw new Error("No visual is open in this conversation")
      const duration = typeof options?.duration === "number" ? options.duration : undefined
      const args = { kind, ...(duration !== undefined ? { duration } : {}) }
      const outcome = await control.run(sessionID, "export", args, (signal) =>
        execute({ sessionID, directory, action: "export", args }, signal),
      )
      if (outcome.status !== "ran") throw new Error("The visual could not be exported")
      return outcome.value.result.path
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
        recorder.stop()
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
