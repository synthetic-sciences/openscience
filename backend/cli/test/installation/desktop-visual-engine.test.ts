import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { GlobalWindow } from "happy-dom"
import {
  CURSOR_GLIDE_MAX_MS,
  CURSOR_GLIDE_MS,
  CURSOR_PAUSE_MS,
  glideMs,
} from "../../../../frontend/desktop/src/visual/cdp-core.mjs"
import { AGENT_GRACE_MS } from "../../../../frontend/desktop/src/visual/web-gate.mjs"
import { SIGNIN_WATCH } from "../../../../frontend/desktop/src/visual/web-cdp.mjs"

// The engine's modules import "electron"; these fakes stand in for the parts
// they use, so startVisualEngine runs here with its real channel, control lock,
// note pusher and page host.

class FakeContents extends EventEmitter {
  sent: [string, unknown][] = []
  files: string[] = []
  closed = false
  mainFrame = { name: "main" }
  openHandler: ((details: unknown) => { action: string }) | undefined
  inputs: unknown[] = []
  attached = false
  /** A website tab's contents keep the address they load; a visual page's report none. */
  web = false
  url = ""
  /** The DevTools-Protocol commands sent to this page. */
  commands: string[] = []
  /** What the page's isolated world answers (the visual link bar asks for transient user activation). */
  isolated: (code: string) => unknown = () => undefined
  debugger = Object.assign(new EventEmitter(), {
    isAttached: () => this.attached,
    attach: () => void (this.attached = true),
    detach: () => {
      this.attached = false
      this.debugger.emit("detach", {}, "target closed")
    },
    sendCommand: async (method: string): Promise<any> => {
      this.commands.push(method)
      return {}
    },
  })
  focused = false
  focus() {
    this.focused = true
  }
  sendInputEvent(input: unknown) {
    this.inputs.push(input)
  }
  /** The overlay page reports a still drawn on this channel; here at once, as a drawn page would. */
  ipc = new EventEmitter()
  send(channel: string, value: any) {
    this.sent.push([channel, value])
    if (channel === "visual-overlay:freeze")
      queueMicrotask(() => this.ipc.emit("visual-overlay:still", { senderFrame: this.mainFrame }, value.token))
  }
  loadFile(file: string) {
    this.files.push(file)
    return Promise.resolve()
  }
  loadURL(url: string) {
    if (this.web) this.url = url
    return Promise.resolve()
  }
  getURL() {
    return this.url
  }
  isLoading() {
    return false
  }
  getOSProcessId() {
    return 0
  }
  executeJavaScriptInIsolatedWorld(_world: number, scripts: { code: string }[]) {
    return Promise.resolve(this.isolated(scripts[0].code))
  }
  getTitle() {
    return ""
  }
  isDestroyed() {
    return this.closed
  }
  close() {
    this.closed = true
  }
  setWindowOpenHandler(handler: (details: unknown) => { action: string }) {
    this.openHandler = handler
  }
  setWebRTCIPHandlingPolicy() {}
  /** Each setBackgroundThrottling call: the value, and whether the view was in a window then. */
  throttling: { allowed: boolean; inWindow: boolean }[] = []
  setBackgroundThrottling(allowed: boolean) {
    const view = views.find((candidate) => candidate.webContents === this)
    this.throttling.push({ allowed, inWindow: windows.some((window) => window.children.includes(view)) })
  }
  reloads = 0
  reload() {
    this.reloads++
  }
}

const views: FakeView[] = []
class FakeView {
  webContents: FakeContents
  bounds: unknown
  background: string | undefined
  constructor(public options: any) {
    this.webContents = options?.webContents ?? new FakeContents()
    // Website tabs run without plugins; visual pages and overlays do not say.
    if (options?.webPreferences?.plugins === false) this.webContents.web = true
    views.push(this)
  }
  setBounds(bounds: unknown) {
    this.bounds = bounds
  }
  setBackgroundColor(color: string) {
    this.background = color
  }
}

/** A plain view (the one-pixel shield over a parked page). */
class FakePlainView {
  bounds: any
  background: string | undefined
  setBounds(bounds: unknown) {
    this.bounds = bounds
  }
  setBackgroundColor(color: string) {
    this.background = color
  }
}

const windows: FakeWindow[] = []
let focused: FakeWindow | undefined
class FakeWindow extends EventEmitter {
  static getAllWindows() {
    return windows.filter((window) => !window.destroyed)
  }
  static getFocusedWindow() {
    return focused
  }
  children: any[] = []
  webContents = new FakeContents()
  destroyed = false
  visible = true
  minimized = false
  contentView = {
    addChildView: (view: any) => {
      this.children = [...this.children.filter((child) => child !== view), view]
    },
    removeChildView: (view: any) => {
      this.children = this.children.filter((child) => child !== view)
    },
  }
  constructor(public options: any = {}) {
    super()
    windows.push(this)
  }
  isDestroyed() {
    return this.destroyed
  }
  isVisible() {
    return this.visible
  }
  isMinimized() {
    return this.minimized
  }
  size = [1000, 700]
  getContentSize() {
    return this.size
  }
  getBackgroundColor() {
    return "#123456"
  }
  resize(width: number, height: number) {
    this.size = [width, height]
    this.emit("resize")
  }
  minimize() {
    this.minimized = true
    this.emit("minimize")
  }
  showInactive() {
    this.visible = true
  }
  hide() {
    this.visible = false
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit("closed")
  }
}

const partitions: string[] = []
function fakeSession() {
  return {
    protocol: { handle() {} },
    webRequest: { onBeforeRequest() {}, onHeadersReceived() {}, onBeforeRedirect() {} },
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setSpellCheckerEnabled() {},
    on() {},
    setProxy: () => Promise.resolve(),
    resolveHost: async () => ({ endpoints: [{ address: "93.184.215.14" }] }),
    clearStorageData: async () => {},
    clearCache: async () => {},
  }
}

const switches = new Set<string>()
/** The app's user-data folder for the web engine's files (downloads, sign-ins). */
const userData = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-engine-test-"))
afterAll(() => fs.rm(userData, { recursive: true, force: true }))
const ipcMain = new EventEmitter()
/** app.getPath overrides for one test (the Downloads folder). */
const appPaths: Record<string, string> = {}

const previews: {
  window: FakeWindow
  options: { message: string; detail: string; defaultId: number; cancelId: number }
}[] = []
const responses: (() => number)[] = []
let selectionMenu: { label?: string; click?: () => void; enabled?: boolean }[] = []
mock.module("electron", () => ({
  dialog: {
    async showMessageBox(window: FakeWindow, options: (typeof previews)[number]["options"]) {
      previews.push({ window, options })
      return { response: responses.shift()?.() ?? 0 }
    },
  },
  Menu: {
    buildFromTemplate: (items: typeof selectionMenu) => ({
      popup: () => {
        selectionMenu = items
      },
    }),
  },
  app: {
    commandLine: { hasSwitch: (name: string) => switches.has(name) },
    on() {},
    getPath: (name: string) => appPaths[name] ?? path.join(userData, name),
  },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  View: FakePlainView,
  ipcMain,
  screen: { getDisplayMatching: () => ({ scaleFactor: 1 }) },
  // No keyring here: the web partition stays in memory.
  safeStorage: { getSelectedStorageBackend: () => "basic_text" },
  session: {
    fromPartition(name: string) {
      partitions.push(name)
      return fakeSession()
    },
  },
}))

let startVisualEngine: (options: any) => Promise<any>
beforeAll(async () => {
  ;({ startVisualEngine } = await import("../../../../frontend/desktop/src/visual/index.mjs"))
})

const platform = process.platform
// Overriding process.platform cannot give a Mac or Windows host Linux's
// descriptor paths. The Linux browser job exercises every real file write.
const linux = test.skipIf(platform !== "linux")
const sandboxEnv = process.env.ELECTRON_DISABLE_SANDBOX
const devEnv = process.env.OPENSCIENCE_VISUAL_ENGINE
let running: any
let sidecar: ReturnType<typeof Bun.serve> | undefined
const notes: unknown[] = []
/** What the test sidecar answers a note. */
let noteStatus = 204

afterEach(async () => {
  await running?.stop()
  running = undefined
  sidecar?.stop(true)
  sidecar = undefined
  notes.length = 0
  noteStatus = 204
  Object.defineProperty(process, "platform", { value: platform })
  switches.clear()
  if (sandboxEnv === undefined) delete process.env.ELECTRON_DISABLE_SANDBOX
  else process.env.ELECTRON_DISABLE_SANDBOX = sandboxEnv
  if (devEnv === undefined) delete process.env.OPENSCIENCE_VISUAL_ENGINE
  else process.env.OPENSCIENCE_VISUAL_ENGINE = devEnv
  views.length = 0
  windows.length = 0
  focused = undefined
  ipcMain.removeAllListeners()
  for (const name of Object.keys(appPaths)) delete appPaths[name]
})

const local = new Set<FakeWindow>()
async function start() {
  sidecar = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      notes.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      })
      return new Response(null, { status: noteStatus })
    },
  })
  const address = `http://127.0.0.1:${sidecar.port}`
  running = await startVisualEngine({
    windows: { local: (window: FakeWindow) => local.has(window) },
    sidecar: () => address,
    libDir: path.join(os.tmpdir(), "openscience-visual-lib-missing"),
    userData,
  })
  return running
}

function workspaceWindow() {
  const window = new FakeWindow()
  local.add(window)
  return window
}

const RECT = { x: 400, y: 80, width: 640, height: 480 }

/** The overlay view: the only one made transparent. */
const isOverlay = (view: any) => view?.background === "#00000000"

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await Bun.sleep(10)
}

test("the engine requires a supported platform, a local window and the renderer sandbox", async () => {
  Object.defineProperty(process, "platform", { value: "freebsd" })
  delete process.env.OPENSCIENCE_VISUAL_ENGINE
  expect(await start()).toBeUndefined()
  expect(windows).toHaveLength(0)
  expect(ipcMain.eventNames()).toEqual([])

  Object.defineProperty(process, "platform", { value: "linux" })
  switches.add("no-sandbox")
  expect(await start()).toBeUndefined()
  switches.clear()

  process.env.ELECTRON_DISABLE_SANDBOX = "1"
  expect(await start()).toBeUndefined()
  // Set at all, even empty, Electron runs without the sandbox.
  process.env.ELECTRON_DISABLE_SANDBOX = ""
  expect(await start()).toBeUndefined()
  delete process.env.ELECTRON_DISABLE_SANDBOX
  expect(windows).toHaveLength(0)

  const engine = await start()
  expect(engine.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(engine.token).toMatch(/^[0-9a-f]{64}$/)

  // A remote workspace window never shows a visual page.
  const remote = new FakeWindow()
  engine.engine.pages.ensure("ses_remote", os.tmpdir())
  expect(() => engine.engine.attach("ses_remote", remote, RECT)).toThrow()
  expect(remote.children).toEqual([])
})

test("developers opt in on other platforms with OPENSCIENCE_VISUAL_ENGINE=1, still only with the sandbox", async () => {
  Object.defineProperty(process, "platform", { value: "freebsd" })
  process.env.OPENSCIENCE_VISUAL_ENGINE = "1"
  switches.add("no-sandbox")
  expect(await start()).toBeUndefined()
  switches.clear()
  expect(await start()).toBeDefined()
})

test("the host window starts hidden, off screen, unfocusable and unthrottled", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  await start()
  expect(windows).toHaveLength(1)
  const options = windows[0].options
  expect(options.show).toBe(false)
  expect(options.x).toBeLessThan(-10_000)
  expect(options.y).toBeLessThan(-10_000)
  expect(options.width).toBeGreaterThanOrEqual(1280)
  expect(options.height).toBeGreaterThanOrEqual(800)
  expect(options.paintWhenInitiallyHidden).toBe(true)
  expect(options.skipTaskbar).toBe(true)
  expect(options.focusable).toBe(false)
  expect(options.webPreferences.backgroundThrottling).toBe(false)
})

test("a second engine cannot start while one runs, and stop releases everything", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = await start()
  await expect(
    startVisualEngine({ windows: { local: () => true }, sidecar: () => undefined, libDir: os.tmpdir() }),
  ).rejects.toThrow()
  const window = workspaceWindow()
  engine.engine.pages.ensure("ses_a", os.tmpdir())
  engine.engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  const host = windows[0]

  await engine.stop()
  running = undefined
  expect(ipcMain.listenerCount("visual-overlay:take-over")).toBe(0)
  expect(ipcMain.listenerCount("visual-overlay:forward")).toBe(0)
  expect(host.destroyed).toBe(true)
  expect(overlay.webContents.closed).toBe(true)
  expect(window.children).toEqual([])
  expect(engine.engine.pages.contents("ses_a")).toBeUndefined()
  const refused = await fetch(`${engine.url}/command`, { method: "POST" }).then(
    () => "answered",
    () => "closed",
  )
  expect(refused).toBe("closed")
  expect(await start()).toBeDefined()
})

test("the overlay sits above the page, sandboxed, transparent, from its own file", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)

  expect(window.children).toHaveLength(2)
  expect(window.children[0]).toBe(page)
  const overlay = window.children[1] as FakeView
  expect(overlay.bounds).toEqual(RECT)
  expect(overlay.background).toBe("#00000000")
  const prefs = overlay.options.webPreferences
  expect(prefs.sandbox).toBe(true)
  expect(prefs.contextIsolation).toBe(true)
  expect(prefs.nodeIntegration).toBe(false)
  // Its load would take the keyboard from the workspace.
  expect(prefs.focusOnNavigation).toBe(false)
  // Out of the window and back, Electron 44 would leave it hidden: no cursor drawn ever again (see keepShown).
  expect(overlay.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  expect(path.basename(prefs.preload)).toBe("overlay-preload.cjs")
  expect(overlay.webContents.files.map((file) => path.basename(file))).toEqual(["overlay.html"])
  expect(overlay.webContents.openHandler?.({ url: "https://example.com" })).toEqual({ action: "deny" })
  let prevented = false
  overlay.webContents.emit("will-navigate", { preventDefault: () => (prevented = true) }, "https://example.com")
  expect(prevented).toBe(true)
  await settle(() => overlay.webContents.sent.some(([channel]) => channel === "visual-overlay:mode"))
  expect(overlay.webContents.sent).toContainEqual(["visual-overlay:mode", "agent"])
})

test("take-over is accepted only from the overlay's own webContents", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView

  // Another renderer (the workspace, a visual page, a second overlay) cannot take over.
  const stranger = new FakeContents()
  ipcMain.emit("visual-overlay:take-over", { sender: stranger, senderFrame: stranger.mainFrame })
  const pageContents = (window.children[0] as FakeView).webContents
  ipcMain.emit("visual-overlay:take-over", { sender: pageContents, senderFrame: pageContents.mainFrame })
  // A subframe of the overlay cannot either.
  ipcMain.emit("visual-overlay:take-over", { sender: overlay.webContents, senderFrame: { name: "child" } })
  await Bun.sleep(50)
  expect(engine.control.state("ses_a").control).toBe("agent")
  expect(notes).toEqual([])
  expect(window.children).toContain(overlay)

  ipcMain.emit("visual-overlay:take-over", { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame })
  expect(engine.control.state("ses_a").control).toBe("person")
  // While the person has control the overlay is out of the window; the cursor is hidden.
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !window.children.some(isOverlay))
  expect(window.children).not.toContain(overlay)
  await settle(() => notes.length > 0)
  expect(overlay.webContents.sent).toContainEqual(["visual-overlay:cursor", null])
  expect(notes).toEqual([
    {
      path: "/desktop/visual/notes",
      authorization: `Bearer ${started.token}`,
      body: { sessionID: "ses_a", note: "took_over" },
    },
  ])

  // A second click (already the person's) pushes nothing more.
  ipcMain.emit("visual-overlay:take-over", { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame })
  await Bun.sleep(50)
  expect(notes).toHaveLength(1)

  // Handing back puts the overlay back on top.
  engine.control.handBack("ses_a")
  expect(window.children.at(-1)).toBe(overlay)
})

test("the cursor goes to the overlay of the window showing that conversation, and nowhere when none does", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const one = workspaceWindow()
  const two = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.pages.ensure("ses_b", os.tmpdir())
  engine.pages.ensure("ses_c", os.tmpdir())
  engine.attach("ses_a", one, RECT)
  engine.attach("ses_b", two, RECT)
  const overlayOne = one.children[1] as FakeView
  const overlayTwo = two.children[1] as FakeView
  const box = { x: 10, y: 20, width: 30, height: 40 }

  await engine.cursor.show("Drag the slider", box, "ses_b")
  const cursorOf = (view: FakeView) => view.webContents.sent.filter(([channel]) => channel === "visual-overlay:cursor")
  expect(cursorOf(overlayTwo)).toEqual([["visual-overlay:cursor", { label: "Drag the slider", box, glide: 0 }]])
  expect(cursorOf(overlayOne)).toEqual([])

  await engine.cursor.show("parked", box, "ses_c")
  expect(views.filter((view) => cursorOf(view).some(([, value]) => (value as any)?.label === "parked"))).toEqual([])

  // Switching the window to another conversation hides the old cursor and moves the cursor's target.
  engine.attach("ses_c", two, RECT)
  await engine.cursor.show("now c", box, "ses_c")
  await engine.cursor.show("b is away", box, "ses_b")
  expect(cursorOf(overlayTwo).map(([, value]) => (value === null ? null : (value as any).label))).toEqual([
    "Drag the slider",
    null,
    "now c",
  ])
  expect(engine.pages.isAttached("ses_b")).toBe(false)
})

test("the cursor is drawn only at a real target: never for a missing, empty or unplaced box", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  const cursorOf = () => overlay.webContents.sent.filter(([channel]) => channel === "visual-overlay:cursor")
  for (const box of [
    null,
    undefined,
    { x: 0, y: 0, width: 0, height: 0 },
    { x: 40, y: 40, width: 0, height: 20 },
    { x: Number.NaN, y: 10, width: 20, height: 20 },
  ]) {
    await engine.cursor.show("Type 'diffusion models'", box as any, "ses_a")
  }
  expect(cursorOf()).toEqual([])
  const box = { x: 40, y: 40, width: 120, height: 30 }
  await engine.cursor.show("Type 'diffusion models'", box, "ses_a")
  expect(cursorOf()).toEqual([["visual-overlay:cursor", { label: "Type 'diffusion models'", box, glide: 0 }]])
})

test("a window switched to another conversation no longer shows the last one's cursor; re-attaching the same one keeps it", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.pages.ensure("ses_b", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  const cursorOf = () => overlay.webContents.sent.filter(([channel]) => channel === "visual-overlay:cursor")
  await engine.cursor.show("Click the button", { x: 300, y: 200, width: 160, height: 60 }, "ses_a")
  // The pane resizing re-attaches the same conversation: the cursor stays.
  engine.attach("ses_a", window, { ...RECT, width: RECT.width - 10 })
  await Bun.sleep(50)
  expect(cursorOf().at(-1)?.[1]).toMatchObject({ label: "Click the button" })
  // Both under the agent's control, so the overlay stays up; the cursor goes.
  engine.attach("ses_b", window, RECT)
  expect(window.children.at(-1)).toBe(overlay)
  await settle(() => cursorOf().at(-1)?.[1] === null)
  expect(cursorOf().at(-1)).toEqual(["visual-overlay:cursor", null])
})

test("a still covers a shown page: the overlay is put up for it when the person has control, and taken down after", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  const of = (channel: string) =>
    overlay.webContents.sent.filter(([c]) => c === channel).map(([, value]) => value as any)
  engine.takeOver("ses_a")
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !window.children.some(isOverlay))
  expect(window.children).not.toContain(overlay)

  const hide = await engine.freeze("ses_a", "aW1hZ2U=")
  // Above the page, at its rect, in "person" mode: no cursor drawn and no click taken as a take-over.
  expect(window.children.at(-1)).toBe(overlay)
  expect(overlay.bounds).toEqual(RECT)
  await settle(() => of("visual-overlay:mode").at(-1) === "person")
  expect(of("visual-overlay:mode").at(-1)).toBe("person")
  expect(of("visual-overlay:freeze").map((v) => v.data)).toEqual(["aW1hZ2U="])
  expect(of("visual-overlay:cursor").at(-1)).toBeNull()
  // The still is down before the overlay leaves the window.
  await hide()
  expect(of("visual-overlay:freeze").map((v) => v.data)).toEqual(["aW1hZ2U=", null])
  await settle(() => !window.children.includes(overlay))
  expect(window.children).not.toContain(overlay)
  await hide()
  expect(of("visual-overlay:freeze")).toHaveLength(2)

  // Under the agent's control the overlay stays, in agent mode, after the still comes down.
  engine.handBack("ses_a")
  expect(window.children.at(-1)).toBe(overlay)
  const again = await engine.freeze("ses_a", "aW1hZ2U=")
  await again()
  expect(window.children.at(-1)).toBe(overlay)
  await settle(() => of("visual-overlay:mode").at(-1) === "agent")
  expect(of("visual-overlay:mode").at(-1)).toBe("agent")

  // A page nobody sees is not frozen.
  engine.pages.ensure("ses_parked", os.tmpdir())
  const none = await engine.freeze("ses_parked", "aW1hZ2U=")
  await none()
  expect(views.flatMap((view) => view.webContents.sent).filter(([c]) => c === "visual-overlay:freeze")).toHaveLength(4)
})

/** The overlay's still messages: the data of each, null for "take it down". */
const stillsOf = (view: FakeView) =>
  view.webContents.sent.filter(([c]) => c === "visual-overlay:freeze").map(([, value]) => (value as any).data)

test("a still never outlives its page: hiding the pane takes it and the overlay down", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  engine.takeOver("ses_a")
  const hide = await engine.freeze("ses_a", "aW1hZ2U=")
  expect(window.children.at(-1)).toBe(overlay)
  engine.detach("ses_a")
  // No still and no overlay over the workspace where the pane was.
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  expect(window.children).not.toContain(overlay)
  // The operation's own removal is then a no-op.
  await hide()
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  expect(window.children).not.toContain(overlay)
})

test("a still of one conversation never covers another's page in the same window", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.pages.ensure("ses_b", os.tmpdir())
  engine.pages.ensure("ses_c", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  engine.takeOver("ses_a")
  engine.takeOver("ses_b")
  const hideA = await engine.freeze("ses_a", "aW1hZ2U=")
  // B is the person's: nothing of A's is left over it, and no overlay that a click could land on.
  engine.attach("ses_b", window, RECT)
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  expect(window.children).not.toContain(overlay)
  ipcMain.emit("visual-overlay:take-over", { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame })
  // Only the two take-overs asked for above reach the sidecar; the click over B is not one.
  const tookOver = () => notes.filter((n: any) => n.body?.note === "took_over").length
  await settle(() => tookOver() >= 2)
  await Bun.sleep(50)
  expect(tookOver()).toBe(2)
  await hideA()
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  expect(window.children).not.toContain(overlay)

  // C is the agent's: its own overlay is up, in agent mode, without A's still.
  engine.attach("ses_a", window, RECT)
  const again = await engine.freeze("ses_a", "c3RpbGw=")
  engine.attach("ses_c", window, RECT)
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay).slice(-2)).toEqual(["c3RpbGw=", null])
  expect(window.children.at(-1)).toBe(overlay)
  await settle(() => overlay.webContents.sent.filter(([c]) => c === "visual-overlay:mode").at(-1)?.[1] === "agent")
  expect(overlay.webContents.sent.filter(([c]) => c === "visual-overlay:mode").at(-1)?.[1]).toBe("agent")
  await again()
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay).slice(-2)).toEqual(["c3RpbGw=", null])
})

test("a take-over takes the still down at once, while the operation is still running", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.pages.ensure("ses_b", os.tmpdir())
  const other = workspaceWindow()
  engine.attach("ses_a", window, RECT)
  engine.attach("ses_b", other, RECT)
  const overlay = window.children[1] as FakeView
  const overlayB = other.children[1] as FakeView
  // The overlay's click.
  const hide = await engine.freeze("ses_a", "aW1hZ2U=")
  ipcMain.emit("visual-overlay:take-over", { sender: overlay.webContents, senderFrame: overlay.webContents.mainFrame })
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  expect(window.children).not.toContain(overlay)
  await hide()
  await settle(() => stillsOf(overlay).at(-1) === null)
  expect(stillsOf(overlay)).toEqual(["aW1hZ2U=", null])
  // The pane's Take over.
  const hideB = await engine.freeze("ses_b", "aW1hZ2U=")
  engine.takeOver("ses_b")
  await settle(() => stillsOf(overlayB).at(-1) === null)
  expect(stillsOf(overlayB)).toEqual(["aW1hZ2U=", null])
  expect(other.children).not.toContain(overlayB)
  await hideB()
  await settle(() => stillsOf(overlayB).at(-1) === null)
  expect(stillsOf(overlayB)).toEqual(["aW1hZ2U=", null])
})

test("a page parked for rendering goes back under the overlay", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  // Minimised: the page is parked in the host window while the agent renders it.
  window.visible = false
  await engine.pages.withRendering("ses_a", async () => {
    expect(windows[0].children).toContain(page)
  })
  window.visible = true
  expect(window.children).toEqual([page, overlay])
})

/** Parked: one pixel over the window's bottom-right corner, under a one-pixel shield in its background colour. */
function offEdge(window: FakeWindow, view: FakeView) {
  const [width, height] = window.getContentSize()
  const bounds = view.bounds as any
  if (!window.children.includes(view) || bounds.x !== width - 1 || bounds.y !== height - 1) return false
  const shields = window.children.filter((child) => child instanceof FakePlainView)
  return (
    shields.length === 1 &&
    window.children.indexOf(shields[0]) > window.children.indexOf(view) &&
    JSON.stringify(shields[0].bounds) === JSON.stringify({ x: width - 1, y: height - 1, width: 1, height: 1 }) &&
    shields[0].background === "#123456"
  )
}

test("a parked page renders just beyond the corner of a visible workspace window, never in the host window", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const host = windows[0]
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_parked", os.tmpdir())
  engine.attach("ses_parked", window, RECT)
  const overlay = window.children[1] as FakeView
  engine.detach("ses_parked")
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !window.children.some(isOverlay))
  expect(window.children).toEqual([])
  host.visible = false

  await engine.pages.withRendering("ses_parked", async () => {
    expect(offEdge(window, page)).toBe(true)
    // At the size it was last shown at.
    expect((page.bounds as any).width).toBe(RECT.width)
    expect((page.bounds as any).height).toBe(RECT.height)
    expect(host.visible).toBe(false)
    expect(host.children).not.toContain(page)
    // The cursor is never drawn for it, and the overlay is not over it.
    await engine.cursor.show("parked", { x: 1, y: 1, width: 1, height: 1 }, "ses_parked")
    expect(
      overlay.webContents.sent.some(([channel, value]) => channel === "visual-overlay:cursor" && value !== null),
    ).toBe(false)
    expect(window.children).not.toContain(overlay)
    expect(engine.pages.isAttached("ses_parked")).toBe(false)
  })
  expect(window.children).not.toContain(page)
  // The shield goes with it.
  expect(window.children).toEqual([])
  expect(host.visible).toBe(false)
})

test("parking prefers the conversation's own window, then the focused one, then any visible one", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const one = workspaceWindow()
  const two = workspaceWindow()
  const three = workspaceWindow()
  const remote = new FakeWindow()
  const page = engine.pages.ensure("ses_parked", os.tmpdir())
  engine.attach("ses_parked", two, RECT)
  engine.detach("ses_parked")
  focused = three
  await engine.pages.withRendering("ses_parked", async () => expect(offEdge(two, page)).toBe(true))
  two.minimize()
  await engine.pages.withRendering("ses_parked", async () => expect(offEdge(three, page)).toBe(true))
  three.visible = false
  await engine.pages.withRendering("ses_parked", async () => expect(offEdge(one, page)).toBe(true))
  // Never a remote workspace's window.
  one.visible = false
  focused = remote
  await engine.pages.withRendering("ses_parked", async () => {
    expect(remote.children).not.toContain(page)
    expect(windows[0].children).toContain(page)
  })
})

test("a parking window minimised or closed mid-render hands the page on", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const host = windows[0]
  host.visible = false
  const one = workspaceWindow()
  const two = workspaceWindow()
  const page = engine.pages.ensure("ses_parked", os.tmpdir())
  engine.attach("ses_parked", one, RECT)
  engine.detach("ses_parked")
  let release = () => {}
  const rendering = engine.pages.withRendering("ses_parked", () => new Promise<void>((resolve) => (release = resolve)))
  expect(offEdge(one, page)).toBe(true)
  // A resize moves the corner: the page follows it.
  one.resize(800, 600)
  expect(offEdge(one, page)).toBe(true)
  one.minimize()
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !one.children.some(isOverlay))
  expect(one.children).toEqual([])
  expect(one.children).not.toContain(page)
  expect(offEdge(two, page)).toBe(true)
  // The last visible window closes: the host window takes it, shown.
  two.destroy()
  expect(host.children).toContain(page)
  expect(host.visible).toBe(true)
  // A nested render keeps it where it is.
  await engine.pages.withRendering("ses_parked", async () => expect(host.children).toContain(page))
  expect(host.visible).toBe(true)
  release()
  await rendering
  expect(host.children).not.toContain(page)
  expect(host.visible).toBe(false)
  // The page outlived the window it was parked in.
  expect(engine.pages.contents("ses_parked")).toBeDefined()
})

test("with no visible workspace window the host window holds a parked page, shown only while it renders", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const host = windows[0]
  const window = workspaceWindow()
  engine.pages.ensure("ses_parked", os.tmpdir())
  engine.pages.ensure("ses_shown", os.tmpdir())
  engine.attach("ses_shown", window, RECT)
  host.visible = false

  // A page the person sees renders where it is; the host window stays hidden.
  await engine.pages.withRendering("ses_shown", async () => expect(host.visible).toBe(false))

  window.minimize()
  // Two parked renders at once: shown for both, hidden after the last.
  let release = () => {}
  const first = engine.pages.withRendering("ses_parked", () => new Promise<void>((resolve) => (release = resolve)))
  expect(host.visible).toBe(true)
  await engine.pages.withRendering("ses_parked", async () => expect(host.visible).toBe(true))
  expect(host.visible).toBe(true)
  release()
  await first
  expect(host.visible).toBe(false)

  // A render that fails still hides it.
  await expect(
    engine.pages.withRendering("ses_parked", async () => {
      throw new Error("boom")
    }),
  ).rejects.toThrow("boom")
  expect(host.visible).toBe(false)
})

test("closing a window destroys its page and forgets its conversation", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const other = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.pages.ensure("ses_b", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  engine.attach("ses_b", other, RECT)
  engine.control.setFile("ses_a", path.join(os.tmpdir(), "a.html"))
  engine.control.setFile("ses_b", path.join(os.tmpdir(), "b.html"))
  const overlay = window.children[1] as FakeView

  window.destroy()
  expect(engine.pages.contents("ses_a")).toBeUndefined()
  expect(page.webContents.closed).toBe(true)
  expect(overlay.webContents.closed).toBe(true)
  expect(engine.control.state("ses_a").file).toBeUndefined()
  // The other window's conversation is untouched.
  expect(engine.pages.contents("ses_b")).toBeDefined()
  expect(engine.control.state("ses_b").file).toBe(path.join(os.tmpdir(), "b.html"))
})

test("forget destroys the conversation's page and its control state", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  engine.control.setFile("ses_a", path.join(os.tmpdir(), "a.html"))
  const overlay = window.children[1] as FakeView

  engine.forget("ses_a")
  expect(engine.pages.contents("ses_a")).toBeUndefined()
  expect(engine.control.state("ses_a").file).toBeUndefined()
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !window.children.some(isOverlay))
  expect(window.children).not.toContain(overlay)
  await engine.cursor.show("gone", { x: 0, y: 0, width: 1, height: 1 }, "ses_a")
  expect(overlay.webContents.sent.some(([, value]) => (value as any)?.label === "gone")).toBe(false)
})

test("a project reached through a symlink shares the session of its real folder", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-engine-"))
  try {
    const real = path.join(dir, "project")
    const link = path.join(dir, "link")
    await fs.mkdir(real)
    await fs.symlink(real, link)
    const before = partitions.length
    engine.pages.ensure("ses_link", link)
    engine.pages.ensure("ses_real", real)
    const expected = `visual-${createHash("sha256")
      .update(await fs.realpath(real))
      .digest("hex")
      .slice(0, 32)}`
    expect(partitions.slice(before)).toEqual([expected])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const STATE = "openscience:visual-state"
const pushed = (window: FakeWindow) =>
  window.webContents.sent.filter(([channel]) => channel === STATE).map(([, value]) => value as any)

async function project() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-pane-")))
  const file = async (name: string) => {
    const target = path.join(dir, "visuals", name, "index.html")
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, `<!doctype html><title>${name}</title>`)
    return target
  }
  return { dir, a: await file("a"), b: await file("b"), cleanup: () => fs.rm(dir, { recursive: true, force: true }) }
}

async function command(started: any, body: unknown) {
  const response = await fetch(`${started.url}/command`, {
    method: "POST",
    headers: { Authorization: `Bearer ${started.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as any }
}

test("the first visible empty browser prepares its views without attaching or visiting a site", async () => {
  const engine = (await start()).engine
  const window = workspaceWindow()
  const shown = { sessionID: "ses_a", rect: RECT, visible: true, occluded: false }
  engine.report(window, { ...shown, visible: false })
  engine.report(window, { ...shown, occluded: true })
  expect(views).toHaveLength(0)
  engine.report(window, shown)
  engine.report(window, shown)
  expect(views).toHaveLength(2)
  const overlay = views.find(isOverlay)!
  const page = views.find((view) => view.webContents.web)!
  await Promise.resolve()
  expect(page.webContents.getURL()).toBe("about:blank")
  expect(overlay.webContents.files).toHaveLength(1)
  expect(window.children).toEqual([])
  expect(pushed(window).at(-1).web.tabs).toEqual([])

  await engine.browse("ses_a", "open_address", { url: "example.org" })
  expect(window.children[0]).toBe(page)
  expect(window.children[1]).toBe(overlay)
  expect(page.webContents.getURL()).toBe("https://example.org/")
  const rect = { ...RECT, y: RECT.y + 120, height: RECT.height - 120 }
  engine.report(window, { ...shown, rect })
  expect(page.bounds).toEqual(rect)
  expect(overlay.bounds).toEqual(rect)
  expect(page.webContents.throttling.some((step) => step.allowed)).toBe(false)
})

test("a pane report shows the page at its rect, and takes it out while occluded or hidden", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())

  engine.report(window, { sessionID: "ses_a", rect: { ...RECT, x: 400.4 }, visible: true, occluded: false })
  expect(window.children[0]).toBe(page)
  expect(page.bounds).toEqual(RECT)
  expect(pushed(window).at(-1)).toEqual({
    sessionID: "ses_a",
    tabs: [],
    control: "agent",
    shownElsewhere: false,
    view: "visual",
    web: {
      tabs: [],
      saved: [],
      savedLocked: false,
      savedPersistent: false,
      profile: "default",
      library: expect.objectContaining({ bookmarks: [], tabs: [] }),
    },
    persistent: expect.any(Boolean),
  })

  // A dialog over the pane: the native view would draw above it, so it leaves the window.
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: true })
  expect(window.children).not.toContain(page)
  engine.report(window, { sessionID: "ses_a", rect: { ...RECT, width: 700 }, visible: true, occluded: false })
  expect(window.children[0]).toBe(page)
  expect(page.bounds).toEqual({ ...RECT, width: 700 })
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  expect(window.children).not.toContain(page)

  // Malformed reports change nothing and throw nothing.
  engine.report(window, { sessionID: "ses_a", rect: { x: "1", y: 0, width: 10, height: 10 }, visible: true })
  engine.report(window, { sessionID: "ses_a", rect: { x: 0, y: 0, width: -10, height: 10 }, visible: true })
  engine.report(window, null)
  expect(window.children).not.toContain(page)

  // The window moving on to another conversation lets this one go.
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  engine.report(window, { sessionID: "ses_b", rect: RECT, visible: true, occluded: false })
  expect(window.children).not.toContain(page)
  expect(engine.pages.isAttached("ses_a")).toBe(false)
})

test("one page, one window: a later window is told it is shown elsewhere, and takes it when the first lets go", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const one = workspaceWindow()
  const two = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const shown = { sessionID: "ses_a", rect: RECT, visible: true, occluded: false }

  engine.report(one, shown)
  engine.report(two, shown)
  expect(one.children).toContain(page)
  expect(two.children).not.toContain(page)
  expect(pushed(two).at(-1).shownElsewhere).toBe(true)
  expect(pushed(one).at(-1).shownElsewhere).toBe(false)

  // The first window switches tab: the other one gets the page and is told so.
  engine.report(one, { sessionID: "ses_a", visible: false, occluded: false })
  expect(two.children).toContain(page)
  expect(one.children).not.toContain(page)
  expect(pushed(two).at(-1).shownElsewhere).toBe(false)
  expect(pushed(one).at(-1).shownElsewhere).toBe(true)
})

test("Take over from the pane is the overlay click's path, and Hand back tells the sidecar", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children[1] as FakeView

  await engine.act("ses_a", "take_over")
  expect(engine.control.state("ses_a").control).toBe("person")
  // The overlay leaves once it has drawn its last change (overlayIdle).
  await settle(() => !window.children.some(isOverlay))
  expect(window.children).not.toContain(overlay)
  await settle(() => overlay.webContents.sent.some(([, value]) => value === null))
  expect(overlay.webContents.sent).toContainEqual(["visual-overlay:cursor", null])
  expect(pushed(window).at(-1).control).toBe("person")
  await engine.act("ses_a", "take_over")

  await engine.act("ses_a", "hand_back")
  expect(engine.control.state("ses_a").control).toBe("agent")
  expect(window.children.at(-1)).toBe(overlay)
  expect(pushed(window).at(-1).control).toBe("agent")
  // Handing back what the agent already has tells nobody.
  await engine.act("ses_a", "hand_back")
  await settle(() => notes.length >= 2)
  await Bun.sleep(50)
  expect(notes.map((note: any) => note.body)).toEqual([
    { sessionID: "ses_a", note: "took_over" },
    { sessionID: "ses_a", note: "handed_back" },
  ])

  await expect(engine.act("ses_a", "explode")).rejects.toThrow("Unknown visual control action")
})

test("the agent's open reveals the pane, and an open queued during a take-over runs at hand-back", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const files = await project()
  try {
    // The conversation is on screen, its Visual tab not selected.
    engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
    const opened = await command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.a },
    })
    expect(opened.status).toBe(200)
    expect(pushed(window).some((state) => state.busy === "open")).toBe(true)
    expect(pushed(window).at(-1)).toEqual({
      sessionID: "ses_a",
      tabs: [files.a],
      active: files.a,
      control: "agent",
      shownElsewhere: false,
      reveal: true,
      view: "visual",
      web: {
        tabs: [],
        saved: [],
        savedLocked: false,
        savedPersistent: false,
        profile: "default",
        library: expect.objectContaining({ bookmarks: [], tabs: [] }),
      },
      persistent: expect.any(Boolean),
    })

    await engine.act("ses_a", "take_over")
    const queued = await command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.b },
    })
    expect(queued.status).toBe(202)
    expect(engine.control.state("ses_a").file).toBe(files.a)

    await engine.act("ses_a", "hand_back")
    await settle(() => engine.control.state("ses_a").file === files.b)
    expect(engine.control.state("ses_a").file).toBe(files.b)
    await settle(() => pushed(window).at(-1)?.reveal === true)
    expect(pushed(window).at(-1)).toMatchObject({ active: files.b, reveal: true, control: "agent" })
    expect(pushed(window).at(-1).busy).toBeUndefined()
  } finally {
    await files.cleanup()
  }
})

test("pane tabs switch and close the page's file, and Open in Visual opens a project file", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const files = await project()
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    await engine.open("ses_a", files.dir, files.a)
    await engine.open("ses_a", files.dir, files.b)
    expect(engine.control.state("ses_a")).toMatchObject({ tabs: [files.a, files.b], file: files.b })
    // Opened by the person: shown in the pane they are looking at.
    expect(window.children[0]).toBe(engine.pages.ensure("ses_a", files.dir))

    // The person's own switch runs while they have control; it is not queued for the agent.
    await engine.act("ses_a", "take_over")
    await engine.act("ses_a", "switch_tab", files.a)
    expect(engine.control.state("ses_a").file).toBe(files.a)
    await expect(engine.act("ses_a", "switch_tab", path.join(files.dir, "other.html"))).rejects.toThrow(
      "is not open in this conversation",
    )
    await expect(engine.open("ses_a", files.dir, path.join(os.tmpdir(), "outside.html"))).rejects.toThrow()

    await engine.act("ses_a", "close_tab", files.a)
    expect(engine.control.state("ses_a")).toMatchObject({ tabs: [files.b], file: files.b })
    await engine.act("ses_a", "close_tab", files.b)
    expect(engine.control.state("ses_a").tabs).toEqual([])
    expect(engine.pages.contents("ses_a")).toBeUndefined()
    expect(pushed(window).at(-1)).toMatchObject({ tabs: [], control: "person" })
  } finally {
    await files.cleanup()
  }
})

test("forget from the workspace destroys a deleted conversation's page and control state", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  engine.control.setFile("ses_a", path.join(os.tmpdir(), "a.html"))
  await engine.act("ses_a", "take_over")

  await engine.act("ses_a", "forget")
  expect(engine.pages.contents("ses_a")).toBeUndefined()
  expect(page.webContents.closed).toBe(true)
  expect(engine.control.state("ses_a")).toEqual({ control: "agent", tabs: [] })
  expect(window.children).not.toContain(page)
})

test("the person's shortcuts reach the workspace only while they have control", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const press = (key: string, flags: Record<string, boolean>) => {
    let prevented = false
    const input = {
      type: "keyDown",
      key,
      code: `Key${key.toUpperCase()}`,
      shift: false,
      alt: false,
      meta: false,
      control: false,
      isAutoRepeat: false,
      ...flags,
    }
    page.webContents.emit("before-input-event", { preventDefault: () => (prevented = true) }, input)
    return prevented
  }

  // The agent drives: whatever reaches the page (its own dispatched keys too) stays there.
  expect(press("k", { control: true })).toBe(false)
  expect(window.webContents.inputs).toEqual([])

  await engine.act("ses_a", "take_over")
  expect(press("k", { control: true })).toBe(true)
  expect(window.webContents.inputs).toEqual([{ type: "keyDown", keyCode: "k", modifiers: ["control"] }])
  // Copy stays in the page.
  expect(press("c", { control: true })).toBe(false)
  expect(window.webContents.inputs).toHaveLength(1)
})

test("window one closes, window two gets the page", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const one = workspaceWindow()
  const two = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const file = path.join(os.tmpdir(), "a.html")
  engine.control.setFile("ses_a", file)
  const shown = { sessionID: "ses_a", rect: RECT, visible: true, occluded: false }
  engine.report(one, shown)
  engine.report(two, shown)
  expect(one.children).toContain(page)

  one.destroy()
  expect(page.webContents.closed).toBe(false)
  expect(engine.pages.contents("ses_a")).toBe(page.webContents)
  expect(two.children[0]).toBe(page)
  expect(engine.pages.isAttached("ses_a")).toBe(true)
  expect(engine.control.state("ses_a").file).toBe(file)
  expect(pushed(two).at(-1)).toMatchObject({ sessionID: "ses_a", active: file, shownElsewhere: false })
  // Its overlay is in the new window, above the page.
  expect((two.children[1] as FakeView).options.webPreferences.sandbox).toBe(true)

  // The last window that shows the conversation closes: the page and its state go.
  two.destroy()
  expect(page.webContents.closed).toBe(true)
  expect(engine.pages.contents("ses_a")).toBeUndefined()
  expect(engine.control.state("ses_a")).toEqual({ control: "agent", tabs: [] })
})

test("a window closing keeps the page for another window that has the conversation's Visual tab hidden", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const one = workspaceWindow()
  const two = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const file = path.join(os.tmpdir(), "a.html")
  engine.control.setFile("ses_a", file)
  engine.report(one, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  engine.report(two, { sessionID: "ses_a", visible: false, occluded: false })

  one.destroy()
  expect(page.webContents.closed).toBe(false)
  expect(two.children).not.toContain(page)
  expect(engine.control.state("ses_a").file).toBe(file)
  engine.report(two, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  expect(two.children[0]).toBe(page)
})

test("a person's open names the agent's project folder and nothing hidden; it never changes the agent's folder", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const files = await project()
  const other = await project()
  try {
    const write = async (relative: string) => {
      const target = path.join(files.dir, relative)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, "<!doctype html><title>hidden</title>")
      return target
    }
    const dotFolder = await write(".private/page.html")
    const dotInVisuals = await write("visuals/.cache/index.html")
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })

    // Before the agent named a folder: not a filesystem root, and nothing hidden.
    await expect(engine.open("ses_a", "/", files.a)).rejects.toThrow("filesystem root")
    await expect(engine.open("ses_a", files.dir, dotFolder)).rejects.toThrow("hidden (dot) folder")
    await expect(engine.open("ses_a", files.dir, dotInVisuals)).rejects.toThrow("hidden (dot) folder")
    // The agent's opens are held to the same rule.
    for (const file of [dotFolder, dotInVisuals]) {
      const refused = await command(started, {
        sessionID: "ses_a",
        directory: files.dir,
        action: "open",
        args: { file },
      })
      expect(refused.status).not.toBe(200)
      expect(JSON.stringify(refused.body)).toContain("hidden (dot) folder")
    }
    expect(engine.pages.contents("ses_a")).toBeUndefined()

    const opened = await command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.a },
    })
    expect(opened.status).toBe(200)
    // Another folder than the agent's is refused, even for a file inside it.
    await expect(engine.open("ses_a", other.dir, other.a)).rejects.toThrow("the conversation's project folder")
    expect(engine.control.state("ses_a").file).toBe(files.a)
    await engine.open("ses_a", files.dir, files.b)
    expect(engine.control.state("ses_a").file).toBe(files.b)

    // The agent's folder is still its own: an open it queued runs from there at hand-back.
    await engine.act("ses_a", "take_over")
    const queued = await command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.a },
    })
    expect(queued.status).toBe(202)
    await engine.act("ses_a", "hand_back")
    await settle(() => engine.control.state("ses_a").file === files.a)
    expect(engine.control.state("ses_a").file).toBe(files.a)

    // Its window closing forgets the conversation, folder included: a new start may name another.
    window.destroy()
    await engine.open("ses_a", other.dir, other.a)
    expect(engine.control.state("ses_a").file).toBe(other.a)
  } finally {
    await files.cleanup()
    await other.cleanup()
  }
})

test("an evicted page comes back each time the pane shows its conversation again", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const files = await project()
  try {
    const shown = { sessionID: "ses_a", rect: RECT, visible: true, occluded: false }
    engine.report(window, shown)
    const opened = await command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.a },
    })
    expect(opened.status).toBe(200)
    expect(engine.pages.isAttached("ses_a")).toBe(true)

    for (const round of [1, 2, 3]) {
      engine.pages.destroy("ses_a")
      expect(engine.pages.contents("ses_a")).toBeUndefined()
      engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
      engine.report(window, shown)
      await settle(() => engine.pages.isAttached("ses_a"))
      expect({ round, attached: engine.pages.isAttached("ses_a") }).toEqual({ round, attached: true })
      expect(engine.control.state("ses_a").file).toBe(files.a)
    }
  } finally {
    await files.cleanup()
  }
})

test("the pane's tab switch and close wait while the agent's command runs", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const files = await project()
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    for (const file of [files.a, files.b]) {
      const opened = await command(started, {
        sessionID: "ses_a",
        directory: files.dir,
        action: "open",
        args: { file },
      })
      expect(opened.status).toBe(200)
    }
    const contents = engine.pages.contents("ses_a")
    let finish: (() => void) | undefined
    contents.loadURL = () => new Promise<void>((resolve) => (finish = resolve))
    const running = command(started, {
      sessionID: "ses_a",
      directory: files.dir,
      action: "open",
      args: { file: files.a },
    })
    await settle(() => pushed(window).at(-1)?.busy === "open")
    expect(pushed(window).at(-1).busy).toBe("open")

    await expect(engine.act("ses_a", "switch_tab", files.a)).rejects.toThrow("The agent is using the visual")
    await expect(engine.act("ses_a", "close_tab", files.b)).rejects.toThrow("The agent is using the visual")
    expect(engine.control.state("ses_a").tabs).toEqual([files.a, files.b])

    await settle(() => finish !== undefined)
    finish!()
    delete contents.loadURL
    expect((await running).status).toBe(200)
    await engine.act("ses_a", "switch_tab", files.b)
    expect(engine.control.state("ses_a").file).toBe(files.b)
  } finally {
    await files.cleanup()
  }
})

test("forget is harmless when repeated or for a conversation the engine never saw", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await engine.act("ses_a", "forget")
  await engine.act("ses_a", "forget")
  await engine.act("ses_never", "forget")
  expect(page.webContents.closed).toBe(true)
  expect(engine.control.state("ses_a")).toEqual({ control: "agent", tabs: [] })
})

linux("visual exports serialize under either owner and never overwrite", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const files = await project()
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    await expect(engine.exportAs("ses_a", "offline")).rejects.toThrow("No visual is open")
    await engine.open("ses_a", files.dir, files.a)
    await expect(engine.exportAs("ses_a", "tiff")).rejects.toThrow("Unknown visual export")
    const exports = path.join(files.dir, "visuals", "a", "exports")

    // An agent command in flight: the export waits for it.
    const order: string[] = []
    let finish!: () => void
    const agent = engine.control.run("ses_a", "inspect", {}, async () => {
      order.push("agent start")
      await new Promise<void>((resolve) => (finish = resolve))
      order.push("agent end")
      return { result: {} }
    })
    const first = engine.exportAs("ses_a", "offline").then((file: string) => {
      order.push("export")
      return file
    })
    await Bun.sleep(30)
    finish()
    await agent
    expect(await first).toBe(path.join(exports, "a.html"))
    expect(order).toEqual(["agent start", "agent end", "export"])

    // Under the person's control too, as a new file each time.
    await engine.act("ses_a", "take_over")
    expect(await engine.exportAs("ses_a", "offline")).toBe(path.join(exports, "a-2.html"))
    expect(await fs.readFile(path.join(exports, "a.html"), "utf8")).toContain("<title>a</title>")
  } finally {
    await files.cleanup()
  }
})

// --- Website tabs (phase 2) ---------------------------------------------------

const SITES = { origins: ["https://journal.example"], domains: [], blocked: [] }

function browser(started: any, sessionID: string, action: string, args: Record<string, unknown> = {}) {
  return command(started, { sessionID, directory: os.tmpdir(), action, args: { sites: SITES, ...args } })
}

test("handover sets person control and returns at once", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const reply = await browser(started, "ses_a", "browser_handover", { note: "Please sign in to journal.example" })
  expect(reply).toEqual({ status: 200, body: { ok: true, result: { handover: true } } })
  expect(engine.control.state("ses_a").control).toBe("person")
  // The person has the browser: the agent's website commands are refused.
  expect((await browser(started, "ses_a", "browser_read")).status).toBe(409)
  // A hover too: read-like for the site checks, but still the agent's input.
  const hover = { selector: "#search", act: { kind: "hover", label: "Point at search" } }
  expect((await browser(started, "ses_a", "browser_act", hover)).status).toBe(409)
  // Another conversation is untouched.
  expect(engine.control.state("ses_b").control).toBe("agent")
})

test("the handover pushes no took_over note", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  await browser(started, "ses_a", "browser_handover", { note: "Please sign in" })
  await Bun.sleep(100)
  expect(notes).toEqual([])
  // The hand-back is told, as always: the handover's wait ends on it.
  await started.engine.act("ses_a", "hand_back")
  await settle(() => notes.length > 0)
  expect(notes.map((note: any) => note.body)).toEqual([{ sessionID: "ses_a", note: "handed_back" }])
})

test("take-over cancels the conversation's holds, detaches the debugger, and hand-back re-attaches it", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const opened = await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  expect(opened.status).toBe(200)
  expect(opened.body.result).toMatchObject({ tab: "w1", url: "https://journal.example/paper", signedIn: false })
  const other = await browser(started, "ses_b", "browser_open", { url: "https://journal.example/other" })
  expect(other.status).toBe(200)
  const contents = engine.web.pages.contents("ses_a", "w1")
  const otherContents = engine.web.pages.contents("ses_b", "w1")
  expect(contents.debugger.isAttached()).toBe(true)
  expect(contents.commands).toContain("Target.setAutoAttach")

  // An upload waiting for the person's answer in each conversation.
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "os-engine-upload-"))
  try {
    await fs.writeFile(path.join(folder, "paper.pdf"), "%PDF")
    // Inside the agent window its browser_upload command opens.
    const closeA = engine.web.gate.agentWindow("ses_a", contents, SITES, [], folder)
    const closeB = engine.web.gate.agentWindow("ses_b", otherContents, SITES, [], folder)
    await engine.web.gate.upload("ses_a", contents, "#file", path.join(folder, "paper.pdf"), SITES, folder)
    await engine.web.gate.upload("ses_b", otherContents, "#file", path.join(folder, "paper.pdf"), SITES, folder)
    closeA()
    closeB()
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }

  await engine.act("ses_a", "take_over")
  expect(contents.debugger.isAttached()).toBe(false)
  expect(engine.web.gate.take("ses_a")).toEqual([])
  // The other conversation keeps its hold and its debugger.
  expect(engine.web.gate.take("ses_b")).toHaveLength(1)
  expect(otherContents.debugger.isAttached()).toBe(true)

  const before = contents.commands.length
  await engine.act("ses_a", "hand_back")
  expect(contents.debugger.isAttached()).toBe(true)
  await settle(() => contents.commands.slice(before).includes("Target.setAutoAttach"))
  expect(contents.commands.slice(before)).toContain("Target.setAutoAttach")
})

test("an agent-caused outside link waits for visual_link; allow pushes it with agent: true, deny drops it", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const contents: FakeContents = page.webContents
  const link = "https://example.org/paper?id=42"
  let clicks = 0
  // The page answers the executor; a click on it follows an outside link.
  contents.debugger.sendCommand = async (method: string, params: any = {}) => {
    contents.commands.push(method)
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } }
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 }
    if (method === "Runtime.evaluate") return { result: { type: "boolean", value: true } }
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      clicks++
      let prevented = false
      contents.emit("will-navigate", { url: link, isMainFrame: true, preventDefault: () => (prevented = true) })
      expect(prevented).toBe(true)
    }
    return {}
  }
  // The click gave the page transient user activation.
  contents.isolated = (code) => (code.includes("userActivation") ? true : undefined)
  const linkPushes = () => pushed(window).filter((state) => state.link)
  const act = () =>
    command(started, {
      sessionID: "ses_a",
      directory: os.tmpdir(),
      action: "act",
      args: { point: { x: 5, y: 5 }, act: { kind: "click" } },
    })

  const first = await act()
  expect(clicks).toBe(1)
  expect(first.status).toBe(200)
  expect(first.body.result).toMatchObject({ done: "click", outsideLink: link })
  await Bun.sleep(30)
  expect(linkPushes()).toEqual([])

  const denied = await command(started, {
    sessionID: "ses_a",
    directory: os.tmpdir(),
    action: "visual_link",
    args: { allow: false },
  })
  expect(denied.status).toBe(200)
  await Bun.sleep(30)
  expect(linkPushes()).toEqual([])

  await act()
  await command(started, { sessionID: "ses_a", directory: os.tmpdir(), action: "visual_link", args: { allow: true } })
  await settle(() => linkPushes().length > 0)
  expect(linkPushes().at(-1).link).toEqual({ url: link, agent: true })

  // Right after an act, a link is the agent's (the gate's grace window): it is not offered as the person's.
  const count0 = linkPushes().length
  contents.emit("will-navigate", { url: "https://late.example/", isMainFrame: true, preventDefault() {} })
  await Bun.sleep(50)
  expect(linkPushes()).toHaveLength(count0)

  // The person's own click on a link, once the grace window passed: shown at once, as theirs.
  await Bun.sleep(AGENT_GRACE_MS)
  const own = "https://example.net/data"
  contents.emit("will-navigate", { url: own, isMainFrame: true, preventDefault() {} })
  await settle(() => linkPushes().at(-1)?.link.url === own)
  expect(linkPushes().at(-1).link).toEqual({ url: own, agent: false })

  // A script's navigation without a click: nothing shows.
  contents.isolated = () => false
  const count = linkPushes().length
  contents.emit("will-navigate", { url: "https://tracker.example/", isMainFrame: true, preventDefault() {} })
  await Bun.sleep(50)
  expect(linkPushes()).toHaveLength(count)
})

test("a target=_blank link the person clicks in a visual is offered, though opening the window used the activation", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const contents: FakeContents = page.webContents
  // The page's isolated world: a DOM whose transient activation Blink already consumed.
  const dom = new GlobalWindow({ url: "http://127.0.0.1/visuals/a/index.html" })
  dom.document.body.innerHTML = `<a id="out" target="_blank" href="https://example.org/paper">paper</a>`
  Object.defineProperty(dom.navigator, "userActivation", { value: { isActive: false, hasBeenActive: true } })
  contents.isolated = (code) =>
    new Function("window", "document", "navigator", "performance", `return (${code})`)(
      dom,
      dom.document,
      dom.navigator,
      dom.performance,
    )
  try {
    contents.emit("dom-ready")
    await Bun.sleep(10)
    const click = new dom.MouseEvent("click", { bubbles: true })
    Object.defineProperty(click, "isTrusted", { value: true })
    dom.document.getElementById("out")!.dispatchEvent(click)
    expect(contents.openHandler!({ url: "https://example.org/paper" })).toEqual({ action: "deny" })
    await settle(() => pushed(window).some((state) => state.link))
    expect(
      pushed(window)
        .filter((state) => state.link)
        .at(-1).link,
    ).toEqual({
      url: "https://example.org/paper",
      agent: false,
    })

    // Long after any click, a script's window.open is not offered.
    contents.isolated = (code) =>
      new Function("window", "document", "navigator", "performance", `return (${code})`)(
        dom,
        dom.document,
        dom.navigator,
        { now: () => dom.performance.now() + 5_000 },
      )
    const count = pushed(window).filter((state) => state.link).length
    contents.openHandler!({ url: "https://popup.example/" })
    await Bun.sleep(50)
    expect(pushed(window).filter((state) => state.link)).toHaveLength(count)
  } finally {
    await dom.happyDOM.close()
  }
})

test("a visual's own navigation out of its root is stopped in the page; a clicked link is offered, a script's is not", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  const page = engine.pages.ensure("ses_a", os.tmpdir())
  const contents: FakeContents = page.webContents
  // The page's isolated world. Chromium fails a navigation out of the page's
  // Connection-Allowlist before Electron hears of it (no will-navigate), so the
  // shell's world stops it at the Navigation API and asks through window.open.
  const dom = new GlobalWindow({ url: "https://visual.example/visuals/a/index.html" })
  // A button, not a link: happy-dom would follow a link itself; the navigation is dispatched below.
  dom.document.body.innerHTML = `<button id="out">paper</button>`
  Object.defineProperty(dom.navigator, "userActivation", { value: { isActive: false, hasBeenActive: true } })
  const navigation = new dom.EventTarget()
  Object.defineProperty(dom, "navigation", { value: navigation })
  const opened: string[] = []
  Object.defineProperty(dom, "open", {
    value: (url: string) => {
      opened.push(url)
      // As Electron does: the window-open handler hears of it.
      contents.openHandler!({ url })
      return null
    },
  })
  let now = () => dom.performance.now()
  contents.isolated = (code) =>
    new Function("window", "document", "navigator", "performance", `return (${code})`)(
      dom,
      dom.document,
      dom.navigator,
      { now: () => now() },
    )
  const navigate = (url: string) => {
    const event = new dom.Event("navigate", { cancelable: true })
    Object.defineProperty(event, "destination", { value: { url } })
    navigation.dispatchEvent(event)
    return event.defaultPrevented
  }
  const links = () => pushed(window).filter((state) => state.link)
  try {
    contents.emit("dom-ready")
    await Bun.sleep(10)
    // Within the root: left alone.
    expect(navigate("https://visual.example/visuals/a/other.html")).toBe(false)
    // A link the person clicks: stopped in the page, offered with its full address.
    const click = new dom.MouseEvent("click", { bubbles: true })
    Object.defineProperty(click, "isTrusted", { value: true })
    dom.document.getElementById("out")!.dispatchEvent(click)
    expect(navigate("https://example.org/paper?q=a%20b")).toBe(true)
    expect(opened).toEqual(["https://example.org/paper?q=a%20b"])
    await settle(() => links().length > 0)
    expect(links().at(-1).link).toEqual({ url: "https://example.org/paper?q=a%20b", agent: false })
    // Not a web address: stopped, nothing asked.
    expect(navigate("file:///etc/passwd")).toBe(true)
    expect(opened).toHaveLength(1)
    // A script's navigation long after any click: stopped, and not offered.
    now = () => dom.performance.now() + 5_000
    const count = links().length
    expect(navigate("https://tracker.example/")).toBe(true)
    await Bun.sleep(50)
    expect(links()).toHaveLength(count)
  } finally {
    await dom.happyDOM.close()
  }
})

/** A finished download Chromium would hand the gate for `url`. */
function fakeDownload(url: string, filename: string, data: string) {
  const item = Object.assign(new EventEmitter(), {
    savePath: "",
    cancelled: false,
    setSavePath(p: string) {
      item.savePath = p
    },
    getSavePath: () => item.savePath,
    getFilename: () => filename,
    getMimeType: () => "application/pdf",
    getURL: () => url,
    getURLChain: () => [url],
    getTotalBytes: () => data.length,
    getReceivedBytes: () => data.length,
    pause() {},
    resume() {},
    isPaused: () => false,
    cancel() {
      item.cancelled = true
      item.emit("done", {}, "cancelled")
    },
  })
  return {
    item,
    finish: async () => {
      await fs.writeFile(item.savePath, data)
      item.emit("done", {}, "completed")
    },
  }
}

linux("website captures stay in Downloads and require an idle website", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const files = await project()
  const downloads = path.join(userData, "downloads")
  await fs.mkdir(downloads, { recursive: true })
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    const opened = await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
    expect(opened.status).toBe(200)
    const contents = engine.web.pages.contents("ses_a", "w1")
    contents.capturePage = async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("PNG!") })
    expect(pushed(window).at(-1).view).toBe("web")
    const real = await fs.realpath(downloads)

    const first = await engine.exportAs("ses_a", "capture")
    expect(first).toBe(path.join(real, "capture-journal-example.png"))
    expect(await fs.readFile(first, "utf8")).toBe("PNG!")

    // Even once a visual named the project: the person's capture may show a
    // secret, so it never lands where the agent's file tools read. A new file each time.
    await engine.open("ses_a", files.dir, files.a)
    await expect(engine.exportAs("ses_a", "capture")).rejects.toThrow("No website tab is shown")
    await engine.browse("ses_a", "switch_tab", { tab: "w1" })
    expect(await engine.exportAs("ses_a", "capture")).toBe(path.join(real, "capture-journal-example-2.png"))
    await expect(fs.stat(path.join(files.dir, "exports"))).rejects.toThrow()

    // A capture that fails while being written leaves no empty file behind.
    contents.capturePage = async () => ({
      isEmpty: () => false,
      toPNG: () => {
        throw new Error("no pixels")
      },
    })
    await expect(engine.exportAs("ses_a", "capture")).rejects.toThrow("no pixels")
    expect((await fs.readdir(real)).sort()).toEqual(["capture-journal-example-2.png", "capture-journal-example.png"])
    contents.capturePage = async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("PNG!") })

    // A blank new tab has nothing to capture or download.
    await engine.browse("ses_a", "new_tab")
    await expect(engine.exportAs("ses_a", "capture")).rejects.toThrow("This tab shows no website yet")
    await expect(engine.exportAs("ses_a", "download")).rejects.toThrow("This tab shows no website yet")
    await engine.browse("ses_a", "switch_tab", { tab: "w1" })

    // While the agent's command runs on the browser, the pane waits.
    let finish: (() => void) | undefined
    contents.loadURL = () => new Promise<void>((resolve) => (finish = resolve))
    const running = browser(started, "ses_a", "browser_open", { url: "https://journal.example/next" })
    await settle(() => pushed(window).at(-1)?.busy === "browser_open")
    await expect(engine.exportAs("ses_a", "capture")).rejects.toThrow("The agent is using the browser")
    await settle(() => finish !== undefined)
    finish!()
    delete contents.loadURL
    await running
  } finally {
    await files.cleanup()
    await fs.rm(downloads, { recursive: true, force: true })
  }
})

linux("manual downloads save the current allowed address once", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const downloads = path.join(userData, "downloads")
  await fs.mkdir(downloads, { recursive: true })
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    expect((await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper.pdf" })).status).toBe(
      200,
    )
    const contents = engine.web.pages.contents("ses_a", "w1")
    const asked: string[] = []
    contents.downloadURL = (url: string) => {
      asked.push(url)
      const download = fakeDownload(url, "paper.pdf", "%PDF")
      engine.web.gate.download(download.item, contents)
      void download.finish()
    }
    // Once the agent's window on the tab has closed (its grace after the command).
    await Bun.sleep(AGENT_GRACE_MS + 50)
    const before = pushed(window).length
    const saved = await engine.exportAs("ses_a", "download")
    expect(asked).toEqual(["https://journal.example/paper.pdf"])
    expect(saved).toBe(path.join(await fs.realpath(downloads), "paper.pdf"))
    expect(await fs.readFile(saved, "utf8")).toBe("%PDF")
    // The export answers for it: no second "Downloaded" line is pushed.
    await Bun.sleep(30)
    expect(
      pushed(window)
        .slice(before)
        .some((state) => state.download),
    ).toBe(false)

    // The page moved to a local address since: refused before any download.
    contents.url = "http://127.0.0.1:8080/secret"
    await expect(engine.exportAs("ses_a", "download")).rejects.toThrow("a local or private address")
    expect(asked).toHaveLength(1)
  } finally {
    await fs.rm(downloads, { recursive: true, force: true })
  }
})

linux("pushed website tabs carry their history, and the person's download names its tab", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const downloads = path.join(userData, "downloads")
  await fs.mkdir(downloads, { recursive: true })
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    expect((await browser(started, "ses_a", "browser_open", { url: "https://journal.example/a" })).status).toBe(200)
    const contents = engine.web.pages.contents("ses_a", "w1")
    contents.navigationHistory = { canGoBack: () => true, canGoForward: () => false }
    contents.emit("did-navigate")
    await settle(() => pushed(window).at(-1)?.web.tabs[0]?.canGoBack === true)
    expect(pushed(window).at(-1).web.tabs[0]).toMatchObject({ id: "w1", canGoBack: true, canGoForward: false })

    // The agent opened the page; once it is idle, a download the page starts on its own is not saved.
    await Bun.sleep(AGENT_GRACE_MS + 50)
    const timed = fakeDownload("https://journal.example/setup.exe", "setup.exe", "MZ")
    engine.web.gate.download(timed.item, contents)
    expect(timed.item.cancelled).toBe(true)
    await settle(() => pushed(window).some((state) => state.download))
    expect(pushed(window).find((state) => state.download).download).toEqual({
      ok: false,
      error: "unconfirmed",
      tab: "w1",
    })

    // The person's own browsing in the tab (here Reload in the address bar): their download is theirs.
    contents.reload = () => {}
    await engine.browse("ses_a", "reload", { tab: "w1" })
    const before = pushed(window).length
    const download = fakeDownload("https://journal.example/data.pdf", "data.pdf", "%PDF")
    engine.web.gate.download(download.item, contents)
    await download.finish()
    await settle(() =>
      pushed(window)
        .slice(before)
        .some((state) => state.download),
    )
    expect(
      pushed(window)
        .slice(before)
        .find((state) => state.download).download,
    ).toEqual({
      ok: true,
      path: path.join(await fs.realpath(downloads), "data.pdf"),
      tab: "w1",
    })
  } finally {
    await fs.rm(downloads, { recursive: true, force: true })
  }
})

linux("a capture reaches a Downloads folder under a hidden folder, as the person's downloads do", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  const downloads = path.join(userData, ".config-home", ".Downloads")
  await fs.mkdir(downloads, { recursive: true })
  appPaths.downloads = downloads
  try {
    engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
    expect((await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })).status).toBe(200)
    const contents = engine.web.pages.contents("ses_a", "w1")
    contents.capturePage = async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("PNG!") })
    const saved = await engine.exportAs("ses_a", "capture")
    expect(saved).toBe(path.join(await fs.realpath(downloads), "capture-journal-example.png"))
    expect(await fs.readFile(saved, "utf8")).toBe("PNG!")
    // No hidden part file stays beside it.
    expect(await fs.readdir(downloads)).toEqual(["capture-journal-example.png"])
  } finally {
    await fs.rm(path.join(userData, ".config-home"), { recursive: true, force: true })
  }
})

test("a handover brings the Browser pane forward", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const window = workspaceWindow()
  started.engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  await browser(started, "ses_a", "browser_handover", { note: "Please sign in" })
  await settle(() => pushed(window).at(-1)?.reveal === true)
  expect(pushed(window).at(-1)).toMatchObject({ control: "person", reveal: true })
})

test("closing the only window of a conversation the person controls keeps them in control until a hand-back", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const opened = await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  expect(opened.status).toBe(200)
  const contents = engine.web.pages.contents("ses_a", "w1")
  const window = workspaceWindow()
  engine.attach("ses_a", window, RECT)
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await browser(started, "ses_a", "browser_handover", { note: "Please sign in" })
  expect(contents.debugger.isAttached()).toBe(false)

  window.destroy()
  await Bun.sleep(20)
  // Still the person's: no silent hand-back, the debugger stays off, the agent is refused.
  expect(engine.control.state("ses_a").control).toBe("person")
  expect(contents.debugger.isAttached()).toBe(false)
  expect((await browser(started, "ses_a", "browser_read")).status).toBe(409)
  expect(notes).toEqual([])

  // The hand-back, from a window showing the conversation again, ends it as always.
  await engine.act("ses_a", "hand_back")
  await settle(() => notes.length > 0)
  expect(notes.map((note: any) => note.body)).toEqual([{ sessionID: "ses_a", note: "handed_back" }])
  expect(contents.debugger.isAttached()).toBe(true)
})

test("signing out of all sites loads every live website tab again", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  const contents = engine.web.pages.contents("ses_a", "w1")
  const before = contents.reloads
  await engine.signOut()
  expect(contents.reloads).toBe(before + 1)
})

test("a sign-in on one host of a site counts the whole registrable site as signed in for the agent; the badge stays on the host", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  const contents = engine.web.pages.contents("ses_a", "w1")
  await browser(started, "ses_a", "browser_handover", { note: "Please sign in" })
  // The person signs in on the site's login host and hands back there.
  contents.url = "https://login.journal.example/done"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual(["login.journal.example"])
  // The tab lands on the content host.
  contents.url = "https://journal.example/paper"
  const listed = await browser(started, "ses_a", "browser_tabs", { op: "list" })
  expect(listed.body.result.signedIn).toBe(true)
  expect(engine.web.pages.list("ses_a")[0].signedIn).toBe(false)
  // Another site is not signed in.
  contents.url = "https://other.example/"
  expect((await browser(started, "ses_a", "browser_tabs", { op: "list" })).body.result.signedIn).toBe(false)
  await engine.signOut()
})

test("D1: a hand-back after a handover marks the site signed in only when the person signed in or the tab moved", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  await browser(started, "ses_a", "browser_open", { url: "https://github.com/login" })
  const contents = engine.web.pages.contents("ses_a", "w1")
  const listed = async () => (await browser(started, "ses_a", "browser_tabs", { op: "list" })).body.result
  const handOver = () => browser(started, "ses_a", "browser_handover", { note: "Please sign in to GitHub" })

  // Handed back without signing in, the tab still on the login page: nothing is marked.
  await handOver()
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual([])
  expect(await listed()).toMatchObject({ url: "https://github.com/login", signedIn: false })

  // A plain take-over and hand-back (no handover) never marks a site either.
  await engine.act("ses_a", "take_over")
  contents.url = "https://github.com/settings"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual([])

  // The person submitted a password there while they had control: marked.
  contents.url = "https://github.com/login"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await handOver()
  // The page's sign-in watch answers that a password was submitted; its other watches wait, as on a page.
  contents.isolated = (code: string) => (code === SIGNIN_WATCH ? true : new Promise(() => {}))
  contents.emit("dom-ready")
  await settle(() => engine.web.signedIn.size > 0)
  contents.isolated = () => undefined
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual(["github.com"])
  expect((await listed()).signedIn).toBe(true)
  await engine.signOut()

  // A redirect sign-in (another origin, back to the site): the tab committed another address while they had control.
  await handOver()
  contents.url = "https://accounts.google.com/signin"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  contents.url = "https://github.com/dashboard"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual(["github.com"])
  await engine.signOut()

  // A reload of the same address is not a move: not marked.
  contents.url = "https://github.com/login"
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await handOver()
  contents.emit("did-navigate", {}, contents.url, 200, "OK")
  await engine.act("ses_a", "hand_back")
  expect([...engine.web.signedIn]).toEqual([])
})

test("Download this file during the agent's grace on the tab is refused at once, not taken for the agent's", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper.pdf" })
  const contents = engine.web.pages.contents("ses_a", "w1")
  const asked: string[] = []
  contents.downloadURL = (url: string) => asked.push(url)
  // Right after the agent's command: its window on the tab is still in its grace.
  await expect(engine.exportAs("ses_a", "download")).rejects.toThrow("still settling")
  expect(asked).toEqual([])
})

const cursorSent = (view: FakeView) =>
  view.webContents.sent.filter(([channel]) => channel === "visual-overlay:cursor").map(([, value]) => value as any)

test("the agent cursor stays at its last target and glides to the next: show answers how long the glide takes", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.attach("ses_a", window, RECT)
  const overlay = window.children[1] as FakeView
  const one = { x: 10, y: 20, width: 30, height: 40 }
  const two = { x: 200, y: 220, width: 30, height: 40 }
  // Appearing: drawn at its target, no glide.
  expect(await engine.cursor.show("Click one", one, "ses_a")).toBe(0)
  // Still shown at the same spot: nothing to glide.
  expect(await engine.cursor.show("Click one again", one, "ses_a")).toBe(0)
  // Moving on from where it is: it glides there, slowly enough to follow.
  const glide = await engine.cursor.show("Click two", two, "ses_a")
  expect(glide).toBe(glideMs({ x: 25, y: 40 }, { x: 215, y: 240 }))
  expect(glide).toBeGreaterThanOrEqual(450)
  expect(cursorSent(overlay).at(-1)).toMatchObject({ label: "Click two", glide })
  // Far: longer, up to the cap.
  expect(await engine.cursor.show("Far", { x: 3000, y: 2000, width: 10, height: 10 }, "ses_a")).toBe(
    CURSOR_GLIDE_MAX_MS,
  )
  // Never hidden between acts.
  expect(cursorSent(overlay)).not.toContain(null)
  // Hidden, it appears again where it is drawn next.
  engine.cursor.hide("ses_a")
  expect(await engine.cursor.show("Click one", one, "ses_a")).toBe(0)
})

test("the agent cursor goes when the turn ends and when the pane shows another page of the conversation", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children[1] as FakeView
  const box = { x: 10, y: 20, width: 30, height: 40 }

  await engine.cursor.show("Click", box, "ses_a")
  await engine.act("ses_a", "turn_end")
  await settle(() => cursorSent(overlay).at(-1) === null)
  expect(cursorSent(overlay).at(-1)).toBeNull()

  // A website tab replaces the visual in the pane: the cursor marked a spot on the visual.
  await engine.cursor.show("Click", box, "ses_a")
  const { tab } = await engine.browse("ses_a", "new_tab")
  await settle(() => cursorSent(overlay).at(-1) === null)
  expect(cursorSent(overlay).at(-1)).toBeNull()
  // Another website tab of the conversation: the same.
  await engine.cursor.show("Click", box, "ses_a")
  await engine.browse("ses_a", "new_tab")
  await settle(() => cursorSent(overlay).at(-1) === null)
  expect(cursorSent(overlay).at(-1)).toBeNull()
  // The pane resizing shows the same tab again: the cursor stays.
  await engine.cursor.show("Click", box, "ses_a")
  engine.report(window, {
    sessionID: "ses_a",
    rect: { ...RECT, width: RECT.width - 40 },
    visible: true,
    occluded: false,
  })
  await Bun.sleep(30)
  expect(cursorSent(overlay).at(-1)).toMatchObject({ label: "Click" })
  expect(tab).toBe("w1")
})

test("after the pane is asked to reveal a page, the agent's cursor waits for it to come on screen, briefly", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  // The conversation is on screen, its Browser tab not selected.
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  const opened = await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  expect(opened.status).toBe(200)
  expect(pushed(window).at(-1)?.reveal).toBe(true)
  let ready = false
  const waiting = engine.cursor.ready("ses_a").then(() => (ready = true))
  await Bun.sleep(30)
  expect(ready).toBe(false)
  // The pane comes forward and reports where the page goes: the wait ends.
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await waiting
  expect(engine.web.pages.isAttached("ses_a", "w1")).toBe(true)

  // A conversation no window shows was never revealed: nothing to wait for.
  const started2 = Date.now()
  await engine.cursor.ready("ses_b")
  expect(Date.now() - started2).toBeLessThan(50)

  // A reveal nobody answers ends the wait after a bounded time.
  const other = workspaceWindow()
  engine.report(other, { sessionID: "ses_c", visible: false, occluded: false })
  await browser(started, "ses_c", "browser_open", { url: "https://journal.example/other" })
  const begun = Date.now()
  await engine.cursor.ready("ses_c")
  const waited = Date.now() - begun
  expect(waited).toBeGreaterThan(1_000)
  expect(waited).toBeLessThan(2_500)
})

test("a hand-back answers once the sidecar has its note, with who holds the browser then", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", visible: false, occluded: false })
  await engine.act("ses_a", "take_over")
  await settle(() => pushed(window).at(-1)?.control === "person")
  // The person's own take-over: handing back answers after the sidecar has the note, so a message sent next carries it.
  expect(await engine.act("ses_a", "hand_back")).toEqual({ noted: true, control: "agent" })
  expect(notes.map((note: any) => note.body)).toContainEqual({ sessionID: "ses_a", note: "handed_back" })
  // Not the person's to hand back: no answer.
  expect(await engine.act("ses_a", "hand_back")).toBeUndefined()

  // A handover: the pane is not told one waits (the turn running says it), and its hand-back answers the same.
  await browser(started, "ses_a", "browser_handover", { note: "Please sign in" })
  await settle(() => pushed(window).at(-1)?.control === "person")
  expect(pushed(window).at(-1)).not.toHaveProperty("handover")
  expect(await engine.act("ses_a", "hand_back")).toEqual({ noted: true, control: "agent" })

  // The person takes the browser again while the hand-back waits for its note: the answer says so.
  await engine.act("ses_a", "take_over")
  noteStatus = 503
  const answer = engine.act("ses_a", "hand_back")
  await settle(() => engine.control.state("ses_a").control === "agent")
  await engine.act("ses_a", "take_over")
  noteStatus = 204
  expect(await answer).toEqual({ noted: true, control: "person" })
})

test("a hand-back whose note the sidecar never takes answers, within a bounded wait, that it was not", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  await engine.act("ses_a", "take_over")
  noteStatus = 503
  const begun = Date.now()
  // The note is retried within the wait, so a refusal answers only after its last attempt.
  expect(await engine.act("ses_a", "hand_back")).toEqual({ noted: false, control: "agent" })
  expect(Date.now() - begun).toBeLessThan(10_000)
  expect(notes.filter((note: any) => note.body?.note === "handed_back")).toHaveLength(3)
}, 15_000)

test("the agent cursor goes when the website tab it marked goes to another page", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  await settle(() => engine.web.pages.isAttached("ses_a", "w1"))
  const overlay = window.children.at(-1) as FakeView
  const box = { x: 10, y: 20, width: 30, height: 40 }
  await engine.cursor.show("Click", box, "ses_a")
  const contents = engine.web.pages.contents("ses_a", "w1") as FakeContents
  // A title change on the same page keeps it.
  contents.emit("page-title-updated")
  await Bun.sleep(30)
  expect(cursorSent(overlay).at(-1)).toMatchObject({ label: "Click" })
  // The tab goes to another page (the click navigated): the cursor stays where
  // it was, so the person can follow it; only the mark of the old target goes.
  contents.url = "https://journal.example/next"
  contents.emit("did-navigate")
  await settle(() => cursorSent(overlay).at(-1)?.rest === true)
  expect(cursorSent(overlay).at(-1)).toEqual({ rest: true })
  expect(cursorSent(overlay)).not.toContain(null)
})

test("the overlay's glide lasts as long as the executors wait for it", async () => {
  const html = await fs.readFile(
    path.join(import.meta.dir, "../../../../frontend/desktop/src/visual/overlay.html"),
    "utf8",
  )
  // The page takes each glide's length from the shell (value.glide), for the move and the mark after it.
  expect(html).not.toMatch(/transform \d+ms|setTimeout\(mark, \d+\)/)
  expect(html).toContain("setTimeout(mark, glide)")
  expect(html).toMatch(/transform \$\{glide\}ms ease-in-out/)
  // Codex-like pacing: a glide of at least 450 ms, the target marked for 600 ms before the input.
  expect(CURSOR_GLIDE_MS).toBe(450)
  expect(CURSOR_GLIDE_MAX_MS).toBe(700)
  expect(CURSOR_PAUSE_MS).toBe(600)
})

test("the overlay leaves the window only once it has drawn its last change; a hand-back meanwhile keeps it", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children.find(isOverlay) as FakeView
  const idle: Array<() => void> = []
  ;(overlay.webContents as any).executeJavaScript = () => new Promise<void>((resolve) => idle.push(resolve))

  await engine.act("ses_a", "take_over")
  // Its cursor is going; removed with that frame in flight, the window would stop presenting on Wayland.
  await settle(() => idle.length > 0)
  expect(window.children).toContain(overlay)
  // Meanwhile it is in the person's mode: a click there takes nothing over.
  expect(overlay.webContents.sent.filter(([channel]) => channel === "visual-overlay:mode").at(-1)).toEqual([
    "visual-overlay:mode",
    "person",
  ])
  idle.shift()!()
  await settle(() => !window.children.includes(overlay))
  expect(window.children).not.toContain(overlay)
  // It may hide out of the window; back in, it is shown again (see keepShown).
  expect(overlay.webContents.throttling.at(-1)).toEqual({ allowed: true, inWindow: true })
  await engine.act("ses_a", "hand_back")
  expect(overlay.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  await engine.act("ses_a", "take_over")
  await settle(() => idle.length > 0)
  idle.shift()!()
  await settle(() => !window.children.includes(overlay))

  // Taken over and handed back before it settled: it stays, above the page.
  await engine.act("ses_a", "hand_back")
  await engine.act("ses_a", "take_over")
  await settle(() => idle.length > 0)
  await engine.act("ses_a", "hand_back")
  idle.shift()!()
  await Bun.sleep(30)
  expect(window.children.at(-1)).toBe(overlay)
})

test("the person's click while the overlay leaves after a take-over reaches the page (no lost click)", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_a", os.tmpdir()) as unknown as FakeView
  const received: any[] = []
  let focused = 0
  ;(page.webContents as any).sendInputEvent = (input: any) => void received.push(input)
  ;(page.webContents as any).focus = () => void focused++
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children.find(isOverlay) as FakeView
  const idle: Array<() => void> = []
  ;(overlay.webContents as any).executeJavaScript = () => new Promise<void>((resolve) => idle.push(resolve))
  const forward = (sender: any, input: unknown) =>
    ipcMain.emit("visual-overlay:forward", { sender, senderFrame: sender.mainFrame }, input)
  // While the agent drives, nothing is forwarded (its first click takes over instead).
  forward(overlay.webContents, { type: "mouseDown", x: 10, y: 20, button: "left", clickCount: 1 })
  expect(received).toEqual([])

  await engine.act("ses_a", "take_over")
  await settle(() => idle.length > 0)
  // The overlay is still on top, leaving: the person's press and release go to the page under it.
  forward(overlay.webContents, { type: "mouseDown", x: 10, y: 20, button: "left", clickCount: 1, extra: "x" })
  forward(overlay.webContents, { type: "mouseUp", x: 10, y: 20, button: "left", clickCount: 1 })
  forward(overlay.webContents, { type: "keyDown", keyCode: "a" })
  forward(page.webContents, { type: "mouseDown", x: 1, y: 1, button: "left", clickCount: 1 })
  // A plain move carries no button (not a drag); a move with one held does.
  forward(overlay.webContents, { type: "mouseMove", x: 11, y: 21 })
  forward(overlay.webContents, { type: "mouseMove", x: 12, y: 22, button: "left" })
  expect(received).toEqual([
    { type: "mouseDown", x: 10, y: 20, button: "left", clickCount: 1, modifiers: [] },
    { type: "mouseUp", x: 10, y: 20, button: "left", clickCount: 1, modifiers: [] },
    { type: "mouseMove", x: 11, y: 21, modifiers: [] },
    { type: "mouseMove", x: 12, y: 22, button: "left", modifiers: [] },
  ])
  expect(focused).toBe(1)
  idle.shift()!()
  await settle(() => !window.children.includes(overlay))
  forward(overlay.webContents, { type: "mouseDown", x: 10, y: 20, button: "left", clickCount: 1 })
  expect(received).toHaveLength(4)
})

test("on a website tab, the person's click while the overlay leaves goes to that tab", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper" })
  await settle(() => engine.web.pages.isAttached("ses_a", "w1"))
  const tab = engine.web.pages.contents("ses_a", "w1") as any
  const received: any[] = []
  tab.sendInputEvent = (input: any) => void received.push(input)
  const overlay = window.children.find(isOverlay) as FakeView
  const idle: Array<() => void> = []
  ;(overlay.webContents as any).executeJavaScript = () => new Promise<void>((resolve) => idle.push(resolve))
  await engine.act("ses_a", "take_over")
  await settle(() => idle.length > 0)
  const sender = overlay.webContents as any
  ipcMain.emit(
    "visual-overlay:forward",
    { sender, senderFrame: sender.mainFrame },
    {
      type: "mouseDown",
      x: 30,
      y: 40,
      button: "left",
      clickCount: 1,
    },
  )
  expect(received).toEqual([{ type: "mouseDown", x: 30, y: 40, button: "left", clickCount: 1, modifiers: [] }])
  idle.shift()!()
})

test("a page view that goes into the window later (a parked page, its shield) goes under the overlay", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children.find(isOverlay) as FakeView
  expect(window.children.at(-1)).toBe(overlay)
  // Another conversation's page renders parked in this window's corner while the agent has ses_a's page.
  const other = engine.pages.ensure("ses_b", os.tmpdir())
  await engine.pages.withRendering("ses_b", async () => {
    expect(window.children).toContain(other)
    expect(window.children.at(-1)).toBe(overlay)
  })
  // A website tab of ses_a shown in the pane: above the visual's place, under the overlay.
  await engine.browse("ses_a", "new_tab")
  await settle(() => window.children.some((view: any) => view.webContents?.web))
  expect(window.children.at(-1)).toBe(overlay)
})

test("a page that goes into a window is kept shown, and may be hidden again only once it leaves", async () => {
  // Electron 44 leaves a view's page hidden after it has left a window and come
  // back (no frames: black on Wayland and X11), unless background throttling is
  // off; with throttling on, a page out of every window freezes, as designed.
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_shown", os.tmpdir()) as unknown as FakeView
  engine.attach("ses_shown", window, RECT)
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  engine.detach("ses_shown")
  expect(window.children).not.toContain(page)
  // Allowed again before it left, so it hides out of the window.
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: true, inWindow: true })
  engine.attach("ses_shown", window, RECT)
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  engine.forget("ses_shown")
})

test("a page kept shown is shown again at each new document, until it leaves", async () => {
  // The person follows a link: the next document may get a new widget, hidden
  // like the page, which the throttling set before never reached (black).
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_next", os.tmpdir()) as unknown as FakeView
  engine.attach("ses_next", window, RECT)
  const calls = page.webContents.throttling.length
  page.webContents.emit("did-navigate")
  expect(page.webContents.throttling.length).toBe(calls + 1)
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  // Out of the window it may freeze: a navigation then changes nothing.
  engine.detach("ses_next")
  const left = page.webContents.throttling.length
  page.webContents.emit("did-navigate")
  expect(page.webContents.throttling.length).toBe(left)
  // Back in, one listener still: one call per navigation.
  engine.attach("ses_next", window, RECT)
  const back = page.webContents.throttling.length
  page.webContents.emit("did-navigate")
  expect(page.webContents.throttling.length).toBe(back + 1)
  engine.forget("ses_next")
})

test("a page kept shown is shown again when a load ends in an error page, or stops", async () => {
  // A main-frame error page (a refused or unresolvable host) commits without
  // did-navigate, often in a new process: a new widget, hidden like the page.
  const engine = (await start()).engine
  const window = workspaceWindow()
  const page = engine.pages.ensure("ses_error", os.tmpdir()) as unknown as FakeView
  engine.attach("ses_error", window, RECT)
  const calls = page.webContents.throttling.length
  page.webContents.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://intranet.test/", true)
  expect(page.webContents.throttling.length).toBe(calls + 1)
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  // A frame of the page failing changes nothing.
  page.webContents.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://ads.test/", false)
  expect(page.webContents.throttling.length).toBe(calls + 1)
  page.webContents.emit("did-stop-loading")
  expect(page.webContents.throttling.length).toBe(calls + 2)
  expect(page.webContents.throttling.at(-1)).toEqual({ allowed: false, inWindow: true })
  // Out of the window: neither event touches it.
  engine.detach("ses_error")
  const left = page.webContents.throttling.length
  page.webContents.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://intranet.test/", true)
  page.webContents.emit("did-stop-loading")
  expect(page.webContents.throttling.length).toBe(left)
  engine.forget("ses_error")
})

test("keepShown sets the throttling of contents that cannot be listened to, and watches nothing", async () => {
  const { keepShown } = await import("../../../../frontend/desktop/src/visual/parking.mjs")
  const calls: boolean[] = []
  const quiet = { isDestroyed: () => false, setBackgroundThrottling: (allowed: boolean) => calls.push(allowed) }
  expect(() => keepShown({ webContents: quiet }, true)).not.toThrow()
  expect(() => keepShown({ webContents: quiet }, false)).not.toThrow()
  expect(calls).toEqual([false, true])
})

test("keepShown leaves a page alone that cannot set its throttling, or is gone", async () => {
  const { keepShown } = await import("../../../../frontend/desktop/src/visual/parking.mjs")
  const bare = new EventEmitter() as EventEmitter & { isDestroyed(): boolean }
  bare.isDestroyed = () => false
  expect(() => keepShown({ webContents: bare }, true)).not.toThrow()
  expect(() => keepShown({ webContents: bare }, false)).not.toThrow()
  expect(bare.listenerCount("did-navigate")).toBe(0)
  const gone = { isDestroyed: () => true, setBackgroundThrottling: () => expect.unreachable() }
  expect(() => keepShown({ webContents: gone }, true)).not.toThrow()
  expect(() => keepShown(undefined, true)).not.toThrow()
})

test("stopping the engine takes out an overlay still waiting to leave", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const window = workspaceWindow()
  engine.pages.ensure("ses_a", os.tmpdir())
  engine.report(window, { sessionID: "ses_a", rect: RECT, visible: true, occluded: false })
  const overlay = window.children.find(isOverlay) as FakeView
  ;(overlay.webContents as any).executeJavaScript = () => new Promise<void>(() => {})
  await engine.act("ses_a", "take_over")
  await Bun.sleep(30)
  expect(window.children).toContain(overlay)
  await started.stop()
  running = undefined
  expect(window.children).not.toContain(overlay)
})

test("a page the person opened in the conversation's tab is judged approved for its agent, and the result names it", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const { tab } = await engine.browse("ses_a", "new_tab")
  await engine.browse("ses_a", "navigate", { tab, url: "https://mail.example/inbox" })
  await settle(() => engine.web.pages.contents("ses_a", tab)?.getURL?.() === "https://mail.example/inbox")
  // The fake reports nothing by itself: the load starts and commits as Electron 44 reports it.
  const contents = engine.web.pages.contents("ses_a", tab)
  const navigate = (url: string) => {
    contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }, url, false, true)
    contents.emit("did-navigate", {}, url, 200, "OK")
  }
  navigate("https://mail.example/inbox")
  // The page then sends itself elsewhere (script, no gesture): not the person's.
  navigate("https://redirected-by-script.example/")
  // The command's own lists do not name it; the person's opening does.
  // (Opening another page there would wait for the person's answer if it were not approved.)
  const read = await browser(started, "ses_a", "browser_open", { tab, url: "https://mail.example/sent" })
  expect(read.status).toBe(200)
  expect(read.body.result.refused).toBeUndefined()
  expect(read.body.result.personSites).toEqual(["https://mail.example"])
  // Another conversation's agent gains nothing from it.
  await engine.browse("ses_b", "new_tab")
  const other = await browser(started, "ses_b", "browser_open", { url: "https://journal.example/x" })
  expect(other.body.result.personSites).toBeUndefined()
  // The agent's own page is not the person's.
  const opened = await browser(started, "ses_a", "browser_open", { url: "https://journal.example/paper", newTab: true })
  expect(opened.body.result.personSites).toEqual(["https://mail.example"])
})

test("back or forward with no history to go to leaves no mark: a page's own navigation right after is not the person's", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const { tab } = await engine.browse("ses_a", "new_tab")
  await engine.browse("ses_a", "navigate", { tab, url: "https://mail.example/inbox" })
  const contents = engine.web.pages.contents("ses_a", tab)
  const navigate = (url: string) => {
    contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false }, url, false, true)
    contents.emit("did-navigate", {}, url, 200, "OK")
  }
  navigate("https://mail.example/inbox")
  contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false, goBack() {}, goForward() {} }
  await engine.browse("ses_a", "back", { tab })
  await engine.browse("ses_a", "forward", { tab })
  navigate("https://script-after-back.example/")
  expect(engine.web.personSites.of("ses_a")).toEqual(["https://mail.example"])
})

test("saved pages require the current tab, reopen only on request, and go away with the conversation", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const session = "ses_a"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const url = "https://arxiv.org/abs/2401.00001"
  await engine.browse(session, "navigate", { tab, url })
  await settle(
    () => engine.web.pages.contents(session, tab)?.getURL?.() === url && pushed(window).at(-1)?.web.tabs[0]?.saveable,
  )
  expect(pushed(window).at(-1)?.web.tabs[0]?.saveable).toBe(true)
  await expect(engine.browse(session, "save_page", { tab, url: url + "0" })).rejects.toThrow("changed")
  engine.web.signedIn.add("arxiv.org")
  await expect(engine.browse(session, "save_page", { tab, url })).rejects.toThrow("sign-in")
  engine.web.signedIn.delete("arxiv.org")
  engine.web.signedIn.add("login.arxiv.org")
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  expect(pushed(window).at(-1)?.web.tabs[0]?.saveable).toBe(false)
  await expect(engine.browse(session, "save_page", { tab, url })).rejects.toThrow("sign-in")
  engine.web.signedIn.delete("login.arxiv.org")
  await engine.browse(session, "save_page", { tab, url })
  expect(pushed(window).at(-1)?.web.saved).toEqual([url])
  expect((await engine.browse(session, "reopen_page", { url })).tab).toBe(tab)
  expect(engine.web.pages.list(session)).toHaveLength(1)
  await engine.browse(session, "close_tab", { tab })
  expect(engine.web.pages.list(session)).toHaveLength(0)
  await expect(engine.browse("ses_b", "reopen_page", { url })).rejects.toThrow("no longer saved")
  const reopened = await engine.browse(session, "reopen_page", { url })
  await settle(
    () =>
      engine.web.pages.contents(session, reopened.tab)?.getURL?.() === url &&
      pushed(window).at(-1)?.web.tabs[0]?.saveable,
  )
  expect(pushed(window).at(-1)?.web.tabs[0]?.saveable).toBe(true)
  await engine.browse(session, "remove_page", { url })
  expect(pushed(window).at(-1)?.web.saved).toEqual([])
  await engine.browse(session, "save_page", { tab: reopened.tab, url })
  await engine.browse(session, "close_tab", { tab: reopened.tab })
  engine.forget(session)
  expect(pushed(window).at(-1)?.web.saved).toEqual([])
  await expect(engine.browse(session, "reopen_page", { url })).rejects.toThrow("no longer saved")
})

test("a person can confirm a same-address sign-in only on the current handover tab", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const session = "ses_a"
  const url = "https://journal.example/articles/5"
  await browser(started, session, "browser_open", { url })
  const confirm = (value: string) => engine.browse(session, "mark_signed_in", { tab: "w1", url: value })
  await expect(confirm(url)).rejects.toThrow("handover")
  await browser(started, session, "browser_handover", { note: "Please sign in" })
  await expect(confirm(url + "0")).rejects.toThrow("changed")
  expect(engine.web.signedIn.size).toBe(0)
  await confirm(url)
  expect(engine.control.state(session).control).toBe("person")
  await engine.act(session, "hand_back")
  expect([...engine.web.signedIn]).toEqual(["journal.example"])
  await expect(engine.browse(session, "save_page", { tab: "w1", url })).rejects.toThrow("sign-in")
  await engine.signOut()
  expect(engine.web.signedIn.size).toBe(0)
})

test("only a person’s address-bar text can become a Google query, while links keep their host", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const id = "ses_a"
  const { tab } = await engine.browse(id, "new_tab")
  const go = (url: string) => engine.browse(id, "navigate", { tab, url })
  const shown = () => engine.web.pages.contents(id, tab)?.getURL()
  for (const query of ["entropy", "beta decay & ΔE+", "site:arxiv.org black holes", "p = 0.05", "  quantum fields  "]) {
    await go(query)
    await settle(
      () =>
        shown()?.startsWith("https://www.google.com/search?") &&
        new URL(shown()).searchParams.get("q") === query.trim(),
    )
  }
  for (const [input, target] of [
    ["arxiv.org/abs/2401.00001", "https://arxiv.org/abs/2401.00001"],
    ["journal.example:8080/path", "https://journal.example:8080/path"],
    ["https://example.org/a b?q=a#top", "https://example.org/a%20b?q=a#top"],
    ["//example.org/alpha", "https://example.org/alpha"],
    ["http://journal.example/test", "http://journal.example/test"],
  ]) {
    await go(input)
    await settle(() => shown() === target)
  }
  const before = shown()
  for (const value of [
    "file:///project/file",
    "javascript:alert(1)",
    "http://bad address",
    "https://user:pass@example.org",
    "127.0.0.1:4000",
    "localhost",
    "[::1]",
    "/Users/me/papers",
    "~/private/file",
    "sk-test-only",
    " ",
  ])
    await expect(go(value)).rejects.toThrow()
  await expect(engine.browse(id, "open_link", { url: "private words" })).rejects.toThrow()
  expect(shown()).toBe(before)
  expect(engine.web.pages.list(id)).toHaveLength(1)
})

test("start-page addresses and searches use the same person-only navigation as an existing tab", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_address"
  for (const query of [
    "optical lattice clocks",
    "site:arxiv.org neutrinos",
    "arxiv:2401.00001",
    "filetype:pdf molecular dynamics",
    "doi:10.1111/abcd",
    "pH = 7.4 & ΔG",
  ]) {
    const { tab } = await engine.browse(session, "open_address", { url: "  " + query + "  " })
    const shown = () => engine.web.pages.contents(session, tab)?.getURL()
    await settle(() => shown()?.startsWith("https://www.google.com/search?"))
    expect(new URL(shown()).searchParams.get("q")).toBe(query)
    await engine.browse(session, "navigate", { tab, url: "nature.com/articles/a" })
    await settle(() => shown() === "https://nature.com/articles/a")
  }
  const { tab } = await engine.browse(session, "open_address", { url: "journal.example:8443/paper" })
  await settle(() => engine.web.pages.contents(session, tab)?.getURL() === "https://journal.example:8443/paper")
  const before = engine.web.pages.list(session)
  for (const url of [
    "https://user:secret@example.com/",
    "https://localhost/path",
    "//127.0.0.1:1234",
    "file:///private/file",
    "ssh://example.org",
    "search /Users/hidden/paper",
    "lookup https://site.test/login?token=secret",
    "check 127.0.0.1 folder",
    "10.1234/private",
    "site:dev.localhost files",
    "localhost dashboard",
    "lab.local project",
    "Authorization: Bearer private",
    "my api_key=secret",
    "show sk-secret",
    "user@example.org profile",
    "  ",
  ]) {
    await expect(engine.browse(session, "open_address", { url })).rejects.toThrow()
    await expect(engine.browse(session, "navigate", { tab, url })).rejects.toThrow()
  }
  expect(engine.web.pages.list(session)).toEqual(before)
  await expect(engine.browse(session, "open_link", { url: "optical lattice clocks" })).rejects.toThrow()
})

test("only main-frame progress reaches the workspace and an older failed load cannot replace a newer page", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_status"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const contents = engine.web.pages.contents(session, tab)
  const status = () => pushed(window).at(-1)?.web.tabs[0]
  const old = Promise.withResolvers<void>()
  const page = "https://example.org/new"
  const older = "https://example.org/old"
  contents.loadURL = (url: string) => {
    contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false })
    if (url === older) return old.promise
    contents.url = url
    contents.emit("did-navigate", {}, url, 201, "Created")
    contents.emit("did-stop-loading")
    return Promise.resolve()
  }
  await engine.browse(session, "navigate", { tab, url: older })
  expect(status()).toMatchObject({ loading: true, loaded: true })
  contents.emit("did-fail-load", {}, -105, "private information", "https://ads.example/", false)
  expect(status().loadError).toBeUndefined()
  await engine.browse(session, "navigate", { tab, url: page })
  old.reject(new Error("stale DNS failure"))
  contents.emit("did-fail-load", {}, -105, "old", older, true)
  await settle(() => status()?.httpStatus === 201)
  expect(status().url).toBe(page)
  expect(status().loadError).toBeUndefined()
  expect(status().loading).not.toBe(true)
  expect(engine.web.pages.list(session)[0]).not.toHaveProperty("httpStatus")
  contents.emit("did-start-navigation", { url: page, isMainFrame: true, isSameDocument: true })
  expect(status().httpStatus).toBe(201)
  contents.emit("did-start-navigation", { url: page, isMainFrame: true, isSameDocument: false })
  expect(status().loading).toBe(true)
  contents.emit("did-navigate", {}, page, 404, "Not Found")
  contents.emit("did-stop-loading")
  expect(status().httpStatus).toBe(404)
  expect(status().loadError).toBeUndefined()
})

test("retry replays the original safe address once and never trusts a renderer-supplied replacement", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_retry"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const contents = engine.web.pages.contents(session, tab)
  const status = () => pushed(window).at(-1)?.web.tabs[0]
  const page = "https://nature.com/articles/one"
  const attempts: string[] = []
  contents.loadURL = async (url: string) => {
    attempts.push(url)
    contents.emit("did-start-navigation", {}, url, false, true)
    if (attempts.length === 1) {
      contents.emit("did-fail-load", {}, -105, "private diagnostic", url, true)
      throw new Error("unsafe details")
    }
    contents.url = url
    contents.emit("did-navigate", {}, url, 200, "OK")
    contents.emit("did-stop-loading")
  }
  await engine.browse(session, "navigate", { tab, url: page })
  await settle(() => status()?.canRetry === true)
  expect(status().loadError).toContain("could not be found")
  expect(status().saveable).toBe(false)
  expect(JSON.stringify(status())).not.toContain("private diagnostic")
  await expect(engine.browse("ses_another", "retry", { tab })).rejects.toThrow()
  await engine.browse(session, "retry", { tab, url: "https://attacker.example/" })
  await settle(() => status()?.httpStatus === 200)
  expect(attempts).toEqual([page, page])
  expect(status().loadError).toBeUndefined()
  await expect(engine.browse(session, "retry", { tab })).rejects.toThrow()
})

test("login, redirect, signed-in and blocked failures cannot be saved, replayed or exposed through diagnostics", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_private"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const contents = engine.web.pages.contents(session, tab)
  const status = () => pushed(window).at(-1)?.web.tabs[0]
  const callback = "https://journal.example/oauth/callback?code=private-secret"
  engine.web.signedIn.add("lab.example")
  for (const [url, code, redirect] of [
    [callback, -105, false],
    ["https://journal.example/auth/start", -7, false],
    ["https://journal.example/article", -105, true],
    ["https://lab.example/article", -106, false],
    ["https://example.org/blocked", -20, false],
    ["https://example.org/tls", -202, false],
  ] as const) {
    contents.loadURL = async (requested: string) => {
      contents.emit("did-start-navigation", { url: requested, isMainFrame: true, isSameDocument: false })
      if (redirect) contents.emit("did-redirect-navigation", { url: callback, isMainFrame: true })
      const target = redirect ? callback : requested
      contents.url = target
      contents.emit("did-fail-load", {}, code, "private-secret", target, true)
      throw Object.assign(new Error("private-secret"), { errno: code })
    }
    await engine.browse(session, "navigate", { tab, url })
    await settle(() => Boolean(status()?.loadError))
    expect(status()).toMatchObject({ canRetry: false, saveable: false, url: "", title: "" })
    expect(JSON.stringify(pushed(window))).not.toContain("private-secret")
    await expect(engine.browse(session, "retry", { tab })).rejects.toThrow()
    await expect(engine.browse(session, "save_page", { tab, url: contents.url })).rejects.toThrow("load")
  }
})

test("main-frame promise failures and provisional blocks use safe diagnostics even after loading stops", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_rejected"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const contents = engine.web.pages.contents(session, tab)
  const status = () => pushed(window).at(-1)?.web.tabs[0]
  const url = "https://example.org/paper"
  for (const [code, error, canRetry] of [
    ["VISUAL_LOAD_TIMEOUT", "too long", true],
    ["ERR_CERT_AUTHORITY_INVALID", "secure", false],
    ["ERR_BLOCKED_BY_CLIENT", "blocked", false],
  ] as const) {
    contents.loadURL = async () => {
      contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false })
      if (code === "ERR_BLOCKED_BY_CLIENT")
        contents.emit("did-fail-provisional-load", {}, -20, "private diagnostic", url, true)
      contents.emit("did-stop-loading")
      throw Object.assign(new Error("private diagnostic"), { code })
    }
    await engine.browse(session, "navigate", { tab, url })
    await settle(() => Boolean(status()?.loadError))
    expect(status().loadError).toContain(error)
    expect(status().canRetry).toBe(canRetry)
    expect(status().loading).not.toBe(true)
    expect(JSON.stringify(status())).not.toContain("private diagnostic")
  }
})

test("the address shortcut from a website focuses only the person's visible workspace and is never replayed", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const { engine } = await start()
  const session = "ses_shortcut"
  const window = workspaceWindow()
  const hidden = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  engine.report(hidden, { sessionID: session, rect: RECT, visible: false, occluded: false })
  const { tab } = await engine.browse(session, "new_tab")
  const contents = engine.web.pages.contents(session, tab)
  const view = views.find((view) => view.webContents === contents)
  expect(view?.background).toBe(window.getBackgroundColor())
  const press = (input: Record<string, boolean | string>) => {
    let prevented = false
    contents.emit(
      "before-input-event",
      {
        preventDefault: () => {
          prevented = true
        },
      },
      { type: "keyDown", key: "l", code: "KeyL", ...input },
    )
    return prevented
  }
  const requests = (w: FakeWindow) => pushed(w).filter((state) => state.focusAddress)
  expect(press({ control: true })).toBe(false)
  expect(requests(window)).toHaveLength(0)
  await engine.act(session, "take_over")
  expect(press({ control: true })).toBe(true)
  expect(window.webContents.focused).toBe(true)
  expect(press({ meta: true })).toBe(true)
  expect(press({ meta: true, type: "keyUp" })).toBe(true)
  expect(press({ meta: true, isAutoRepeat: true })).toBe(true)
  expect(press({})).toBe(false)
  expect(requests(window)).toHaveLength(2)
  expect(requests(hidden)).toHaveLength(0)
  expect(window.webContents.inputs).toEqual([])
  contents.emit("did-start-navigation", { url: "https://example.org/", isMainFrame: true, isSameDocument: false })
  expect(view?.background).toBe("#ffffff")
  expect(pushed(window).at(-1)?.focusAddress).toBeUndefined()
  await engine.browse(session, "new_tab")
  expect(press({ control: true })).toBe(false)
  expect(requests(window)).toHaveLength(2)
})

async function findWebsite() {
  Object.defineProperty(process, "platform", { value: "linux" })
  const started = await start()
  const engine = started.engine
  const session = "ses_find"
  const window = workspaceWindow()
  const other = workspaceWindow()
  const visible = { sessionID: session, rect: RECT, visible: true, occluded: false }
  engine.report(window, visible)
  engine.report(other, visible)
  const { tab } = await engine.browse(session, "open_address", { url: "https://journal.example/paper" })
  await settle(() => !pushed(window).at(-1)?.web.tabs[0]?.loading)
  const requests: { text: string; forward: boolean; findNext: boolean }[] = []
  const stopped: string[] = []
  const contents = Object.assign(engine.web.pages.contents(session, tab) as FakeContents, {
    findInPage(text: string, options: { forward: boolean; findNext: boolean }) {
      requests.push({ text, ...options })
      return requests.length
    },
    stopFindInPage(how: string) {
      stopped.push(how)
    },
  })
  const find = (text: string, direction?: string) => engine.browse(session, "find", { tab, text, direction })
  const stop = () => engine.browse(session, "stop_find", { tab })
  const result = (requestId: number, activeMatchOrdinal: number, matches: number, finalUpdate = true) =>
    contents.emit(
      "found-in-page",
      {},
      { requestId, activeMatchOrdinal, matches, finalUpdate, selectionArea: { text: "private page data" } },
    )
  return { started, engine, session, window, other, tab, visible, requests, stopped, contents, find, stop, result }
}

test("only a person can quote a current, non-editable website selection into its visible conversation", async () => {
  const p = await findWebsite()
  const url = p.contents.getURL()
  const menu = (overrides: Record<string, unknown> = {}) => {
    selectionMenu = []
    p.contents.emit(
      "context-menu",
      {},
      {
        selectionText: "A short passage",
        pageURL: url,
        frame: p.contents.mainFrame,
        isEditable: false,
        formControlType: "none",
        ...overrides,
      },
    )
    return selectionMenu.find((item) => item.label === "Ask OpenScience")
  }
  const excerpts = (window: FakeWindow) => pushed(window).flatMap((state) => (state.quote ? [state.quote] : []))
  expect(menu()).toBeUndefined()
  await p.engine.act(p.session, "take_over")
  expect(menu({ isEditable: true })).toBeUndefined()
  expect(menu({ formControlType: "input-password" })).toBeUndefined()
  expect(menu({ frame: {} })).toBeUndefined()
  expect(menu({ pageURL: url + "?token=private" })).toBeUndefined()
  expect(menu({ selectionText: "x".repeat(16001) })?.enabled).toBe(false)
  const choice = menu()
  expect(choice?.enabled).toBe(true)
  expect(excerpts(p.window)).toEqual([])
  choice?.click?.()
  expect(excerpts(p.window)).toEqual([expect.objectContaining({ url, tab: p.tab, text: "A short passage" })])
  expect(excerpts(p.other)).toEqual([])
  const stale = menu()
  p.contents.url += "2"
  stale?.click?.()
  expect(excerpts(p.window)).toHaveLength(1)
})

test("only the owning person can read the visible article or compare an explicit selection", async () => {
  const p = await findWebsite()
  const url = p.contents.getURL()
  const menu = (selectionText = "") => {
    selectionMenu = []
    p.contents.emit(
      "context-menu",
      {},
      { selectionText, pageURL: url, frame: p.contents.mainFrame, isEditable: false, formControlType: "none" },
    )
    return selectionMenu
  }
  const readings = (window: FakeWindow) => pushed(window).flatMap((state) => (state.reading ? [state.reading] : []))
  expect(menu()).toEqual([])
  await p.engine.act(p.session, "take_over")
  expect(menu().map((item) => item.label)).toEqual(["Reader view", "Copy screenshot region…"])
  expect(menu("a".repeat(16_001)).find((item) => item.label === "Compare selection")?.enabled).toBe(false)
  const choose = (label: string) =>
    menu("My selection")
      .find((item) => item.label === label)
      ?.click?.()
  p.contents.isolated = () => ({ title: "Paper", text: "Full article" })
  await choose("Reader view")
  await choose("Compare selection")
  expect(readings(p.window)).toEqual([
    expect.objectContaining({ kind: "reader", tab: p.tab, url, text: "Full article" }),
    expect.objectContaining({ kind: "compare", tab: p.tab, url, text: "My selection" }),
  ])
  expect(readings(p.other)).toEqual([])
  expect(pushed(p.window).some((state) => state.quote)).toBe(false)
  p.contents.isolated = () => undefined
  await choose("Copy screenshot region…")
  expect(readings(p.window).at(-1)?.kind).toBe("notice")
  p.contents.isolated = () => {
    p.contents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false })
    return { title: "Paper", text: "Stale content" }
  }
  await choose("Reader view")
  expect(readings(p.window)).toHaveLength(3)
})

test("website find returns only current native counts to the visible workspace, never terms or page data", async () => {
  const page = await findWebsite()
  const text = "unpublished ΔG"
  const results = () =>
    pushed(page.window)
      .filter((state) => state.find)
      .map((state) => state.find)
  expect(await page.find(text)).toEqual({ tab: page.tab })
  page.result(1, 1, 4, false)
  page.result(1, -1, 5)
  await page.find(text, "next")
  page.result(1, 3, 17)
  page.result(2, 2, -1)
  await page.find(text, "previous")
  page.result(3, 1, 5)
  await page.find("other term")
  page.result(4, 0, 0)
  expect(page.requests).toEqual([
    { text, forward: true, findNext: true },
    { text, forward: true, findNext: false },
    { text, forward: false, findNext: false },
    { text: "other term", forward: true, findNext: true },
  ])
  expect(results()).toEqual([
    { tab: page.tab, active: 1, matches: 4, final: false },
    { tab: page.tab, active: 1, matches: 5, final: true },
    { tab: page.tab, active: 2, matches: 5, final: true },
    { tab: page.tab, active: 1, matches: 5, final: true },
    { tab: page.tab, active: 0, matches: 0, final: true },
  ])
  expect(pushed(page.other).some((state) => state.find)).toBe(false)
  await page.find("")
  page.result(4, 1, 7)
  expect(results().at(-1)).toEqual({ tab: page.tab, active: 0, matches: 0, final: true })
  expect(page.stopped).toEqual(["clearSelection"])
  await page.find(text, "previous")
  expect(page.requests.at(-1)).toEqual({ text, forward: false, findNext: true })
  await page.stop()
  await page.stop()
  expect(page.stopped).toEqual(["clearSelection", "clearSelection"])
  expect(page.contents.listenerCount("found-in-page")).toBe(0)
  expect(pushed(page.window).filter((state) => state.closeFind)).toHaveLength(1)
  const activity = JSON.stringify([pushed(page.window), pushed(page.other), page.engine.web.pages.list(page.session)])
  expect(activity).not.toContain(text)
  expect(activity).not.toContain("private page data")
  expect(page.engine.web.pages.list(page.session)[0]).not.toHaveProperty("find")
})

test("website find shortcuts and Escape belong only to a person controlling the active page", async () => {
  const page = await findWebsite()
  const press = (key: string, flags: Record<string, boolean> = {}) => {
    let prevented = false
    page.contents.emit(
      "before-input-event",
      {
        preventDefault: () => {
          prevented = true
        },
      },
      { type: "keyDown", key, ...flags },
    )
    return prevented
  }
  expect(press("f", { control: true })).toBe(false)
  await page.engine.act(page.session, "take_over")
  expect(press("Escape")).toBe(false)
  expect(press("f", { control: true })).toBe(true)
  expect(page.window.webContents.focused).toBe(true)
  expect(press("f", { meta: true })).toBe(true)
  expect(press("f", { meta: true, isAutoRepeat: true })).toBe(true)
  expect(pushed(page.window).filter((state) => state.focusFind)).toHaveLength(2)
  expect(pushed(page.other).some((state) => state.focusFind)).toBe(false)
  expect(page.window.webContents.inputs).toEqual([])
  expect(press("Escape")).toBe(true)
  expect(press("Escape")).toBe(false)
  await page.find("research")
  expect(press("Escape")).toBe(true)
  expect(page.stopped).toEqual(["clearSelection"])
  expect(pushed(page.window).at(-1)?.closeFind).toBe(true)
  expect(press("f", { control: true })).toBe(true)
  expect(press("l", { meta: true })).toBe(true)
  expect(pushed(page.window).at(-1)?.focusAddress).toBe(true)
  expect(page.contents.listenerCount("found-in-page")).toBe(0)
})

test("website find cancels on navigation, tab changes and occlusion without stale result delivery", async () => {
  const page = await findWebsite()
  await page.find("paper")
  page.contents.emit("did-start-navigation", { url: "https://example.org", isMainFrame: false })
  expect(page.stopped).toHaveLength(0)
  page.contents.emit("did-start-navigation", { url: page.contents.url + "#1", isMainFrame: true, isSameDocument: true })
  page.result(1, 4, 10)
  expect(page.stopped).toHaveLength(1)
  expect(pushed(page.window).some((state) => state.find)).toBe(false)
  await page.find("paper")
  page.contents.emit("did-start-navigation", {}, "https://journal.example/new", false, true)
  await expect(page.find("paper")).rejects.toThrow("current visible website")
  page.contents.emit("did-navigate", {}, "https://journal.example/new", 200)
  expect(page.stopped).toHaveLength(2)
  await page.find("paper")
  const next = await page.engine.browse(page.session, "new_tab")
  expect(page.stopped).toHaveLength(3)
  await expect(page.find("paper")).rejects.toThrow("current visible website")
  await expect(page.engine.browse(page.session, "find", { tab: next.tab, text: "paper" })).rejects.toThrow()
  await page.engine.browse(page.session, "switch_tab", { tab: page.tab })
  await page.find("paper")
  page.engine.report(page.other, { ...page.visible, visible: false })
  page.engine.report(page.window, { ...page.visible, occluded: true })
  expect(page.stopped).toHaveLength(4)
  await expect(page.find("paper")).rejects.toThrow("current visible website")
  await page.find("")
  await page.stop()
  expect(page.contents.listenerCount("found-in-page")).toBe(0)
})

test("website find clears before handback and before agent work, without recording private terms", async () => {
  const page = await findWebsite()
  const text = "private article"
  await browser(page.started, page.session, "browser_handover", { note: "Please sign in" })
  await page.find(text)
  await page.engine.act(page.session, "hand_back")
  expect(page.stopped).toEqual(["clearSelection"])
  page.result(1, 1, 2)
  expect(pushed(page.window).some((state) => state.find)).toBe(false)
  await page.find(text)
  const listed = await browser(page.started, page.session, "browser_tabs", { op: "list" })
  expect(listed.status).toBe(200)
  expect(JSON.stringify(listed.body)).not.toContain(text)
  expect(JSON.stringify(listed.body)).not.toContain("matches")
  expect(page.stopped).toHaveLength(2)
  await page.find(text)
  const load = Promise.withResolvers<void>()
  page.contents.loadURL = () => load.promise
  const running = browser(page.started, page.session, "browser_open", { url: "https://journal.example/next" })
  try {
    await settle(() => pushed(page.window).at(-1)?.busy === "browser_open")
    expect(page.stopped).toHaveLength(3)
    await expect(page.find(text)).rejects.toThrow("agent is idle")
    await page.stop()
    expect(JSON.stringify(pushed(page.window))).not.toContain(text)
  } finally {
    load.resolve()
    await running
  }
})

test("website find rejects invalid input and masks native search failure details", async () => {
  const page = await findWebsite()
  await expect(page.find("multi\nline")).rejects.toThrow("one line")
  await expect(page.find("a".repeat(2049))).rejects.toThrow("2048")
  await expect(page.find("text", "sideways")).rejects.toThrow("next or previous")
  await expect(page.engine.browse("ses_other", "find", { tab: page.tab, text: "term" })).rejects.toThrow()
  const address = page.contents.url
  for (const url of ["https://localhost/account", "file:///private/paper", "http://127.0.0.1/", "about:blank"]) {
    page.contents.url = url
    await expect(page.find("term")).rejects.toThrow("current visible website")
  }
  page.contents.url = address
  expect(page.requests).toHaveLength(0)
  page.contents.findInPage = (text: string) => {
    throw new Error("internal error: " + text)
  }
  await expect(page.find("private query")).rejects.toThrow(/^Find is unavailable on this page\.$/)
  expect(page.contents.listenerCount("found-in-page")).toBe(0)
  expect(JSON.stringify(pushed(page.window))).not.toContain("private query")
})

// A Chromium partition shares default zoom by origin. Only isolated views
// have their own factor, and that factor survives navigation.
function nativeZoom(contents: FakeContents, shared = new Map<string, number>()) {
  let isolated: number | undefined
  const origin = () => new URL(contents.getURL()).origin
  const factor = () => isolated ?? shared.get(origin()) ?? 1
  return Object.assign(contents, {
    getZoomFactor: factor,
    getZoomMode: () => (isolated === undefined ? "default" : "isolated"),
    setZoomMode(mode: string) {
      if (mode !== "isolated") throw new Error("Expected isolated zoom")
      isolated = factor()
    },
    setZoomFactor(value: number) {
      if (isolated === undefined) shared.set(origin(), value)
      else isolated = value
    },
  })
}

test("page zoom reads Chromium's live value, isolates the selected tab, and never changes a peer session", async () => {
  const page = await findWebsite()
  const shared = new Map([["https://journal.example", 1.1]])
  const first = nativeZoom(page.contents, shared)
  const workspace = nativeZoom(page.window.webContents)
  const peer = workspaceWindow()
  const other = "ses_peer"
  page.engine.report(peer, { ...page.visible, sessionID: other })
  const { tab } = await page.engine.browse(other, "open_address", { url: "https://journal.example/second" })
  const second = nativeZoom(page.engine.web.pages.contents(other, tab), shared)
  await settle(() => !pushed(peer).at(-1)?.web.tabs[0]?.loading)
  const zoom = (direction: string) => page.engine.browse(page.session, "zoom", { tab: page.tab, direction })
  const percent = (window: FakeWindow) => pushed(window).at(-1)?.web.tabs[0]?.zoom
  await page.engine.act(page.session, "take_over")
  expect(percent(page.window)).toBe(110)
  expect(first.getZoomMode()).toBe("default")
  shared.set("https://journal.example", 1.25)
  second.emit("zoom-changed", {}, "in")
  await settle(() => percent(page.window) === 125)
  expect(percent(page.window)).toBe(125)
  expect(percent(peer)).toBe(125)
  expect(await zoom("in")).toEqual({ tab: page.tab })
  expect(first.getZoomMode()).toBe("isolated")
  expect(percent(page.window)).toBe(150)
  expect(percent(page.other)).toBe(150)
  expect(second.getZoomFactor()).toBe(1.25)
  expect(workspace.getZoomMode()).toBe("default")
  for (let step = 0; step < 5; step++) await zoom("in")
  expect(percent(page.window)).toBe(200)
  for (let step = 0; step < 15; step++) await zoom("out")
  expect(percent(page.window)).toBe(50)
  await zoom("reset")
  expect(percent(page.window)).toBe(100)
  expect(second.getZoomFactor()).toBe(1.25)
  expect(page.engine.web.pages.list(page.session)[0]).not.toHaveProperty("zoom")
})

test("zoom refuses hidden, loading, blank, unowned, and unsupported pages without touching shared zoom", async () => {
  const page = await findWebsite()
  const zoom = (direction = "in") => page.engine.browse(page.session, "zoom", { tab: page.tab, direction })
  const unavailable = () => expect(zoom()).rejects.toThrow("current visible website")
  await unavailable()
  await page.engine.act(page.session, "take_over")
  await expect(zoom()).rejects.toThrow("unavailable")
  const first = nativeZoom(page.contents)
  await expect(zoom("200")).rejects.toThrow("in, out or reset")
  page.window.minimized = true
  await unavailable()
  page.window.minimized = false
  first.emit("did-start-navigation", { isMainFrame: true, url: first.url })
  await unavailable()
  first.emit("did-navigate", {}, first.url, 200)
  const url = first.url
  for (const invalid of ["about:blank", "file:///paper", "http://127.0.0.1/"]) {
    first.url = invalid
    await unavailable()
  }
  first.url = url
  const next = await page.engine.browse(page.session, "new_tab")
  await unavailable()
  await expect(page.engine.browse(page.session, "zoom", { tab: next.tab, direction: "in" })).rejects.toThrow()
  await page.engine.browse(page.session, "switch_tab", { tab: page.tab })
  first.setZoomMode = () => {}
  await expect(zoom()).rejects.toThrow("unavailable")
  expect(first.getZoomMode()).toBe("default")
  expect(first.getZoomFactor()).toBe(1)
  page.engine.report(page.other, { ...page.visible, visible: false })
  page.engine.report(page.window, { ...page.visible, occluded: true })
  await unavailable()
})

test("hand-back verifies normal scale on every adjusted tab before admitting agent input", async () => {
  const page = await findWebsite()
  await page.engine.act(page.session, "take_over")
  const first = nativeZoom(page.contents)
  const zoom = (tab: string) => page.engine.browse(page.session, "zoom", { tab, direction: "in" })
  await zoom(page.tab)
  expect(first.getZoomFactor()).toBe(1.1)
  const { tab } = await page.engine.browse(page.session, "open_address", { url: "https://second.example/paper" })
  const second = nativeZoom(page.engine.web.pages.contents(page.session, tab))
  await settle(() => !pushed(page.window).at(-1)?.web.tabs[1]?.loading)
  await zoom(tab)
  expect(second.getZoomFactor()).toBe(1.1)
  const reset = second.setZoomFactor
  second.setZoomFactor = () => {}
  await expect(page.engine.act(page.session, "hand_back")).rejects.toThrow("before returning control")
  expect(pushed(page.window).at(-1)?.control).toBe("person")
  expect(
    pushed(page.window)
      .at(-1)
      ?.web.tabs.map((item: { zoom: number }) => item.zoom),
  ).toEqual([100, 110])
  second.setZoomFactor = reset
  await page.engine.act(page.session, "hand_back")
  expect(first.getZoomFactor()).toBe(1)
  expect(second.getZoomFactor()).toBe(1)
  expect(pushed(page.window).at(-1)?.control).toBe("agent")
  expect(
    pushed(page.window)
      .at(-1)
      ?.web.tabs.map((item: { zoom: number }) => item.zoom),
  ).toEqual([100, 100])
  await expect(zoom(tab)).rejects.toThrow("current visible website")
})

test("a zoomed tab keeps its isolated scale across navigation and can be closed before hand-back", async () => {
  const page = await findWebsite()
  const shared = new Map([["https://second.example", 1.5]])
  const first = nativeZoom(page.contents, shared)
  await page.engine.act(page.session, "take_over")
  await page.engine.browse(page.session, "zoom", { tab: page.tab, direction: "out" })
  first.url = "https://second.example/another"
  first.emit("did-navigate", {}, first.url, 200)
  expect(pushed(page.window).at(-1)?.web.tabs[0]?.zoom).toBe(90)
  expect(shared.get("https://second.example")).toBe(1.5)
  await page.engine.browse(page.session, "close_tab", { tab: page.tab })
  await page.engine.act(page.session, "hand_back")
  expect(pushed(page.window).at(-1)?.control).toBe("agent")
  expect(pushed(page.window).at(-1)?.web.tabs).toEqual([])
})

for (const platform of ["darwin", "win32"]) {
  test(platform + " without a descriptor helper opens sites but refuses local files and transfers", async () => {
    Object.defineProperty(process, "platform", { value: platform })
    delete process.env.OPENSCIENCE_VISUAL_ENGINE
    const started = await start()
    expect(started.mode).toBe("web")
    const engine = started.engine
    const window = workspaceWindow()
    const id = "ses_native"
    engine.report(window, { sessionID: id, rect: RECT, visible: true, occluded: false })
    const opened = await browser(started, id, "browser_open", { url: "https://journal.example/paper" })
    expect(opened.status).toBe(200)
    const tab = engine.web.pages.list(id)[0].id
    const contents = engine.web.pages.contents(id, tab)
    expect(pushed(window).at(-1).view).toBe("web")
    for (const action of ["open", "figure", "visual_link", "browser_upload", "browser_download"]) {
      expect((await browser(started, id, action, { file: path.join(userData, "file.html") })).status).toBe(400)
    }
    await engine.act(id, "take_over")
    expect((await browser(started, id, "open", { file: "index.html" })).status).toBe(400)
    await expect(engine.open(id, userData, path.join(userData, "test.html"))).rejects.toThrow("websites only")
    await expect(engine.exportAs(id, "capture")).rejects.toThrow("unavailable")
    let cancelled = false
    engine.web.gate.download(
      {
        cancel() {
          cancelled = true
        },
      },
      contents,
    )
    expect(cancelled).toBe(true)
    expect(pushed(window).at(-1).download).toMatchObject({ ok: false, tab })
    expect(await fs.readdir(path.join(userData, "web-downloads"))).toEqual([])
    await engine.browse(id, "navigate", { tab, url: "two words" })
    expect(contents.getURL()).toBe("https://www.google.com/search?q=two+words")
    await engine.browse(id, "close_tab", { tab })
    expect(engine.web.pages.list(id)).toHaveLength(0)
  })
  test(platform + " refuses the browser with an inactive sandbox", async () => {
    Object.defineProperty(process, "platform", { value: platform })
    switches.add("no-sandbox")
    expect(await start()).toBeUndefined()
    switches.clear()
    process.env.ELECTRON_DISABLE_SANDBOX = ""
    expect(await start()).toBeUndefined()
    expect(windows).toHaveLength(0)
  })
}

test("only explicit project bookmarks travel between chats, without opening tabs or authorizing a site", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const projectID = "prj_" + "a".repeat(32)
  const otherID = "prj_" + "b".repeat(32)
  const pane = (sessionID: string, projectID: string) => {
    const window = workspaceWindow()
    engine.report(window, { sessionID, projectID, rect: RECT, visible: true, occluded: false })
    return () => pushed(window).at(-1)?.web
  }
  const left = pane("ses_a", projectID)
  const right = pane("ses_b", projectID)
  const other = pane("ses_c", otherID)
  const legacy = pane("ses_d", "global")
  const url = "https://arxiv.org/abs/2401.00001"
  const { tab } = await engine.browse("ses_a", "open_address", { url })
  await settle(() => left()?.tabs[0]?.saveable)
  const args = { projectID, tab, url, group: "  Analysis " }
  await expect(engine.browse("ses_a", "save_bookmark", { ...args, url: url + "0" })).rejects.toThrow("changed")
  await expect(engine.browse("ses_a", "save_bookmark", { ...args, projectID: otherID })).rejects.toThrow(
    "original project",
  )
  engine.web.signedIn.add("login.arxiv.org")
  await expect(engine.browse("ses_a", "save_bookmark", args)).rejects.toThrow("changed")
  engine.web.signedIn.clear()
  await engine.browse("ses_a", "save_page", { tab, url })
  expect(right().saved).toEqual([])
  expect(right().library.bookmarks).toEqual([])
  await engine.browse("ses_a", "save_bookmark", args)
  await engine.browse("ses_a", "save_bookmark", args)
  expect(left().library.bookmarks).toEqual([{ url, group: "Analysis" }])
  expect(right().library.bookmarks).toEqual(left().library.bookmarks)
  expect(other().library.bookmarks).toEqual([])
  expect(legacy().library.projectID).toBeUndefined()
  expect(engine.web.pages.list("ses_b")).toEqual([])
  expect(engine.web.personSites.of("ses_b")).toEqual([])
  await expect(engine.browse("ses_c", "reopen_bookmark", { projectID, url })).rejects.toThrow("original project")
  engine.forget("ses_a")
  expect(right().library.bookmarks).toEqual([{ url, group: "Analysis" }])
  engine.web.signedIn.add("login.arxiv.org")
  await expect(engine.browse("ses_b", "reopen_bookmark", { projectID, url })).rejects.toThrow("sign-ins")
  engine.web.signedIn.clear()
  await engine.browse("ses_b", "reopen_bookmark", { projectID, url })
  await settle(() => right().tabs[0]?.url === url)
  await engine.browse("ses_b", "remove_bookmark", { projectID, url })
  expect(right().library.bookmarks).toEqual([])
  expect(left().library.bookmarks).toEqual([])
})

test("safe tab sets require matching addresses, reopen on demand and cannot evict live tabs", async () => {
  Object.defineProperty(process, "platform", { value: "linux" })
  const engine = (await start()).engine
  const session = "ses_tabs"
  const window = workspaceWindow()
  engine.report(window, { sessionID: session, rect: RECT, visible: true, occluded: false })
  const state = () => pushed(window).at(-1)?.web
  const urls = ["https://arxiv.org/abs/2401.00001", "https://journal.example/article"]
  const unsafe = "https://journal.example/search?q=private"
  for (const url of [...urls, unsafe]) {
    await engine.browse(session, "open_address", { url })
    await settle(() => state().tabs.at(-1)?.url === url && !state().tabs.at(-1)?.loading)
  }
  expect(state().library.tabs).toEqual([])
  await expect(engine.browse(session, "save_tabs", { urls: [...urls, unsafe], previous: [] })).rejects.toThrow(
    "changed",
  )
  await engine.browse(session, "save_tabs", { urls, previous: [] })
  expect(state().library.tabs).toEqual(urls)
  await expect(engine.browse(session, "clear_tabs", { urls: [] })).rejects.toThrow("changed")
  const close = async () => engine.browse(session, "close_tab", { tab: state().tabs.at(-1).id })
  await close()
  expect(state().library.recent).toBeUndefined()
  await close()
  expect(state().library.recent).toBe(urls[1])
  await expect(engine.browse(session, "reopen_closed", { url: urls[0] })).rejects.toThrow("changed")
  await engine.browse(session, "reopen_closed", { url: urls[1] })
  await settle(() => state().tabs.at(-1)?.saveable)
  expect(state().library.recent).toBeUndefined()
  expect(state().tabs.map((item: { url: string }) => item.url)).toEqual(urls)
  await close()
  await close()
  expect(state().tabs).toEqual([])
  await expect(engine.browse("other", "restore_tabs", { urls })).rejects.toThrow("changed")
  engine.web.signedIn.add("journal.example")
  await expect(engine.browse(session, "restore_tabs", { urls })).rejects.toThrow("sign-ins")
  expect(state().tabs).toEqual([])
  engine.web.signedIn.clear()
  for (let i = 0; i < 5; i++) await engine.browse(session, "new_tab")
  await expect(engine.browse(session, "restore_tabs", { urls })).rejects.toThrow("Close a tab")
  expect(state().tabs).toHaveLength(5)
  await close()
  await engine.browse(session, "restore_tabs", { urls })
  await settle(() => state().tabs.at(-1)?.url === urls[1])
  expect(state().tabs).toHaveLength(6)
  await engine.browse(session, "restore_tabs", { urls })
  expect(state().tabs).toHaveLength(6)
  await close()
  await engine.signOut()
  expect(state().library.tabs).toEqual([])
  expect(state().library.recent).toBeUndefined()
})

test("project excerpts require a visible owner, desktop selection and approved native preview", async () => {
  const page = await findWebsite()
  const projectID = "prj_" + "1".repeat(32)
  const url = page.contents.getURL()
  const menu = (overrides: Record<string, unknown> = {}) => {
    selectionMenu = []
    page.contents.emit(
      "context-menu",
      {},
      {
        selectionText: "Review\nthis passage",
        pageURL: url,
        frame: page.contents.mainFrame,
        isEditable: false,
        formControlType: "none",
        ...overrides,
      },
    )
    return selectionMenu.find((item) => item.label === "Save excerpt to project…")
  }
  const bookmarks = () => pushed(page.window).at(-1)?.web.library.bookmarks
  for (const window of [page.window, page.other]) page.engine.report(window, { ...page.visible, projectID })
  expect(menu()).toBeUndefined()
  await page.engine.act(page.session, "take_over")
  expect(menu({ isEditable: true })).toBeUndefined()
  expect(menu({ frame: {} })).toBeUndefined()
  expect(menu({ formControlType: "input-password" })).toBeUndefined()
  expect(menu({ pageURL: url + "?secret=1" })).toBeUndefined()
  expect(menu({ selectionText: "x".repeat(401) })?.enabled).toBe(false)
  const choice = menu()
  expect(choice?.enabled).toBe(true)
  expect(previews).toHaveLength(0)
  await choice?.click?.()
  expect(previews.at(-1)?.window).toBe(page.window)
  expect(previews.at(-1)?.options).toMatchObject({ cancelId: 0, defaultId: 0 })
  expect(previews.at(-1)?.options.detail).toContain("Review this passage")
  expect(previews.at(-1)?.options.detail).toContain(url)
  expect(bookmarks()).toEqual([])
  responses.push(() => {
    page.engine.web.signedIn.add("journal.example")
    return 1
  })
  await menu()?.click?.()
  expect(bookmarks()).toEqual([])
  expect(menu()).toBeUndefined()
  page.engine.web.signedIn.clear()
  await page.engine.browse(page.session, "save_bookmark", {
    tab: page.tab,
    url,
    group: "Methods",
    projectID,
    excerpt: "Injected via IPC",
  })
  expect(bookmarks()).toEqual([{ url, group: "Methods" }])
  responses.push(() => 1)
  await menu()?.click?.()
  expect(bookmarks()).toEqual([{ url, group: "Methods", excerpt: "Review this passage" }])
  expect(pushed(page.window).some((state) => state.quote)).toBe(false)
  responses.push(() => 1)
  await menu({ selectionText: "Replacement" })?.click?.()
  expect(previews.at(-1)?.options.message).toContain("Replace")
  expect(bookmarks()).toEqual([{ url, group: "Methods", excerpt: "Replacement" }])
})
