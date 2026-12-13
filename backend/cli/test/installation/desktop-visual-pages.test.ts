import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createRoots } from "../../../../frontend/desktop/src/visual/files.mjs"
import {
  IDLE_MS,
  LOAD_TIMEOUT_CODE,
  LOAD_TIMEOUT_MS,
  MAX_PAGES,
  allowedNavigation,
  allowedVisualURL,
  createPagePolicy,
  createRootLedger,
  loadWithin,
  pageOnScreen,
} from "../../../../frontend/desktop/src/visual/policy.mjs"

const source = (name: string) =>
  Bun.file(new URL(`../../../../frontend/desktop/src/visual/${name}`, import.meta.url)).text()

function clock() {
  let t = 1_000_000
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

test("the limits are 15 minutes idle and 4 live pages", () => {
  expect(IDLE_MS).toBe(15 * 60_000)
  expect(MAX_PAGES).toBe(4)
})

test("an idle page off screen for 15 minutes is evicted; an on-screen page is not", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now })
  policy.touch("off", { onScreen: false })
  policy.touch("on", { onScreen: true })
  c.advance(IDLE_MS - 1)
  expect(policy.evictions()).toEqual([])
  c.advance(1)
  expect(policy.evictions()).toEqual(["off"])
  c.advance(IDLE_MS * 10)
  expect(policy.evictions()).toEqual(["off"])
})

test("touching a page restarts its idle clock", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now })
  policy.touch("a", { onScreen: false })
  c.advance(IDLE_MS - 1)
  policy.touch("a", { onScreen: false })
  c.advance(IDLE_MS - 1)
  expect(policy.evictions()).toEqual([])
})

test("a page taken off screen becomes evictable once idle", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now })
  policy.touch("a", { onScreen: true })
  c.advance(IDLE_MS)
  expect(policy.evictions()).toEqual([])
  policy.touch("a", { onScreen: false })
  c.advance(IDLE_MS)
  expect(policy.evictions()).toEqual(["a"])
})

test("a fifth live page evicts the least recently used", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now })
  for (const id of ["a", "b", "c", "d"]) {
    policy.touch(id, { onScreen: false })
    c.advance(1)
  }
  expect(policy.evictions()).toEqual([])
  policy.touch("a", { onScreen: false })
  c.advance(1)
  policy.touch("e", { onScreen: false })
  expect(policy.evictions()).toEqual(["b"])
})

test("least-recently-used eviction skips pages on screen", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now, max: 2 })
  policy.touch("a", { onScreen: true })
  policy.touch("b", { onScreen: false })
  policy.touch("c", { onScreen: false })
  expect(policy.evictions()).toEqual(["b"])
})

test("an idle page is not counted twice when the live count is over the limit", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now, max: 2 })
  policy.touch("a", { onScreen: false })
  c.advance(IDLE_MS)
  policy.touch("b", { onScreen: false })
  policy.touch("c", { onScreen: false })
  expect(policy.evictions()).toEqual(["a"])
})

test("a page counts as on screen while it is attached or being rendered", () => {
  expect(pageOnScreen({ window: undefined, rendering: 0 })).toBe(false)
  expect(pageOnScreen({ window: {}, rendering: 0 })).toBe(true)
  expect(pageOnScreen({ window: undefined, rendering: 1 })).toBe(true)
  expect(pageOnScreen({ window: undefined, rendering: 2 })).toBe(true)
})

test("a page being rendered is not evicted for idleness or by a newer page, and is once rendering ends", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now, max: 1 })
  policy.touch("capturing", { onScreen: pageOnScreen({ window: undefined, rendering: 1 }) })
  c.advance(IDLE_MS)
  policy.touch("newer", { onScreen: false })
  expect(policy.evictions()).toEqual(["newer"])
  policy.forget("newer")
  policy.touch("capturing", { onScreen: pageOnScreen({ window: undefined, rendering: 0 }) })
  c.advance(IDLE_MS)
  expect(policy.evictions()).toEqual(["capturing"])
})

test("forgetting a page drops it from the policy", () => {
  const c = clock()
  const policy = createPagePolicy({ now: c.now })
  policy.touch("a", { onScreen: false })
  policy.forget("a")
  c.advance(IDLE_MS)
  expect(policy.evictions()).toEqual([])
})

test("only the visual scheme, blob:, data: and about:blank pass the request filter", () => {
  for (const url of [
    "openscience-visual://0123456789abcdef0123456789abcdef/index.html",
    "blob:openscience-visual://0123456789abcdef0123456789abcdef/4b1c",
    "data:image/png;base64,AAAA",
    "about:blank",
  ]) {
    expect(allowedVisualURL(url)).toBe(true)
  }
  for (const url of [
    "http://example.com/",
    "https://example.com/",
    "http://127.0.0.1:4096/session",
    "ws://127.0.0.1:4096/",
    "wss://example.com/",
    "file:///etc/passwd",
    "chrome-extension://abc/x.js",
    "devtools://devtools/bundled/inspector.html",
    "chrome://gpu",
    "about:config",
    "ftp://example.com/",
    "javascript:alert(1)",
    "",
    "not a url",
  ]) {
    expect(allowedVisualURL(url)).toBe(false)
  }
})

test("the request filter compares schemes case-insensitively", () => {
  expect(allowedVisualURL("OPENSCIENCE-VISUAL://0123456789abcdef0123456789abcdef/a.html")).toBe(true)
  expect(allowedVisualURL("HTTPS://example.com/")).toBe(false)
})

test("navigation stays within the page's own root origin", () => {
  const current = "openscience-visual://0123456789abcdef0123456789abcdef/index.html"
  const same = "openscience-visual://0123456789abcdef0123456789abcdef/other/page.html"
  const otherRoot = "openscience-visual://fedcba9876543210fedcba9876543210/index.html"
  expect(allowedNavigation(same, current, true)).toBe(true)
  expect(allowedNavigation("blob:openscience-visual://0123456789abcdef0123456789abcdef/4b1c", current, true)).toBe(true)
  expect(allowedNavigation(otherRoot, current, true)).toBe(false)
  expect(allowedNavigation("https://example.com/", current, true)).toBe(false)
  expect(allowedNavigation("file:///etc/passwd", current, true)).toBe(false)
  expect(allowedNavigation("data:text/html,hi", current, true)).toBe(false)
  expect(allowedNavigation(same, "", true)).toBe(false)
  expect(allowedNavigation(same, "about:blank", true)).toBe(false)
})

test("subframes may also navigate to about:blank and about:srcdoc, the main frame may not", () => {
  const current = "openscience-visual://0123456789abcdef0123456789abcdef/index.html"
  expect(allowedNavigation("about:blank", current, false)).toBe(true)
  expect(allowedNavigation("about:srcdoc", current, false)).toBe(true)
  expect(allowedNavigation("about:blank", current, true)).toBe(false)
  expect(allowedNavigation("https://example.com/", current, false)).toBe(false)
})

let tmp: string
beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-pages-")))
  await fs.mkdir(path.join(tmp, "one"))
  await fs.mkdir(path.join(tmp, "two"))
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

test("destroying a page revokes its root ids", () => {
  const roots = createRoots()
  const ledger = createRootLedger(roots)
  const one = roots.register(path.join(tmp, "one"))
  const two = roots.register(path.join(tmp, "two"))
  ledger.hold("conversation-a", one)
  ledger.hold("conversation-a", two)
  ledger.release("conversation-a")
  expect(roots.resolve(one)).toBeUndefined()
  expect(roots.resolve(two)).toBeUndefined()
})

test("a root shared with another live page stays served until its last page goes", () => {
  const roots = createRoots()
  const ledger = createRootLedger(roots)
  const one = roots.register(path.join(tmp, "one"))
  ledger.hold("a", one)
  ledger.hold("b", roots.register(path.join(tmp, "one")))
  ledger.release("a")
  expect(roots.resolve(one)).toBe(path.join(tmp, "one"))
  ledger.release("b")
  expect(roots.resolve(one)).toBeUndefined()
  ledger.release("never-held")
})

test("the page policy is plain logic that bun can import", async () => {
  expect(await source("policy.mjs")).not.toMatch(/from "electron"|require\("electron"\)/)
})

test("the visual scheme is privileged before ready without CORS, CSP bypass or service workers", async () => {
  const src = await source("session.mjs")
  const register = src.slice(
    src.indexOf("export function registerVisualScheme"),
    src.indexOf("export function visualSession"),
  )
  expect(register).toContain("protocol.registerSchemesAsPrivileged([")
  expect(register).toContain("scheme: VISUAL_SCHEME")
  expect(register).toContain("privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }")
  for (const forbidden of ["corsEnabled", "bypassCSP", "allowServiceWorkers", "allowExtensions", "codeCache"]) {
    expect(src).not.toContain(forbidden)
  }
})

test("visual sessions use a non-persistent partition per project and deny every permission but the recorder's capture", async () => {
  const src = await source("session.mjs")
  expect(src).toContain("fromPartition(`visual-")
  expect(src).toContain('createHash("sha256").update(projectDir).digest("hex").slice(0, 32)')
  expect(src).not.toContain("persist:")
  expect(src).toContain("callback(tabCaptureAllowed(permission, details, recording.has(contents)))")
  expect(src).toContain("setPermissionCheckHandler(() => false)")
  expect(src).toContain("setDevicePermissionHandler(() => false)")
  expect(src).toContain("setSpellCheckerEnabled(false)")
  expect(src).toContain('proxyRules: "http=127.0.0.1:9;https=127.0.0.1:9;socks=127.0.0.1:9"')
  expect(src).toContain('proxyBypassRules: "<-loopback>"')
  expect(src).toContain("setProxy(")
  expect(src).toContain('on("will-download"')
  expect(src).toContain("item.cancel()")
  expect(src).toContain(
    "webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedVisualURL(details.url) }))",
  )
  expect(src).toContain("protocol.handle(VISUAL_SCHEME, (request) => serve(roots, libDir, request.url))")
})

test("visual sessions are memoised per project", async () => {
  const src = await source("session.mjs")
  const body = src.slice(src.indexOf("export function visualSession"))
  expect(body.indexOf("sessions.get(projectDir)")).toBeGreaterThan(-1)
  expect(body.indexOf("sessions.get(projectDir)")).toBeLessThan(body.indexOf("fromPartition("))
  expect(body).toContain("sessions.set(projectDir")
})

test("visual pages get no preload and keep the renderer sandbox", async () => {
  const src = await source("pages.mjs")
  expect(src).not.toContain("preload")
  for (const pref of [
    "sandbox: true",
    "contextIsolation: true",
    "nodeIntegration: false",
    "nodeIntegrationInSubFrames: false",
    "webviewTag: false",
    "backgroundThrottling: true",
    "spellcheck: false",
    "focusOnNavigation: false",
    "session: visualSession(projectDir, roots, libDir)",
  ]) {
    expect(src).toContain(pref)
  }
  expect(src).toContain("new WebContentsView(")
  expect(src).toContain('setWebRTCIPHandlingPolicy("disable_non_proxied_udp")')
  // Every window.open is denied; an http(s) one is only offered to the pane's link bar.
  expect(src).toMatch(/setWindowOpenHandler\(\(details\) => \{\s*offer\(details\.url\)\s*return \{ action: "deny" \}/)
  for (const event of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
    expect(src).toContain(`on("${event}", guard)`)
  }
  expect(src).toContain("allowedNavigation(event.url, contents.getURL(), event.isMainFrame)")
  expect(src).toContain('export { createPagePolicy } from "./policy.mjs"')
})

test("pages load only after the root check, through the shared 30-second load", async () => {
  const src = await source("pages.mjs")
  const load = src.slice(src.indexOf("async function load("), src.indexOf("function attach("))
  expect(load).toContain("assertVisualRoot(dir, os.homedir())")
  expect(load.indexOf("assertVisualRoot(")).toBeLessThan(load.indexOf("roots.register(dir)"))
  expect(load.indexOf("roots.register(dir)")).toBeLessThan(load.indexOf("loadWithin("))
  expect(load).toContain("loadWithin(contents, visualURL(id, path.basename(fileAbs)))")
  expect(LOAD_TIMEOUT_MS).toBe(30_000)
})

/** A webContents whose load never ends. */
function stuckContents() {
  return {
    stopped: false,
    destroyed: false,
    loadURL: () => new Promise(() => {}),
    stop() {
      this.stopped = true
    },
    isDestroyed() {
      return this.destroyed
    },
  }
}

test("a load timeout carries a code the executor recognises", async () => {
  expect(LOAD_TIMEOUT_CODE).toBe("VISUAL_LOAD_TIMEOUT")
  await expect(loadWithin(stuckContents(), "openscience-visual://x/index.html", 5)).rejects.toMatchObject({
    code: LOAD_TIMEOUT_CODE,
    message: "The page did not finish loading within 30 seconds",
  })
  expect(await source("cdp.mjs")).toContain('import { LOAD_TIMEOUT_CODE } from "./policy.mjs"')
})

test("a page being rendered stays painting until the last capture ends", async () => {
  const src = await source("pages.mjs")
  expect(src).toContain("policy.touch(sessionID, { onScreen: pageOnScreen(page) })")
  const detach = src.slice(src.indexOf("function detach("), src.indexOf("async function withRendering("))
  expect(detach).toContain("if (page.rendering > 0) park(sessionID, page)")
  const render = src.slice(src.indexOf("async function withRendering("), src.indexOf("function destroy("))
  expect(render.indexOf("page.rendering++")).toBeGreaterThan(-1)
  expect(render.indexOf("page.rendering++")).toBeLessThan(render.indexOf("touch(sessionID, page)"))
  expect(render.indexOf("paint(sessionID, page)")).toBeLessThan(render.indexOf("await fn(page.view)"))
  const after = render.slice(render.indexOf("finally"))
  expect(after).toContain("page.rendering--")
  expect(after).toContain("page.rendering === 0")
  expect(after).toContain("settle(page)")
  expect(after).toContain("touch(sessionID, page)")
  // paint() and settle() are shared with website tabs (parking.mjs).
  const parking = await source("parking.mjs")
  expect(parking).toContain(
    "if (!visible(page.window) && !page.parked && page.parent !== hostWindow) park(sessionID, page)",
  )
  expect(parking).toContain("place(page, page.window)")
})

test("a load that times out is stopped before it is rejected", async () => {
  const contents = stuckContents()
  let stoppedFirst: boolean | undefined
  await loadWithin(contents, "openscience-visual://x/index.html", 5).catch(() => (stoppedFirst = contents.stopped))
  expect(stoppedFirst).toBe(true)
  // A destroyed page is not stopped, but the load still times out.
  const gone = Object.assign(stuckContents(), { destroyed: true })
  await expect(loadWithin(gone, "openscience-visual://x/index.html", 5)).rejects.toMatchObject({
    code: LOAD_TIMEOUT_CODE,
  })
  expect(gone.stopped).toBe(false)
})

test("destroying a page closes it, takes it out of its window and releases its roots", async () => {
  const src = await source("pages.mjs")
  const destroy = src.slice(src.indexOf("function destroy(sessionID) {"), src.indexOf("function forget(sessionID)"))
  expect(destroy).toContain("webContents.close()")
  expect(destroy).toContain("removeChildView(")
  expect(destroy).toContain("ledger.release(sessionID)")
  expect(destroy).toContain("policy.forget(sessionID)")
  // A window closing under an attached page destroys the page.
  expect(src).toContain('once("closed"')
  // The sweep runs every minute without keeping the app alive, and stop() ends it.
  expect(src).toContain("SWEEP_MS = 60_000")
  expect(src).toContain(".unref()")
  expect(src).toContain("clearInterval(")
})

test("the executor can reach a page's webContents and knows whether the person sees it", async () => {
  const src = await source("pages.mjs")
  const contents = src.slice(src.indexOf("function contents(sessionID)"), src.indexOf("function isAttached(sessionID)"))
  expect(contents).toContain("pages.get(sessionID)?.view.webContents")
  const attached = src.slice(src.indexOf("function isAttached(sessionID)"), src.indexOf("function destroy(sessionID)"))
  // Attached to a window that is shown and not minimised: only then is the cursor drawn.
  expect(attached).toContain("visible(page.window)")
  // `visible` moved with park/place to parking.mjs, shared with website tabs.
  expect(src).toContain('import { createParking, visible } from "./parking.mjs"')
  expect(await source("parking.mjs")).toContain(
    "return Boolean(window) && !window.isDestroyed() && window.isVisible() && !window.isMinimized()",
  )
  expect(src).toMatch(
    /return \{ ensure, load, attach, detach, withRendering, contents, isAttached, destroy, forget, stop \}/,
  )
})
