import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { createParking } from "../../../../frontend/desktop/src/visual/parking.mjs"
import { LOAD_TIMEOUT_CODE } from "../../../../frontend/desktop/src/visual/policy.mjs"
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
  }
  loadURL(url: string) {
    this.loads.push(url)
    return this.onLoad(url)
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
  setWebRTCIPHandlingPolicy(policy: string) {
    this.rtcPolicy = policy
  }
}

let views: FakeView[] = []
class FakeView {
  webContents: FakeContents
  bounds: unknown
  constructor(public options: any) {
    this.webContents = options.webContents ?? new FakeContents(options.webPreferences?.session)
    views.push(this)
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

function setup(
  options: { now?: () => number; app?: EventEmitter; parking?: (id: string) => any; loadMs?: number } = {},
) {
  const c = clock()
  const now = options.now ?? c.now
  const app = options.app ?? new EventEmitter()
  const hostWindow = new FakeWindow(false)
  const adopted: [string, unknown, unknown][] = []
  const pages = createWebPages({
    web: { session: webSession },
    policy: createTabPolicy({ now }),
    hostWindow,
    parking: options.parking,
    onAdopt: (sessionID: string, opener: unknown, popup: unknown) => adopted.push([sessionID, opener, popup]),
    electron: { WebContentsView: FakeView, View: FakePlainView, app },
    loadMs: options.loadMs,
  })
  running.push(pages)
  return { pages, clock: c, app, hostWindow, adopted }
}

const contentsOf = (pages: any, sessionID: string, tabId: string) => pages.contents(sessionID, tabId) as FakeContents

/** Fires the opener's window-open handler and Electron's createWindow, as a `window.open` does. */
function popUp(opener: FakeContents, url = "https://idp.example.org/login") {
  const answer = opener.openHandler!({ url, features: "", disposition: "foreground-tab" })
  expect(answer.action).toBe("allow")
  const popup = new FakeContents()
  const created = answer.createWindow({ webContents: popup, webPreferences: { sandbox: true } })
  return { popup, created }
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

test("an unloaded tab reloads when it is shown", async () => {
  const { pages, clock: c } = setup()
  const tab = pages.open("s").tabId
  await pages.load("s", tab, "https://example.org/a")
  c.advance(WEB_IDLE_MS)
  pages.sweep()
  expect(pages.list("s")[0].loaded).toBe(false)
  const window = new FakeWindow()
  pages.attach("s", tab, window, RECT)
  const contents = contentsOf(pages, "s", tab)
  expect(contents.loads).toEqual(["https://example.org/a"])
  expect(pages.isAttached("s", tab)).toBe(true)
  expect(window.children).toContain(views.find((view) => view.webContents === contents))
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
  // The pop-up is hosted with the website-tab preferences around its own contents.
  const view = views.find((v) => v.webContents === popup)!
  expect(view.options.webContents).toBe(popup)
  expect(view.options.webPreferences.preload).toBeUndefined()
  expect(view.options.webPreferences.sandbox).toBe(true)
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
  const { pages } = setup()
  const opener = contentsOf(pages, "s", pages.open("s").tabId)
  const { popup } = popUp(opener)
  expect(pages.list("s")).toHaveLength(2)
  popup.close()
  expect(pages.list("s").map((tab: any) => tab.id)).toEqual(["w1"])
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
