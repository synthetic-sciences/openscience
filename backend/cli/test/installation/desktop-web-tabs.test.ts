import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { createParking } from "../../../../frontend/desktop/src/visual/parking.mjs"
import { LOAD_TIMEOUT_CODE, NOT_OPENED_PAGE } from "../../../../frontend/desktop/src/visual/policy.mjs"
import { createWebPages } from "../../../../frontend/desktop/src/visual/web-pages.mjs"
import { MAX_WEB_TABS, WEB_IDLE_MS, createTabPolicy } from "../../../../frontend/desktop/src/visual/web-tabs.mjs"

// web-pages.mjs takes Electron's classes as an injected dependency; these fakes
// stand in for them. Real Electron behaviour is proven in the smoke (Task 18).

const webSession = { name: "web partition" }
const otherSession = { name: "workspace" }

class FakeContents extends EventEmitter {
  session: unknown
  url = ""
  title = ""
  closed = false
  stopped = false
  rtcPolicy: string | undefined
  openHandler: ((details: any) => any) | undefined
  loads: string[] = []
  /** What loadURL does: by default it commits with a 200 and resolves. */
  onLoad: (url: string) => Promise<void> = async (url) => {
    this.url = url
    this.title = `Title of ${url}`
    this.emit("did-navigate", {}, url, 200, "OK")
  }
  constructor(session: unknown = webSession) {
    super()
    this.session = session
    const hold = holdNextLoad
    holdNextLoad = undefined
    if (hold) {
      const commit = this.onLoad
      this.onLoad = async (url) => {
        await hold
        await commit(url)
      }
    }
  }
  /** As Electron's, unique per contents. */
  id = ++contentsIds
  /** As Electron: loading from loadURL until its load settles, with did-start-loading and did-stop-loading. */
  loading = 0
  loadURL(url: string) {
    this.loads.push(url)
    this.loading++
    this.emit("did-start-loading")
    const settle = () => {
      this.loading--
      if (this.loading === 0) this.emit("did-stop-loading")
    }
    const load = this.onLoad(url)
    load.then(settle, settle)
    return load
  }
  isLoading() {
    return this.loading > 0
  }
  getURL() {
    return this.url
  }
  getTitle() {
    return this.title
  }
  stop() {
    this.stopped = true
  }
  isDestroyed() {
    return this.closed
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.emit("destroyed")
  }
  setWindowOpenHandler(handler: (details: any) => any) {
    this.openHandler = handler
  }
  /** Off while the tab is in a window (see keepShown in parking.mjs). */
  throttling: boolean[] = []
  setBackgroundThrottling(allowed: boolean) {
    this.throttling.push(allowed)
  }
  setWebRTCIPHandlingPolicy(policy: string) {
    this.rtcPolicy = policy
  }
}

let contentsIds = 0

/** When set, the next FakeContents made waits on it before its first load commits. */
let holdNextLoad: Promise<void> | undefined

let views: FakeView[] = []
class FakeView {
  #contents: FakeContents
  #dropped = false
  bounds: unknown
  constructor(public options: any) {
    this.#contents = options.webContents ?? new FakeContents(options.webPreferences?.session)
    // As Electron's WebContentsView does (measured, smoke [w7]): once its
    // contents are destroyed the view no longer returns them, already when the
    // contents' own "destroyed" listeners run.
    this.#contents.prependListener("destroyed", () => (this.#dropped = true))
    views.push(this)
  }
  get webContents(): FakeContents {
    return (this.#dropped ? undefined : this.#contents) as FakeContents
  }
  setBounds(bounds: unknown) {
    this.bounds = bounds
  }
}

class FakePlainView {
  bounds: unknown
  background: string | undefined
  setBounds(bounds: unknown) {
    this.bounds = bounds
  }
  setBackgroundColor(color: string) {
    this.background = color
  }
}

class FakeWindow extends EventEmitter {
  children: unknown[] = []
  destroyed = false
  visible: boolean
  minimized = false
  contentView = {
    addChildView: (view: unknown) => {
      this.children = [...this.children.filter((child) => child !== view), view]
    },
    removeChildView: (view: unknown) => {
      this.children = this.children.filter((child) => child !== view)
    },
  }
  constructor(visible = true) {
    super()
    this.visible = visible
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
  getContentSize() {
    return [1000, 700]
  }
  getBackgroundColor() {
    return "#123456"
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

function clock() {
  let t = 1_000_000
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

const RECT = { x: 10, y: 20, width: 640, height: 480 }

let running: { stop(): void }[] = []
afterEach(() => {
  for (const pages of running) pages.stop()
  running = []
  views = []
})

// A public name, so only the sidecar check refuses it (loopback is refused anyway).
const SIDECAR = "http://sidecar.example.net:4096"

function setup(
  options: {
    refused?: (contents: unknown) => string | undefined
    now?: () => number
    app?: EventEmitter
    parking?: (id: string) => any
    loadMs?: number
    max?: number
    onContents?: (sessionID: string, tabId: string, contents: unknown) => void
  } = {},
) {
  const c = clock()
  const now = options.now ?? c.now
  const app = options.app ?? new EventEmitter()
  const hostWindow = new FakeWindow(false)
  const adopted: [string, unknown, unknown][] = []
  const rebuilt: [string, unknown, unknown][] = []
  const changes: string[] = []
  const pages = createWebPages({
    web: { session: webSession },
    policy: createTabPolicy({ now, max: options.max }),
    sidecar: () => SIDECAR,
    onChange: (sessionID: string) => changes.push(sessionID),
    hostWindow,
    parking: options.parking,
    onAdopt: (sessionID: string, opener: unknown, popup: unknown) => adopted.push([sessionID, opener, popup]),
    onRebuild: (sessionID: string, before: unknown, after: unknown) => rebuilt.push([sessionID, before, after]),
    electron: { WebContentsView: FakeView, View: FakePlainView, app },
    loadMs: options.loadMs,
    refused: options.refused,
    onContents: options.onContents,
  })
  running.push(pages)
  return { pages, clock: c, app, hostWindow, adopted, rebuilt, changes }
}

const contentsOf = (pages: any, sessionID: string, tabId: string) => pages.contents(sessionID, tabId) as FakeContents

/** Fires the opener's window-open handler and Electron's createWindow, as a `window.open` does. */
function popUp(opener: FakeContents, url = "https://idp.example.org/login") {
  const answer = opener.openHandler!({ url, features: "", disposition: "foreground-tab" })
  expect(answer.action).toBe("allow")
  // Electron makes the pop-up's contents with the answer's preferences.
  const popup = new FakeContents()
  const created = answer.createWindow({
    webContents: popup,
    webPreferences: answer.overrideBrowserWindowOptions?.webPreferences,
  })
  return { popup, created, answer }
}

// --- The tab policy (pure) ---------------------------------------------------

test("the limits are 6 website tabs per conversation and 15 minutes idle", () => {
  expect(MAX_WEB_TABS).toBe(6)
  expect(WEB_IDLE_MS).toBe(15 * 60_000)
})

test("the tab policy admits up to six tabs, then names the least recently used one not on screen", () => {
  const c = clock()
  const policy = createTabPolicy({ now: c.now })
  for (const id of ["w1", "w2", "w3", "w4", "w5", "w6"]) {
    expect(policy.admit("s")).toEqual({})
    policy.touch("s", id, { onScreen: id === "w1" })
    c.advance(1)
  }
  // w1 is the oldest but on screen; w2 is next.
  expect(policy.admit("s")).toEqual({ evict: "w2" })
  policy.touch("s", "w2", { onScreen: false })
  expect(policy.admit("s")).toEqual({ evict: "w3" })
  policy.remove("s", "w3")
  expect(policy.admit("s")).toEqual({})
})

test("the tab policy reports an idle off-screen tab once for unloading, and again only after it is used", () => {
  const c = clock()
  const policy = createTabPolicy({ now: c.now })
  policy.touch("s", "w1", { onScreen: false })
  policy.touch("s", "w2", { onScreen: true })
  policy.touch("t", "w1", { onScreen: false })
  c.advance(WEB_IDLE_MS - 1)
  expect(policy.unloads()).toEqual([])
  c.advance(1)
  expect(policy.unloads()).toEqual([
    { sessionID: "s", tabId: "w1" },
    { sessionID: "t", tabId: "w1" },
  ])
  expect(policy.unloads()).toEqual([])
  policy.touch("s", "w1", { onScreen: false })
  c.advance(WEB_IDLE_MS)
  expect(policy.unloads()).toEqual([{ sessionID: "s", tabId: "w1" }])
})

test("an unloaded tab still counts toward the six", () => {
  const c = clock()
  const policy = createTabPolicy({ now: c.now })
  for (const id of ["w1", "w2", "w3", "w4", "w5", "w6"]) policy.touch("s", id, { onScreen: false })
  c.advance(WEB_IDLE_MS)
  expect(policy.unloads()).toHaveLength(6)
  expect(policy.admit("s")).toEqual({ evict: "w1" })
})

// --- Website tabs ------------------------------------------------------------

test("warming the first website view loads only about:blank and installs the guards before browsing", async () => {
  const attached: string[] = []
  const { pages, changes } = setup({ onContents: (sessionID, tab) => attached.push(sessionID + ":" + tab) })
  await pages.warm()
  pages.warm()
  expect(views).toHaveLength(1)
  const first = views[0]
  const contents = first.webContents
  expect(first.options.webPreferences).toMatchObject({ sandbox: true, nodeIntegration: false, session: webSession })
  expect(contents.loads).toEqual(["about:blank"])
  expect(contents.openHandler!({ url: "https://example.org" }).action).toBe("deny")
  expect(pages.sessions()).toEqual([])
  expect(changes).toEqual([])
  expect(attached).toEqual([])

  const { tabId } = pages.open("s")
  expect(contentsOf(pages, "s", tabId)).toBe(contents)
  expect(attached).toEqual(["s:w1"])
  expect(contents.rtcPolicy).toBe("disable_non_proxied_udp")
  expect(contents.openHandler!({ url: "http://localhost" }).action).toBe("deny")
  await pages.load("s", tabId, "https://example.org/")
  expect(contents.loads).toEqual(["about:blank", "https://example.org/"])
  pages.warm()
  expect(views).toHaveLength(1)
  const next = pages.open("t")
  expect(contentsOf(pages, "t", next.tabId)).not.toBe(contents)
})

test("a warmed tab removes just the initial blank entry and keeps the first website in Back history", async () => {
  const { pages } = setup()
  await pages.warm()
  const { tabId } = pages.open("s")
  const contents = contentsOf(pages, "s", tabId)
  const entries = [...contents.loads]
  const history = {
    canGoBack: () => entries.length > 1,
    getEntryAtIndex: (index: number) => ({ url: entries[index] }),
    removeEntryAtIndex: (index: number) => entries.splice(index, 1),
  }
  Object.assign(contents, { navigationHistory: history })
  const commit = contents.onLoad
  contents.onLoad = (url) => {
    entries.push(url)
    return commit(url)
  }
  await pages.load("s", tabId, "https://example.org/first")
  expect(history.canGoBack()).toBe(false)
  await pages.load("s", tabId, "https://example.org/next")
  expect(entries).toEqual(["https://example.org/first", "https://example.org/next"])
})

test("history with only back and forward capability still publishes the first website", async () => {
  const { pages } = setup()
  await pages.warm()
  const { tabId } = pages.open("s")
  Object.assign(contentsOf(pages, "s", tabId), {
    navigationHistory: { canGoBack: () => true, canGoForward: () => false },
  })
  await pages.load("s", tabId, "https://example.org/")
  expect(pages.list("s")[0]?.url).toBe("https://example.org/")
})

test("an immediate navigation never waits for or reuses a still-loading warm-up document", async () => {
  const { pages } = setup()
  const pending = Promise.withResolvers<void>()
  holdNextLoad = pending.promise
  const warming = pages.warm()
  const spare = views[0].webContents
  const { tabId } = pages.open("s")
  const contents = contentsOf(pages, "s", tabId)
  expect(contents).not.toBe(spare)
  expect(spare.isDestroyed()).toBe(true)
  await pages.load("s", tabId, "https://example.org/")
  pending.resolve()
  await warming
  expect(contents.loads).toEqual(["https://example.org/"])
})

test("unused website views expire on the idle sweep or shutdown and destroyed views are never reused", () => {
  const { pages } = setup()
  pages.warm()
  views[0].webContents.close()
  pages.warm()
  const spare = views[1].webContents
  pages.sweep()
  expect(spare.isDestroyed()).toBe(true)
  pages.warm()
  const last = views[2].webContents
  pages.stop()
  expect(last.isDestroyed()).toBe(true)
})

test("a seventh tab in one conversation evicts its least recently used off-screen tab", () => {
  const { pages, clock: c } = setup()
  const window = new FakeWindow()
  const ids: string[] = []
  for (let i = 0; i < 6; i++) {
    const opened = pages.open("s")
    expect(opened.closed).toBeUndefined()
    ids.push(opened.tabId)
    c.advance(1)
  }
  expect(ids).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"])
  // w1 is on screen, so w2 is the least recently used tab not on screen.
  pages.attach("s", "w1", window, RECT)
  c.advance(1)
  const w2 = contentsOf(pages, "s", "w2")
  const seventh = pages.open("s")
  expect(seventh).toEqual({ tabId: "w7", closed: "w2" })
  expect(w2.closed).toBe(true)
  expect(pages.list("s").map((tab: any) => tab.id)).toEqual(["w1", "w3", "w4", "w5", "w6", "w7"])
  expect(pages.contents("s", "w2")).toBeUndefined()
  // Ids are never reused within a conversation.
  expect(pages.open("s").tabId).toBe("w8")
})

test("tabs of two conversations are counted separately", () => {
  const { pages, clock: c } = setup()
  for (let i = 0; i < 6; i++) {
    expect(pages.open("a").closed).toBeUndefined()
    c.advance(1)
  }
  for (let i = 0; i < 6; i++) {
    const opened = pages.open("b")
    expect(opened.closed).toBeUndefined()
    c.advance(1)
  }
  // Tab ids are per conversation.
  expect(pages.list("b").map((tab: any) => tab.id)).toEqual(["w1", "w2", "w3", "w4", "w5", "w6"])
  // A seventh in b closes b's oldest, never a's (which are older still).
  expect(pages.open("b")).toEqual({ tabId: "w7", closed: "w1" })
  expect(pages.list("a")).toHaveLength(6)
  expect(contentsOf(pages, "a", "w1").closed).toBe(false)
  // Forgetting one conversation leaves the other's tabs.
  pages.forget("b")
  expect(pages.list("b")).toEqual([])
  expect(pages.list("a")).toHaveLength(6)
  expect(pages.open("a")).toEqual({ tabId: "w7", closed: "w1" })
})

test("an idle off-screen tab unloads after 15 minutes; an on-screen one does not", async () => {
  const { pages, clock: c } = setup()
  const window = new FakeWindow()
  const off = pages.open("s").tabId
  const on = pages.open("s").tabId
  expect(await pages.load("s", off, "https://example.org/paper")).toEqual({
    url: "https://example.org/paper",
    title: "Title of https://example.org/paper",
    status: 200,
  })
  await pages.load("s", on, "https://example.org/other")
  pages.attach("s", on, window, RECT)
  const offContents = contentsOf(pages, "s", off)

  c.advance(WEB_IDLE_MS - 1)
  pages.sweep()
  expect(pages.list("s").map((tab: any) => tab.loaded)).toEqual([true, true])
  c.advance(1)
  pages.sweep()
  expect(offContents.closed).toBe(true)
  expect(pages.contents("s", off)).toBeUndefined()
  expect(pages.list("s")).toEqual([
    {
      id: off,
      url: "https://example.org/paper",
      title: "Title of https://example.org/paper",
      loaded: false,
      signedIn: false,
    },
    {
      id: on,
      url: "https://example.org/other",
      title: "Title of https://example.org/other",
      loaded: true,
      signedIn: false,
    },
  ])

  // Driven again, it reloads its address before the agent's work runs.
  const seen = await pages.withRendering("s", off, async (view: FakeView) => view.webContents.getURL())
  expect(seen).toBe("https://example.org/paper")
  expect(pages.list("s")[0].loaded).toBe(true)
  expect(contentsOf(pages, "s", off)).not.toBe(offContents)
})

test("an unloaded tab reloads when it is shown, and onRebuild names its old and new contents", async () => {
  const { pages, clock: c, rebuilt } = setup()
  const tab = pages.open("s").tabId
  await pages.load("s", tab, "https://example.org/a")
  const before = contentsOf(pages, "s", tab)
  c.advance(WEB_IDLE_MS)
  pages.sweep()
  expect(pages.list("s")[0].loaded).toBe(false)
  const window = new FakeWindow()
  pages.attach("s", tab, window, RECT)
  const contents = contentsOf(pages, "s", tab)
  expect(contents.loads).toEqual(["https://example.org/a"])
  expect(pages.isAttached("s", tab)).toBe(true)
  expect(window.children).toContain(views.find((view) => view.webContents === contents))
  // What was known about the old page (the gate's marks) can follow it to the new one.
  expect(rebuilt).toEqual([["s", before, contents]])
})

test("adopting a pop-up reports the opener to onAdopt and counts it as a tab of the same conversation", () => {
  const { pages, adopted, clock: c } = setup()
  const first = pages.open("s").tabId
  const opener = contentsOf(pages, "s", first)
  for (let i = 0; i < 5; i++) {
    c.advance(1)
    pages.open("s")
  }
  pages.open("other")
  c.advance(1)
  const { popup, created } = popUp(opener)
  // createWindow hands Electron the adopted contents itself.
  expect(created).toBe(popup)
  expect(adopted).toEqual([["s", opener, popup]])
  // The seventh tab of "s": the opener just used counts as recent, so w2 closes.
  const ids = pages.list("s").map((tab: any) => tab.id)
  expect(ids).toEqual(["w1", "w3", "w4", "w5", "w6", "w7"])
  expect(contentsOf(pages, "s", "w7")).toBe(popup)
  expect(pages.list("other")).toHaveLength(1)
  // The view only hosts the contents Electron made; it gives no preferences of its own.
  const view = views.find((v) => v.webContents === popup)!
  expect(view.options).toEqual({ webContents: popup })
  // A pop-up's own pop-up is adopted too, with the pop-up as its opener.
  const nested = popUp(popup)
  expect(adopted[1]).toEqual(["s", popup, nested.popup])
})

test("adopt() returns the new tab and any tab it closed", () => {
  const { pages, adopted } = setup()
  const opener = pages.open("s").tabId
  const popup = new FakeContents()
  const result = pages.adopt("s", popup, opener)
  expect(result).toEqual({ tabId: "w2" })
  expect(adopted).toEqual([["s", contentsOf(pages, "s", opener), popup]])
})

test("a pop-up that closes itself leaves the tab list", () => {
  const { pages, changes } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  const { popup } = popUp(opener)
  expect(pages.list("s")).toHaveLength(2)
  changes.length = 0
  popup.close()
  expect(pages.list("s").map((tab: any) => tab.id)).toEqual(["w1"])
  expect(pages.contents("s", "w2")).toBeUndefined()
  expect(changes).toContain("s")
  // Closing it again, or every tab, finds nothing left to break on.
  expect(() => pages.close("s", "w2")).not.toThrow()
  expect(() => pages.stop()).not.toThrow()
  expect(opener.closed).toBe(true)
})

test("a tab whose view already dropped its contents closes without throwing", async () => {
  const { pages } = setup()
  const { tabId } = pages.open("s")
  await pages.load("s", tabId, "https://example.org/")
  const contents = contentsOf(pages, "s", tabId)
  const view = views.find((v) => v.webContents === contents)!
  // The view no longer returns its contents before the tab heard they went.
  contents.closed = true
  Object.defineProperty(view, "webContents", { get: () => undefined })
  expect(() => pages.close("s", tabId)).not.toThrow()
  expect(pages.list("s")).toEqual([])
})

test("website tabs get the sandboxed preferences, the web session and no preload", () => {
  const { pages } = setup()
  pages.open("s")
  expect(views).toHaveLength(1)
  expect(views[0].options.webPreferences).toEqual({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    plugins: false,
    spellcheck: false,
    focusOnNavigation: false,
    session: webSession,
  })
})

test("every website webContents, pop-ups included, disables non-proxied UDP for WebRTC", () => {
  const { pages } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  expect(opener.rtcPolicy).toBe("disable_non_proxied_udp")
  const { popup } = popUp(opener)
  expect(popup.rtcPolicy).toBe("disable_non_proxied_udp")
})

test("every website webContents, pop-ups included, picks no Bluetooth device", () => {
  const { pages } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  const { popup } = popUp(opener)
  for (const contents of [opener, popup]) {
    let prevented = false
    const picked: unknown[] = []
    contents.emit(
      "select-bluetooth-device",
      { preventDefault: () => (prevented = true) },
      [{ deviceId: "AA:BB", deviceName: "Headset" }],
      (id: unknown) => picked.push(id),
    )
    expect(prevented).toBe(true)
    expect(picked).toEqual([""])
  }
})

test("a client certificate is never chosen for a website tab; other webContents keep Electron's handling", () => {
  const app = new EventEmitter()
  const { pages } = setup({ app })
  // Installed once per app, however many hosts are made.
  setup({ app })
  expect(app.listenerCount("select-client-certificate")).toBe(1)

  const tab = contentsOf(pages, "s", pages.open("s").tabId)
  let prevented = false
  const chosen: unknown[][] = []
  app.emit(
    "select-client-certificate",
    { preventDefault: () => (prevented = true) },
    tab,
    "https://example.org/",
    [{ subjectName: "me" }],
    (...args: unknown[]) => chosen.push(args),
  )
  expect(prevented).toBe(true)
  expect(chosen).toEqual([[]])

  prevented = false
  chosen.length = 0
  app.emit(
    "select-client-certificate",
    { preventDefault: () => (prevented = true) },
    new FakeContents(otherSession),
    "https://example.org/",
    [{ subjectName: "me" }],
    (...args: unknown[]) => chosen.push(args),
  )
  expect(prevented).toBe(false)
  expect(chosen).toEqual([])
})

test("navigations to local schemes are stopped; about:srcdoc and about:blank frames are not", () => {
  const { pages } = setup()
  const contents = contentsOf(pages, "s", pages.open("s").tabId)
  const navigate = (event: string, url: string, isMainFrame: boolean) => {
    let prevented = false
    contents.emit(event, { url, isMainFrame, preventDefault: () => (prevented = true) })
    return prevented
  }
  for (const event of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
    expect(navigate(event, "file:///etc/passwd", true)).toBe(true)
    expect(navigate(event, "openscience-visual://0123456789abcdef0123456789abcdef/a.html", false)).toBe(true)
    expect(navigate(event, "chrome://gpu", true)).toBe(true)
    expect(navigate(event, "http://localhost:4096/", true)).toBe(true)
    expect(navigate(event, "https://example.org/", true)).toBe(false)
    expect(navigate(event, "about:srcdoc", false)).toBe(false)
    expect(navigate(event, "about:blank", false)).toBe(false)
    expect(navigate(event, "about:srcdoc", true)).toBe(true)
  }
})

test("a load reports the final address, title and HTTP status", async () => {
  const { pages } = setup()
  const tab = pages.open("s").tabId
  const contents = contentsOf(pages, "s", tab)
  contents.onLoad = async (url) => {
    // A redirect: the committed main-frame navigation is the one reported.
    contents.url = "https://example.org/final"
    contents.title = "Final"
    contents.emit("did-navigate", {}, "https://example.org/final", 404, "Not Found")
    void url
  }
  expect(await pages.load("s", tab, "https://example.org/start")).toEqual({
    url: "https://example.org/final",
    title: "Final",
    status: 404,
  })
  contents.onLoad = async (url) => {
    contents.url = url
  }
  expect((await pages.load("s", tab, "data:text/html,hi")).status).toBeUndefined()
})

test("a load that times out carries the code the executor recognises", async () => {
  const { pages } = setup({ loadMs: 20 })
  const tab = pages.open("s").tabId
  const contents = contentsOf(pages, "s", tab)
  contents.onLoad = () => new Promise(() => {})
  const timeout = pages.load("s", tab, "https://slow.example.org/")
  await expect(timeout).rejects.toMatchObject({ code: LOAD_TIMEOUT_CODE })
  expect(contents.stopped).toBe(true)
})

test("one tab of a conversation is attached at a time; detach takes it out of its window", () => {
  const { pages } = setup()
  const window = new FakeWindow()
  const a = pages.open("s").tabId
  const b = pages.open("s").tabId
  pages.attach("s", a, window, RECT)
  expect(pages.isAttached("s", a)).toBe(true)
  pages.attach("s", b, window, RECT)
  expect(pages.isAttached("s", a)).toBe(false)
  expect(pages.isAttached("s", b)).toBe(true)
  const viewB = views.find((view) => view.webContents === contentsOf(pages, "s", b))!
  expect(window.children).toEqual([viewB])
  expect(viewB.bounds).toEqual(RECT)
  pages.detach("s")
  expect(pages.isAttached("s", b)).toBe(false)
  expect(window.children).toEqual([])
})

test("a window closing under a tab detaches it and keeps the tab", () => {
  const { pages } = setup()
  const window = new FakeWindow()
  const tab = pages.open("s").tabId
  pages.attach("s", tab, window, RECT)
  window.destroy()
  expect(pages.isAttached("s", tab)).toBe(false)
  expect(pages.list("s")).toHaveLength(1)
  expect(contentsOf(pages, "s", tab).closed).toBe(false)
  // Out of every window, it may freeze again (see keepShown).
  expect(contentsOf(pages, "s", tab).throttling.at(-1)).toBe(true)
})

test("a tab rendering off screen is parked in a visible window, then taken back out", async () => {
  const parkingWindow = new FakeWindow()
  const { pages, hostWindow } = setup({ parking: () => parkingWindow })
  const tab = pages.open("s").tabId
  const view = views[0]
  await pages.withRendering("s", tab, async () => {
    expect(parkingWindow.children[0]).toBe(view)
    expect(parkingWindow.children[1]).toBeInstanceOf(FakePlainView)
    expect(hostWindow.visible).toBe(false)
  })
  expect(parkingWindow.children).toEqual([])
})

test("close() closes one tab; stop() closes them all", () => {
  const { pages } = setup()
  const a = pages.open("s").tabId
  const b = pages.open("t").tabId
  const ca = contentsOf(pages, "s", a)
  const cb = contentsOf(pages, "t", b)
  pages.close("s", a)
  expect(ca.closed).toBe(true)
  expect(pages.list("s")).toEqual([])
  pages.stop()
  expect(cb.closed).toBe(true)
})

// --- Parking shared by visual pages and website tabs -------------------------

test("the host window stays shown while either kind of page holds it", () => {
  const hostWindow = new FakeWindow(false)
  const visualPages = new Set<any>()
  const webTabs = new Set<any>()
  const visual = createParking({
    hostWindow,
    View: FakePlainView,
    pages: () => visualPages,
    current: (_id: string, page: unknown) => visualPages.has(page),
  })
  const web = createParking({
    hostWindow,
    View: FakePlainView,
    pages: () => webTabs,
    current: (_id: string, page: unknown) => webTabs.has(page),
  })
  const page = { view: new FakePlainView(), parent: undefined }
  const tab = { view: new FakePlainView(), parent: undefined }
  visualPages.add(page)
  webTabs.add(tab)
  // No visible window to park in: both go to the host window, which shows.
  visual.park("a", page)
  web.park("b", tab)
  expect(hostWindow.visible).toBe(true)
  expect(hostWindow.children).toEqual([page.view, tab.view])
  // The visual page leaving does not hide the host window under the tab.
  visual.place(page, undefined)
  expect(hostWindow.visible).toBe(true)
  web.place(tab, undefined)
  expect(hostWindow.visible).toBe(false)
  visual.dispose()
  web.dispose()
})

test("a pop-up's contents are made with the website-tab preferences, through the window-open answer", () => {
  const { pages } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  const { answer } = popUp(opener)
  // Electron ignores preferences given to a view around existing contents, so
  // they travel in the answer; the pop-up runs in its opener's session.
  expect(answer.overrideBrowserWindowOptions).toEqual({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      plugins: false,
      spellcheck: false,
      focusOnNavigation: false,
    },
  })
})

test("a pop-up to a refused address is denied up front; a blank one opens", () => {
  const { pages, adopted } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  for (const url of ["file:///etc/passwd", "http://localhost:3000/", `${SIDECAR}/session`, "chrome://gpu"]) {
    expect(opener.openHandler!({ url, features: "", disposition: "foreground-tab" })).toEqual({ action: "deny" })
  }
  for (const url of ["", "about:blank", "https://orcid.org/signin"]) {
    expect(opener.openHandler!({ url, features: "", disposition: "foreground-tab" }).action).toBe("allow")
  }
  expect(adopted).toEqual([])
  expect(pages.list("s")).toHaveLength(1)
})

test("navigations to the app's own server are stopped", () => {
  const { pages } = setup()
  const contents = contentsOf(pages, "s", pages.open("s").tabId)
  let prevented = false
  contents.emit("will-navigate", {
    url: `${SIDECAR}/file?path=/etc/passwd`,
    isMainFrame: true,
    preventDefault: () => (prevented = true),
  })
  expect(prevented).toBe(true)
})

test("tab ids are never reused in a conversation, even after it is forgotten", () => {
  const { pages } = setup()
  pages.open("s")
  pages.open("s")
  pages.open("s")
  pages.forget("s")
  expect(pages.open("s").tabId).toBe("w4")
  // A stale id addresses nothing.
  expect(pages.contents("s", "w3")).toBeUndefined()
  expect(pages.open("t").tabId).toBe("w1")
})

test("the change signal fires when a tab is added, evicted, closes itself, unloads, reloads or navigates", async () => {
  const { pages, changes, clock: c } = setup()
  pages.open("s")
  expect(changes).toEqual(["s"])
  for (let i = 0; i < 5; i++) pages.open("s")
  changes.length = 0
  // A seventh tab: one change for the eviction, one for the new tab.
  const seventh = pages.open("s")
  expect(seventh.closed).toBe("w1")
  expect(changes).toEqual(["s", "s"])
  changes.length = 0
  const first = seventh.tabId
  // A pop-up that closes itself.
  const opener = contentsOf(pages, "s", first)
  const { popup } = popUp(opener)
  changes.length = 0
  popup.close()
  expect(changes).toEqual(["s"])
  changes.length = 0
  // Navigating and a new title.
  await pages.load("s", first, "https://example.org/a")
  expect(changes.length).toBeGreaterThan(0)
  changes.length = 0
  opener.title = "New title"
  opener.emit("page-title-updated", {}, "New title")
  expect(changes).toEqual(["s"])
  expect(pages.list("s").find((tab: any) => tab.id === first)?.title).toBe("New title")
  // Unloading and reloading.
  changes.length = 0
  c.advance(WEB_IDLE_MS)
  pages.sweep()
  expect(changes.filter((id) => id === "s").length).toBeGreaterThan(0)
  changes.length = 0
  await pages.withRendering("s", first, async () => {})
  expect(changes.length).toBeGreaterThan(0)
  // Another conversation's tabs never signal this one.
  expect(changes.every((id) => id === "s")).toBe(true)
})

test("a reloading tab lists its last address until the new page commits", async () => {
  const { pages, clock: c } = setup()
  const tab = pages.open("s").tabId
  await pages.load("s", tab, "https://example.org/paper")
  c.advance(WEB_IDLE_MS)
  pages.sweep()
  let finish!: () => void
  holdNextLoad = new Promise<void>((resolve) => (finish = resolve))
  const window = new FakeWindow()
  pages.attach("s", tab, window, RECT)
  expect(pages.list("s")).toEqual([
    {
      id: tab,
      url: "https://example.org/paper",
      title: "Title of https://example.org/paper",
      loaded: false,
      signedIn: false,
    },
  ])
  finish()
  await Bun.sleep(0)
  expect(pages.list("s")[0]).toMatchObject({ url: "https://example.org/paper", loaded: true })
})

test("six is a hard limit: with every tab on screen, the least recently used one still goes", () => {
  const c = clock()
  const policy = createTabPolicy({ now: c.now })
  for (const id of ["w1", "w2", "w3", "w4", "w5", "w6"]) {
    policy.touch("s", id, { onScreen: true })
    c.advance(1)
  }
  expect(policy.admit("s")).toEqual({ evict: "w1" })
  policy.touch("s", "w1", { onScreen: true })
  expect(policy.admit("s")).toEqual({ evict: "w2" })
})

test("a pop-up never closes its opener to make room", () => {
  const c = clock()
  const policy = createTabPolicy({ now: c.now })
  // w1 is the only tab off screen, and the opener.
  policy.touch("s", "w1", { onScreen: false })
  for (const id of ["w2", "w3", "w4", "w5", "w6"]) {
    c.advance(1)
    policy.touch("s", id, { onScreen: true })
  }
  expect(policy.admit("s", "w1")).toEqual({ evict: "w2" })
  // Idle, the opener is still spared.
  c.advance(WEB_IDLE_MS)
  expect(policy.admit("s", "w1")).toEqual({ evict: "w2" })
  // The opener is the only tab: no room, so the pop-up is refused.
  const single = createTabPolicy({ now: c.now, max: 1 })
  single.touch("s", "w1", { onScreen: false })
  expect(single.admit("s", "w1")).toEqual({ refuse: true })
  expect(single.admit("s")).toEqual({ evict: "w1" })
})

test("a pop-up with no room that spares its opener is denied", () => {
  const { pages, adopted } = setup({ max: 1 })
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  expect(opener.openHandler!({ url: "https://idp.example.org/", features: "", disposition: "foreground-tab" })).toEqual(
    {
      action: "deny",
    },
  )
  expect(adopted).toEqual([])
  expect(opener.closed).toBe(false)
})

test("an open whose https upgrade fails loads the http address instead (the load the agent waits on), and keeps http", async () => {
  const { createUpgrades } = await import("../../../../frontend/desktop/src/visual/web-policy.mjs")
  const upgrades = createUpgrades()
  const pages = createWebPages({
    web: { session: webSession, upgrades },
    policy: createTabPolicy({ now: clock().now }),
    sidecar: () => SIDECAR,
    hostWindow: new FakeWindow(false),
    electron: { WebContentsView: FakeView, View: FakePlainView, app: new EventEmitter() },
  })
  running.push(pages)
  const { tabId } = pages.open("s1")
  // What the session's request hook does: http goes to https, which fails with a certificate error.
  const contents = contentsOf(pages, "s1", tabId)
  contents.onLoad = async (url: string) => {
    const to = upgrades.upgrade({ url, resourceType: "mainFrame", webContentsId: contents.id }) ?? url
    if (to.startsWith("https://")) {
      contents.emit("did-fail-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", to, true)
      throw Object.assign(new Error("ERR_CERT_AUTHORITY_INVALID"), { code: "ERR_CERT_AUTHORITY_INVALID" })
    }
    contents.url = to
    contents.emit("did-navigate", {}, to, 200, "OK")
  }
  const loaded = await pages.load("s1", tabId, "http://old.example/page")
  expect(loaded).toMatchObject({ url: "http://old.example/page", status: 200 })
  expect(contents.loads).toEqual(["http://old.example/page", "http://old.example/page"])
  expect(upgrades.insecure("http://old.example/page", contents.id)).toBe(true)

  // A stopped load is not a failure of https: no fallback, the error stands. As in Electron 44,
  // a navigation stopped before it commits emits only did-stop-loading.
  contents.onLoad = async (url: string) => {
    upgrades.upgrade({ url, resourceType: "mainFrame", webContentsId: contents.id })
    contents.emit("did-stop-loading")
    throw Object.assign(new Error("ERR_ABORTED"), { code: "ERR_ABORTED" })
  }
  await expect(pages.load("s1", tabId, "http://new.example/")).rejects.toThrow("ERR_ABORTED")
  expect(upgrades.insecure("http://new.example/", contents.id)).toBe(false)
})

test("an upgraded open with no https answer in time is stopped by its tab and falls back to http", async () => {
  const { createUpgrades } = await import("../../../../frontend/desktop/src/visual/web-policy.mjs")
  const upgrades = createUpgrades({ stallMs: 20 })
  const pages = createWebPages({
    web: { session: webSession, upgrades },
    policy: createTabPolicy({ now: clock().now }),
    sidecar: () => SIDECAR,
    hostWindow: new FakeWindow(false),
    electron: { WebContentsView: FakeView, View: FakePlainView, app: new EventEmitter() },
  })
  running.push(pages)
  const { tabId } = pages.open("s1")
  const contents = contentsOf(pages, "s1", tabId)
  const id = (contents as unknown as { id: number }).id
  // What the session's hooks do: http goes to https, which leaves the gate and gets no answer;
  // only the tab's stop ends it. As in Electron 44, a navigation stopped before it commits
  // emits no did-fail-load: loadURL rejects from did-stop-loading, as ERR_FAILED.
  let request = 0
  contents.onLoad = async (url: string) => {
    const details = { id: ++request, webContentsId: id, url, resourceType: "mainFrame" }
    const to = upgrades.upgrade(details) ?? url
    if (to.startsWith("https://")) {
      upgrades.sent({ ...details, url: to })
      contents.stopped = false
      while (!contents.stopped) await new Promise((resolve) => setTimeout(resolve, 5))
      // Between the stop and the http load: the tab is about to fall back.
      falling.push(pages.fallingBack(contents))
      // The stopped load takes a while to settle; the fallback waits for it.
      await new Promise((resolve) => setTimeout(resolve, 40))
      order.push("https settled")
      throw Object.assign(new Error("ERR_FAILED (-2) loading"), { code: "ERR_FAILED", errno: -2 })
    }
    order.push("http started")
    contents.url = to
    contents.emit("did-navigate", {}, to, 200, "OK")
  }
  const order: string[] = []
  const falling: boolean[] = []
  const loaded = await pages.load("s1", tabId, "http://dark.example/page")
  expect(loaded).toMatchObject({ url: "http://dark.example/page", status: 200 })
  expect(upgrades.insecure("http://dark.example/page", id)).toBe(true)
  expect(order).toEqual(["https settled", "http started"])
  expect(falling).toEqual([true])
  expect(pages.fallingBack(contents)).toBe(false)
  // The executor's view: this tab's host fell back to http, another tab's did not.
  expect(pages.insecure("http://dark.example/other", contents)).toBe(true)
  expect(pages.insecure("http://dark.example/other", contentsOf(pages, "s1", pages.open("s1").tabId))).toBe(false)
})

test("B7: a tab or pop-up whose first page the person refused shows a plain Not opened page, not a blank one", async () => {
  const { pages } = setup({ refused: () => "https://refused.example/" })
  const { tabId } = pages.open("s1")
  const contents = contentsOf(pages, "s1", tabId)
  // The gate stopped, then cancelled, the only navigation: nothing ever committed. Measured in
  // Electron 44 (screen check): that stop emits neither did-fail-load nor
  // did-fail-provisional-load, only did-stop-loading.
  contents.emit("did-stop-loading")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(contents.loads).toEqual([NOT_OPENED_PAGE])
  // A refusal Chromium reports as a failure (ERR_BLOCKED_BY_CLIENT) comes the provisional way.
  const blocked = contentsOf(pages, "s1", pages.open("s1").tabId)
  blocked.emit("did-fail-provisional-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://refused.example/", true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(blocked.loads).toEqual([NOT_OPENED_PAGE])
  expect(decodeURIComponent(NOT_OPENED_PAGE)).toContain("Not opened")
  // The tab list does not show the page's own address.
  expect(pages.list("s1")[0].url).toBe("")
  // A tab that shows a page keeps it: a later refusal loads nothing.
  contents.emit("did-fail-provisional-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://refused.example/", true)
  contents.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://refused.example/", true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(contents.loads).toEqual([NOT_OPENED_PAGE])
  // A sub-frame refused never replaces the tab's page.
  const other = contentsOf(pages, "s1", pages.open("s1").tabId)
  other.emit("did-fail-provisional-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "https://refused.example/", false)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(other.loads).toEqual([])
})

test("re-review B: a first load stopped or timed out (not refused) shows no Not opened page; a rebuilt tab keeps its address", async () => {
  const { pages } = setup({ refused: () => undefined })
  const { tabId } = pages.open("s1")
  const contents = contentsOf(pages, "s1", tabId)
  // Electron 44: a stopped navigation that never committed emits only did-stop-loading.
  contents.emit("did-stop-loading")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(contents.loads).toEqual([])
  // Refused (the gate says so): the plain page, and the tab keeps the address it had.
  const refused = setup({ refused: () => "https://refused.example/" }).pages
  const tab = refused.open("s1").tabId
  const other = contentsOf(refused, "s1", tab)
  other.emit("did-stop-loading")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(other.loads).toEqual([NOT_OPENED_PAGE])
  expect(refused.list("s1")[0].url).toBe("")
})

test("re-review 3: an open in a tab forgets that tab's http fallback for the host, so https is tried first", async () => {
  const forgotten: [string, number][] = []
  const upgrades = {
    forget: (url: string, tab: number) => void forgotten.push([url, tab]),
    upgrade: () => undefined,
    committed() {},
    failed: () => undefined,
    insecure: () => false,
    sent() {},
    responded() {},
    onStall: () => () => {},
    drop() {},
  }
  const pages = createWebPages({
    web: { session: webSession, upgrades },
    policy: createTabPolicy({ now: clock().now }),
    sidecar: () => SIDECAR,
    hostWindow: new FakeWindow(false),
    electron: { WebContentsView: FakeView, View: FakePlainView, app: new EventEmitter() },
  })
  running.push(pages)
  const { tabId } = pages.open("s1")
  await pages.load("s1", tabId, "http://old.example/x")
  expect(forgotten).toEqual([
    ["http://old.example/x", (contentsOf(pages, "s1", tabId) as unknown as { id: number }).id],
  ])
})

test("each tab's contents are handed over once, with the tab's conversation and id, for the person-sites watch", async () => {
  const seen: [string, string, unknown][] = []
  const { pages } = setup({ onContents: (sessionID, tabId, contents) => seen.push([sessionID, tabId, contents]) })
  const { tabId } = pages.open("s")
  await pages.load("s", tabId, "https://example.org/paper")
  await pages.load("s", tabId, "https://example.org/other")
  expect(seen).toEqual([["s", tabId, contentsOf(pages, "s", tabId)]])
})
