import { afterEach, beforeEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { nativeFileChecks } from "../../../../frontend/desktop/src/visual/descriptor.mjs"
import { DOWNLOAD_MAX_BYTES, createDownloadBudget } from "../../../../frontend/desktop/src/visual/downloads.mjs"
import { NOT_OPENED_PAGE } from "../../../../frontend/desktop/src/visual/policy.mjs"
import { UPLOAD_MAX_BYTES, createGate } from "../../../../frontend/desktop/src/visual/web-gate.mjs"

// The gate takes the clock, timers, control lock and folders as injected
// dependencies; contents, requests and DownloadItems are fakes. Real Electron
// behaviour (holding a request, will-download, the file chooser) is proven in
// the smoke (Task 18).

const HOLD = 6 * 60_000
const LISTS = { origins: ["https://approved.org"], domains: [], blocked: ["blocked.com"] }
const TYPED = [{ field: "q", value: "transformers" }]

function fakeClock() {
  let t = 1_000_000
  let n = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    now: () => t,
    timers: {
      set(fn: () => void, ms: number) {
        n += 1
        timers.set(n, { at: t + Math.max(0, ms), fn })
        return n
      },
      clear(id: number) {
        timers.delete(id)
      },
    },
    flush,
    async advance(ms: number) {
      const end = t + ms
      await flush()
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry
        if (!next) break
        timers.delete(next[0])
        t = next[1].at
        next[1].fn()
        await flush()
      }
      t = end
      await flush()
    },
  }
}

class FakeDebugger extends EventEmitter {
  attached = true
  sent: { method: string; params: any }[] = []
  isAttached() {
    return this.attached
  }
  async sendCommand(method: string, params?: any) {
    this.sent.push({ method, params })
    return {}
  }
}

let contentsIds = 0
class FakeContents extends EventEmitter {
  id = ++contentsIds
  url = "https://approved.org/start"
  loading = false
  debugger = new FakeDebugger()
  getURL() {
    return this.url
  }
  isLoading() {
    return this.loading
  }
}

let requestIds = 0
function req(contents: FakeContents | undefined, url: string, extra: Record<string, unknown> = {}) {
  return { id: ++requestIds, url, method: "GET", resourceType: "mainFrame", webContents: contents, ...extra }
}

class FakeItem extends EventEmitter {
  savePath = ""
  paused = false
  cancelled = false
  received = 0
  constructor(
    public url: string,
    public filename: string,
    public mime = "application/octet-stream",
    public total = 0,
  ) {
    super()
  }
  setSavePath(p: string) {
    this.savePath = p
  }
  getSavePath() {
    return this.savePath
  }
  pause() {
    this.paused = true
  }
  isPaused() {
    return this.paused
  }
  resume() {
    this.paused = false
  }
  cancel() {
    if (this.cancelled) return
    this.cancelled = true
    this.emit("done", {}, "cancelled")
  }
  getFilename() {
    return this.filename
  }
  getMimeType() {
    return this.mime
  }
  getURL() {
    return this.url
  }
  getURLChain() {
    return [this.url]
  }
  getTotalBytes() {
    return this.total
  }
  getReceivedBytes() {
    return this.received
  }
  /** Chromium writing part of the file. */
  progress(data: string, received = data.length) {
    fs.writeFileSync(this.savePath, data)
    this.received = received
    this.emit("updated", {}, "progressing")
  }
  /** Chromium finishing the file. */
  complete(data: string) {
    this.progress(data)
    this.emit("done", {}, "completed")
  }
}

let tmp: string
let clock: ReturnType<typeof fakeClock>
let controlled: Set<string>
let budget: ReturnType<typeof createDownloadBudget>
let filesSet: { contents: unknown; selector: string; file: string }[]

function make(options: Record<string, unknown> = {}) {
  return createGate({
    now: clock.now,
    timers: clock.timers,
    control: { has: (sessionID: string) => controlled.has(sessionID) },
    downloadsDir: () => path.join(tmp, "Downloads"),
    downloadTemp: () => path.join(tmp, "userData", "web-downloads"),
    budget,
    setFiles: async (contents: unknown, selector: string, file: string) => {
      filesSet.push({ contents, selector, file })
    },
    ...options,
  })
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "os-web-gate-"))
  fs.mkdirSync(path.join(tmp, "project"))
  fs.mkdirSync(path.join(tmp, "Downloads"))
  clock = fakeClock()
  controlled = new Set()
  budget = createDownloadBudget()
  filesSet = []
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** "pending" while the promise has not settled after a flush, else its value. */
async function peek<T>(promise: Promise<T>): Promise<T | "pending"> {
  let out: T | "pending" = "pending"
  promise.then((value) => (out = value))
  await clock.flush()
  return out
}

/** Waits (real time, for file work) until the check holds. */
async function until(check: () => boolean, ms = 3_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** The next non-empty report for a conversation. */
async function nextReport(gate: any, sessionID: string) {
  let report: Record<string, unknown> = {}
  await until(() => Object.keys((report = gate.report(sessionID))).length > 0)
  return report
}

const project = () => path.join(tmp, "project")
const uploads = () => path.join(tmp, "userData", "web-uploads")
const CANCEL = { cancel: true }
const PASS = { cancel: false }

test("outside an agent window nothing is held, including a POST and an unknown site", async () => {
  const gate = make()
  const tab = new FakeContents()
  expect(await gate.request(req(tab, "https://unknown.net/"))).toEqual(PASS)
  expect(await gate.request(req(tab, "https://unknown.net/login", { method: "POST" }))).toEqual(PASS)
  expect(await gate.request(req(tab, "https://unknown.net/f", { method: "POST", resourceType: "subFrame" }))).toEqual(
    PASS,
  )
  expect(await gate.request(req(undefined, "https://unknown.net/"))).toEqual(PASS)
  // A window that has closed holds nothing either.
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  close()
  await clock.advance(1_000)
  expect(await gate.request(req(tab, "https://unknown.net/"))).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("an agent click toward an unknown site holds the main-frame request and reports one site pending", async () => {
  const gate = make()
  const tab = new FakeContents()
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://unknown.net/paper?id=1"))
  await clock.advance(100) // the submit settle wait
  expect(await peek(held)).toBe("pending")
  const pending = gate.take("s1")
  expect(pending).toEqual([
    { id: expect.any(String), kind: "site", url: "https://unknown.net/paper?id=1", host: "unknown.net" },
  ])
  expect(gate.take("s1")).toEqual([])
  expect(gate.take("s2")).toEqual([])
  // Sub-resources and other frames are not gated; an approved site passes.
  expect(await gate.request(req(tab, "https://unknown.net/x.js", { resourceType: "script" }))).toEqual(PASS)
  expect(await gate.request(req(tab, "https://ads.example/", { resourceType: "subFrame" }))).toEqual(PASS)
  const approved = gate.request(req(tab, "https://approved.org/next"))
  await clock.advance(100)
  expect(await approved).toEqual(PASS)
  // The window stays open past its grace while the hold is live.
  close()
  await clock.advance(5_000)
  const again = gate.request(req(tab, "https://other.net/"))
  await clock.advance(100)
  expect(await peek(again)).toBe("pending")
  expect(gate.take("s1").map((p: any) => p.host)).toEqual(["other.net"])
  await gate.answer(pending[0].id, false)
  expect(await held).toEqual(CANCEL)
})

test("a blocked site is cancelled at once and reported as the blocked refusal", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  expect(await gate.request(req(tab, "https://Blocked.com./x"))).toEqual(CANCEL)
  expect(gate.take("s1")).toEqual([])
  expect(gate.report("s1")).toEqual({ refused: [{ reason: "blocked", host: "blocked.com" }] })
  expect(gate.report("s1")).toEqual({})
  expect(gate.refusedInCall("s1", "blocked.com")).toBe(true)
  expect(gate.refusedInCall("s2", "blocked.com")).toBe(false)
})

test("a 302 chain to two unknown hosts yields one pending per host; allow releases the hold", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  // A redirect hop keeps the request id (Task 2 spike c): each hop is its own decision.
  const first = gate.request(req(tab, "https://hop-one.net/", { id: 7 }))
  await clock.advance(100)
  const [one] = gate.take("s1")
  expect(one.host).toBe("hop-one.net")
  await gate.answer(one.id, true)
  expect(await first).toEqual(PASS)
  const second = gate.request(req(tab, "https://hop-two.net/landing", { id: 7 }))
  await clock.advance(100)
  expect(await peek(second)).toBe("pending")
  const [two] = gate.take("s1")
  expect(two).toMatchObject({ kind: "site", host: "hop-two.net" })
  await gate.answer(two.id, true)
  expect(await second).toEqual(PASS)
  // An allowed host passes for the rest of the window without asking again.
  const back = gate.request(req(tab, "https://hop-one.net/again", { id: 8 }))
  await clock.advance(100)
  expect(await back).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("a POST navigation is held as submit with the agent's typed values; a GET search on an approved site is not", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const post = gate.request(req(tab, "https://approved.org/comment", { method: "POST" }))
  expect(await peek(post)).toBe("pending")
  expect(gate.take("s1")).toEqual([
    {
      id: expect.any(String),
      kind: "submit",
      url: "https://approved.org/comment",
      host: "approved.org",
      method: "POST",
      values: TYPED,
    },
  ])
  // A non-GET in any frame is held too.
  const framed = gate.request(req(tab, "https://forms.partner.net/embed", { method: "POST", resourceType: "subFrame" }))
  expect(await peek(framed)).toBe("pending")
  // A GET form on an approved site with no password or file field passes.
  gate.submitted(tab, {
    method: "get",
    action: "https://approved.org/search",
    password: false,
    file: false,
    at: clock.now(),
  })
  expect(await gate.request(req(tab, "https://approved.org/search?q=transformers"))).toEqual(PASS)
  expect(gate.take("s1").map((p: any) => [p.kind, p.host, p.frame])).toEqual([
    ["submit", "forms.partner.net", "https://approved.org"],
  ])
  // A GET form with a password field asks (another tab, so no earlier answer stands).
  const tab2 = new FakeContents()
  gate.agentWindow("s1", tab2, LISTS, TYPED, project())
  gate.submitted(tab2, {
    method: "get",
    action: "https://approved.org/login",
    password: true,
    file: false,
    at: clock.now(),
  })
  const login = gate.request(req(tab2, "https://approved.org/login?user=a"))
  expect(await peek(login)).toBe("pending")
  expect(gate.take("s1")).toEqual([
    {
      id: expect.any(String),
      kind: "submit",
      url: "https://approved.org/login?user=a",
      host: "approved.org",
      method: "GET",
      values: TYPED,
    },
  ])
})

test("a GET form toward a site that is not approved asks as submit", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  gate.submitted(tab, {
    method: "get",
    action: "https://unknown.net/find",
    password: false,
    file: false,
    at: clock.now(),
  })
  const held = gate.request(req(tab, "https://unknown.net/find?q=x"))
  expect(await peek(held)).toBe("pending")
  expect(gate.take("s1").map((p: any) => [p.kind, p.host])).toEqual([["submit", "unknown.net"]])
})

test("SAML auto-posts while the person has control pass; one triggered by the agent asks once", async () => {
  const gate = make()
  const tab = new FakeContents()
  // The person signs in: every hop and auto-post passes, nothing is asked.
  controlled.add("s1")
  for (const url of ["https://wayf.org/", "https://idp.uni.edu/login", "https://sp.publisher.com/saml/acs"])
    expect(await gate.request(req(tab, url, { method: "POST" }))).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
  // Even inside an agent window the person's control means nothing is held.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  expect(await gate.request(req(tab, "https://idp.uni.edu/login", { method: "POST" }))).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
  controlled.delete("s1")
  // After hand-back the agent's click sets off an auto-post: asked once.
  gate.agentWindow("s1", tab, { ...LISTS, origins: ["https://idp.uni.edu", "https://sp.publisher.com"] }, [], project())
  const post = gate.request(req(tab, "https://sp.publisher.com/saml/acs", { method: "POST" }))
  const repeat = gate.request(req(tab, "https://sp.publisher.com/saml/acs", { method: "POST" }))
  const items = gate.take("s1")
  expect(items.map((p: any) => [p.kind, p.host])).toEqual([["submit", "sp.publisher.com"]])
  await gate.answer(items[0].id, true)
  expect(await post).toEqual(PASS)
  expect(await repeat).toEqual(PASS)
  // The page posts again in the same window: the answer stands.
  expect(await gate.request(req(tab, "https://sp.publisher.com/saml/acs", { method: "POST" }))).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("a redirect loop to one unapproved host yields one pending, and after deny it is cancelled at once", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const holds = [1, 2, 3].map((i) => gate.request(req(tab, `https://loop.net/r${i}`)))
  await clock.advance(100)
  const items = gate.take("s1")
  expect(items.length).toBe(1)
  expect(gate.refusedInCall("s1", "loop.net")).toBe(false)
  await gate.answer(items[0].id, false)
  expect(await Promise.all(holds)).toEqual([CANCEL, CANCEL, CANCEL])
  expect(await gate.request(req(tab, "https://loop.net/r4"))).toEqual(CANCEL)
  expect(await gate.request(req(tab, "https://loop.net/post", { method: "POST" }))).toEqual(CANCEL)
  expect(gate.take("s1")).toEqual([])
  expect(gate.refusedInCall("s1", "loop.net")).toBe(true)
  expect(gate.refusedInCall("s2", "loop.net")).toBe(false)
})

test("a POST to a host with a live site question waits for that answer, then asks as submit", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const site = gate.request(req(tab, "https://idp.net/start"))
  await clock.advance(100)
  const post = gate.request(req(tab, "https://idp.net/login", { method: "POST" }))
  expect(await peek(post)).toBe("pending")
  const [first] = gate.take("s1")
  expect(first.kind).toBe("site")
  expect(gate.take("s1")).toEqual([])
  await gate.answer(first.id, true)
  expect(await site).toEqual(PASS)
  await clock.flush()
  expect(await peek(post)).toBe("pending")
  const [second] = gate.take("s1")
  expect([second.kind, second.host]).toEqual(["submit", "idp.net"])
  await gate.answer(second.id, true)
  expect(await post).toEqual(PASS)
})

test("after a browser_confirm Allow, the next hop of a redirect or auto-post is still held", async () => {
  const gate = make()
  const tab = new FakeContents()
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const first = gate.request(req(tab, "https://a.net/", { id: 40 }))
  await clock.advance(100)
  close()
  const [item] = gate.take("s1")
  // The backend asks the person, then sends browser_confirm, which opens a window too.
  await clock.advance(60_000)
  const closeConfirm = gate.agentWindow(
    "s1",
    tab,
    { ...LISTS, origins: [...LISTS.origins, "https://a.net"] },
    [],
    project(),
    { confirm: true },
  )
  await gate.answer(item.id, true)
  closeConfirm()
  expect(await first).toEqual(PASS)
  // Within the confirm's grace, the redirect's next hop and an auto-post are gated.
  const hop = gate.request(req(tab, "https://b.net/", { id: 40 }))
  const autopost = gate.request(req(tab, "https://a.net/acs", { method: "POST" }))
  await clock.advance(100)
  expect(await peek(hop)).toBe("pending")
  expect(await peek(autopost)).toBe("pending")
  expect(gate.take("s1").map((p: any) => [p.kind, p.host])).toEqual([
    ["submit", "a.net"],
    ["site", "b.net"],
  ])
})

test("a pop-up opened while the agent drives is held like its opener (inherit)", async () => {
  const gate = make()
  const tab = new FakeContents()
  const popup = new FakeContents()
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  gate.inherit(tab, popup)
  const held = gate.request(req(popup, "https://orcid-like.net/oauth"))
  await clock.advance(100)
  expect(await peek(held)).toBe("pending")
  expect(gate.take("s1").map((p: any) => p.host)).toEqual(["orcid-like.net"])
  // A pop-up of a tab with no open window inherits nothing.
  const idle = new FakeContents()
  const other = new FakeContents()
  gate.inherit(idle, other)
  expect(await gate.request(req(other, "https://unknown.net/"))).toEqual(PASS)
  close()
})

test("a GET submit record arriving within submitSettleMs decides the hold for its navigation", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  // The request is seen before the page's submit record arrives.
  const held = gate.request(req(tab, "https://approved.org/upload?x=1"))
  await clock.advance(50)
  gate.submitted(tab, {
    method: "get",
    action: "https://approved.org/upload",
    password: false,
    file: true,
    at: clock.now(),
  })
  await clock.flush()
  expect(await peek(held)).toBe("pending")
  expect(gate.take("s1").map((p: any) => p.kind)).toEqual(["submit"])
  // A stale record (a submit the page cancelled long ago) decides nothing.
  gate.submitted(tab, {
    method: "get",
    action: "https://approved.org/later",
    password: true,
    file: false,
    at: clock.now(),
  })
  await clock.advance(5_000)
  const later = gate.request(req(tab, "https://approved.org/later?q=1"))
  await clock.advance(100)
  expect(await later).toEqual(PASS)
  // A record for another action decides nothing either.
  gate.submitted(tab, {
    method: "get",
    action: "https://approved.org/elsewhere",
    password: true,
    file: false,
    at: clock.now(),
  })
  const plain = gate.request(req(tab, "https://approved.org/page"))
  await clock.advance(100)
  expect(await plain).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("a hold nobody answers is cancelled after 6 minutes", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())()
  const held = gate.request(req(tab, "https://unknown.net/"))
  await clock.advance(100)
  const [item] = gate.take("s1")
  await clock.advance(HOLD - 1_000)
  expect(await peek(held)).toBe("pending")
  await clock.advance(1_000)
  expect(await held).toEqual(CANCEL)
  // An answer after the timeout changes nothing.
  await gate.answer(item.id, true)
  // The window then closes after its grace.
  await clock.advance(1_000)
  expect(await gate.request(req(tab, "https://unknown.net/"))).toEqual(PASS)
})

test("cancelAll on take-over cancels holds and deletes held download files", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://unknown.net/"))
  await clock.advance(100)
  const item = new FakeItem("https://approved.org/data.zip", "data.zip")
  gate.download(item, tab)
  expect(item.paused).toBe(true)
  const temp = path.join(tmp, "userData", "web-downloads")
  expect(path.dirname(item.savePath)).toBe(temp)
  expect(fs.statSync(temp).mode & 0o777).toBe(0o700)
  item.progress("partial bytes")
  expect(
    gate
      .take("s1")
      .map((p: any) => p.kind)
      .sort(),
  ).toEqual(["download", "site"])
  gate.cancelAll("s1", "person")
  await clock.flush()
  expect(await held).toEqual(CANCEL)
  expect(item.cancelled).toBe(true)
  expect(fs.existsSync(item.savePath)).toBe(false)
  expect(fs.existsSync(path.join(project(), "sources"))).toBe(false)
  // The windows are closed: the person's browsing passes.
  expect(await gate.request(req(tab, "https://unknown.net/"))).toEqual(PASS)
})

test("cancelAll drops pendings not yet taken and leaves other conversations alone", async () => {
  const gate = make()
  const a = new FakeContents()
  const b = new FakeContents()
  gate.agentWindow("s1", a, LISTS, TYPED, project())
  gate.agentWindow("s2", b, LISTS, TYPED, project())
  const heldA = gate.request(req(a, "https://unknown.net/"))
  const heldB = gate.request(req(b, "https://unknown.net/"))
  await clock.advance(100)
  gate.cancelAll("s1", "stopped")
  expect(await heldA).toEqual(CANCEL)
  expect(gate.take("s1")).toEqual([])
  expect(await peek(heldB)).toBe("pending")
  expect(gate.take("s2").length).toBe(1)
})

test("an agent download asks with its sanitised name, then saves into sources/ on allow", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const item = new FakeItem("https://unknown.net/get/evil.desktop", "../evil.desktop", "application/x-desktop", 12)
  gate.download(item, tab)
  const [pending] = gate.take("s1")
  expect(pending).toEqual({
    id: expect.any(String),
    kind: "download",
    url: "https://unknown.net/get/evil.desktop",
    host: "unknown.net",
    file: { name: "evil.desktop.download", size: 12, mime: "application/x-desktop" },
  })
  const answered = gate.answer(pending.id, true)
  await clock.flush()
  expect(item.paused).toBe(false)
  item.complete("[Desktop E]\n")
  await answered
  const saved = path.join(project(), "sources", "evil.desktop.download")
  expect(gate.report("s1")).toEqual({ saved: [saved] })
  expect(fs.readFileSync(saved, "utf8")).toBe("[Desktop E]\n")
  expect(fs.existsSync(item.savePath)).toBe(false)
})

test("a denied or unanswered download is cancelled and its file deleted", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const denied = new FakeItem("https://unknown.net/a.zip", "a.zip")
  gate.download(denied, tab)
  denied.progress("aa")
  const [one] = gate.take("s1")
  await gate.answer(one.id, false)
  expect(denied.cancelled).toBe(true)
  expect(fs.existsSync(denied.savePath)).toBe(false)
  const ignored = new FakeItem("https://unknown.net/b.zip", "b.zip")
  gate.download(ignored, tab)
  ignored.progress("bb")
  await clock.advance(HOLD)
  expect(ignored.cancelled).toBe(true)
  expect(fs.existsSync(ignored.savePath)).toBe(false)
  expect(fs.existsSync(path.join(project(), "sources"))).toBe(false)
})

test("a PDF from an approved site saves to sources/ without a pending; a second one gets -2", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  // The agent's download action (webContents.downloadURL) waits for the gate to handle it.
  const first = new FakeItem("https://approved.org/paper.pdf", "paper.pdf", "application/pdf")
  const seen = gate.expectDownload(tab, first.url)
  gate.download(first, tab)
  expect(first.paused).toBe(false)
  first.complete("%PDF-1")
  expect(await seen).toBe(true)
  expect(gate.take("s1")).toEqual([])
  expect(gate.report("s1")).toEqual({ saved: [path.join(project(), "sources", "paper.pdf")] })
  const second = new FakeItem("https://approved.org/v2", "paper", "application/pdf")
  gate.download(second, tab)
  second.complete("%PDF-2")
  expect(await nextReport(gate, "s1")).toEqual({ saved: [path.join(project(), "sources", "paper-2.pdf")] })
  expect(fs.readFileSync(path.join(project(), "sources", "paper-2.pdf"), "utf8")).toBe("%PDF-2")
  // A PDF from a site that is not approved asks.
  const third = new FakeItem("https://unknown.net/x.pdf", "x.pdf", "application/pdf")
  gate.download(third, tab)
  expect(gate.take("s1").map((p: any) => p.kind)).toEqual(["download"])
})

test("a file with no extension saves under its bare name", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const item = new FakeItem("https://unknown.net/.bashrc", "../../.bashrc")
  gate.download(item, tab)
  const [pending] = gate.take("s1")
  expect(pending.file?.name).toBe("bashrc")
  const answered = gate.answer(pending.id, true)
  await clock.flush()
  item.complete("x")
  await answered
  expect(gate.report("s1")).toEqual({ saved: [path.join(project(), "sources", "bashrc")] })
})

test("a download over 200 MB stops and is deleted; the 51st download in a conversation is refused", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  // Known too big up front: refused at once.
  const known = new FakeItem("https://unknown.net/big", "big.bin", undefined, DOWNLOAD_MAX_BYTES + 1)
  gate.download(known, tab)
  expect(known.cancelled).toBe(true)
  expect(gate.take("s1")).toEqual([])
  expect(gate.report("s1")).toEqual({ errors: ["size"] })
  // Size unknown: stopped while receiving.
  const growing = new FakeItem("https://unknown.net/grow", "grow.zip")
  gate.download(growing, tab)
  const [pending] = gate.take("s1")
  const answered = gate.answer(pending.id, true)
  await clock.flush()
  growing.progress("partial", DOWNLOAD_MAX_BYTES + 1)
  await answered
  expect(growing.cancelled).toBe(true)
  expect(fs.existsSync(growing.savePath)).toBe(false)
  expect(fs.existsSync(path.join(project(), "sources"))).toBe(false)
  expect(gate.report("s1")).toEqual({ errors: ["size"] })
  // Fifty downloads have been saved in this conversation: the next is refused.
  for (let i = 0; i < 50; i++) budget.take("s1")
  const late = new FakeItem("https://approved.org/late.pdf", "late.pdf", "application/pdf")
  gate.download(late, tab)
  expect(late.cancelled).toBe(true)
  expect(gate.report("s1")).toEqual({ errors: ["count"] })
})

test("the person's own download saves to the system Downloads folder with a sanitised name and no prompt; the size cap applies and the count cap does not", async () => {
  const gate = make({ sessionOf: () => "s1" })
  const tab = new FakeContents()
  controlled.add("s1")
  for (let i = 0; i < 50; i++) budget.take("s1")
  const item = new FakeItem("https://unknown.net/run.sh", "../‮run.sh")
  gate.download(item, tab)
  expect(item.cancelled).toBe(false)
  item.complete("echo hi")
  const first = path.join(tmp, "Downloads", "run.sh.download")
  await until(() => fs.existsSync(item.savePath) === false)
  expect(fs.readFileSync(first, "utf8")).toBe("echo hi")
  expect(gate.take("s1")).toEqual([])
  expect(gate.report("s1")).toEqual({})
  const again = new FakeItem("https://unknown.net/run.sh", "run.sh")
  gate.download(again, tab)
  again.complete("echo again")
  await until(() => fs.existsSync(again.savePath) === false)
  expect(fs.readFileSync(path.join(tmp, "Downloads", "run-2.sh.download"), "utf8")).toBe("echo again")
  // Over the size cap: cancelled and the partial file deleted.
  const huge = new FakeItem("https://unknown.net/huge.iso", "huge.iso")
  gate.download(huge, tab)
  huge.progress("partial", DOWNLOAD_MAX_BYTES + 1)
  await clock.flush()
  expect(huge.cancelled).toBe(true)
  expect(fs.existsSync(huge.savePath)).toBe(false)
  expect(fs.readdirSync(path.join(tmp, "Downloads")).sort()).toEqual(["run-2.sh.download", "run.sh.download"])
})

test("a download outside an agent window while the agent's command runs elsewhere is cancelled", async () => {
  const gate = make({
    sessionOf: () => "s1",
    control: { has: (sessionID: string) => controlled.has(sessionID), idle: () => false },
  })
  const tab = new FakeContents()
  const item = new FakeItem("https://unknown.net/drive-by.exe", "drive-by.exe")
  gate.download(item, tab)
  expect(item.cancelled).toBe(true)
  expect(fs.readdirSync(path.join(tmp, "Downloads"))).toEqual([])
})

test("while the agent is idle the person's own download is theirs: Downloads, the size cap, the outcome told", async () => {
  const outcomes: unknown[] = []
  let idle = true
  const gate = make({
    sessionOf: () => "s1",
    control: { has: (sessionID: string) => controlled.has(sessionID), idle: () => idle },
    onPersonDownload: (o: unknown, sessionID: unknown, contents: unknown) => outcomes.push([o, sessionID, contents]),
  })
  const tab = new FakeContents()
  const item = new FakeItem("https://unknown.net/table.csv", "table.csv")
  gate.download(item, tab)
  expect(item.cancelled).toBe(false)
  item.complete("a,b")
  await until(() => outcomes.length === 1)
  expect(outcomes[0]).toEqual([{ ok: true, path: path.join(tmp, "Downloads", "table.csv") }, "s1", tab])
  const huge = new FakeItem("https://unknown.net/huge.iso", "huge.iso")
  gate.download(huge, tab)
  huge.progress("partial", DOWNLOAD_MAX_BYTES + 1)
  await until(() => outcomes.length === 2)
  expect(outcomes[1]).toEqual([{ ok: false, error: "size" }, "s1", tab])
  // Inside an agent window (its command or the grace after it) it is the agent's: held, not saved.
  idle = false
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const agents = new FakeItem("https://unknown.net/b.csv", "b.csv")
  gate.download(agents, tab)
  expect(agents.paused).toBe(true)
  expect(gate.take("s1").map((p: any) => p.kind)).toEqual(["download"])
})

test("the download list follows personal transfers without disclosing the URL or another chat", async () => {
  const changes: string[] = []
  const tab = new FakeContents()
  controlled.add("s1")
  const gate = make({ sessionOf: () => "s1", onTransfers: (id: string) => changes.push(id) })
  const item = new FakeItem("https://example.org/data?private=abc", "../data.csv", "text/csv", 10)
  gate.download(item, tab)
  item.progress("123")
  expect(gate.transfers("s1")?.[0]).toMatchObject({ name: "data.csv", received: 3, total: 10, status: "receiving" })
  item.progress("12345")
  expect(changes).toEqual(["s1", "s1"])
  expect(gate.transfers("s2")).toBeUndefined()
  expect(JSON.stringify(gate.transfers("s1"))).not.toContain("private")
  item.complete("1234567890")
  await until(() => changes.length === 3)
  expect(gate.transfers("s1")?.[0]).toMatchObject({ path: path.join(tmp, "Downloads", "data.csv"), status: "saved" })
  const failed = new FakeItem("https://example.org/report", "report")
  gate.download(failed, tab)
  failed.cancel()
  await until(() => changes.length === 5)
  expect(gate.transfers("s1")?.[0]).toMatchObject({ status: "failed", error: "cancelled" })
  const late = new FakeItem("https://example.org/today", "today")
  gate.download(late, tab)
  gate.clearTransfers("s1")
  late.cancel()
  await clock.advance(500)
  expect(gate.transfers("s1")).toBeUndefined()
})

test("the list stays bounded, including rejected downloads and captures", async () => {
  const tab = new FakeContents()
  const gate = make({ sessionOf: () => "s1" })
  controlled.add("s1")
  for (let i = 0; i < 23; i++) {
    gate.download(new FakeItem("https://example.org/file", "big-" + i, "image/png", DOWNLOAD_MAX_BYTES + 1), tab)
  }
  const file = await gate.savePersonFile("figure", "png", Buffer.from("image"), "s1")
  expect(gate.transfers("s1")).toHaveLength(20)
  expect(gate.transfers("s1")?.[0]).toMatchObject({ status: "saved", path: file, name: "figure.png" })
  expect(gate.transfers("s1")?.[1]).toMatchObject({ status: "failed", error: "size" })
  gate.clearTransfers()
  expect(gate.transfers("s1")).toBeUndefined()
})

test("the pane's Download this file is the person's outside an agent window, and answers its caller only", async () => {
  const told: unknown[] = []
  const gate = make({
    sessionOf: () => "s1",
    control: { has: (sessionID: string) => controlled.has(sessionID), idle: () => true },
    onPersonDownload: (o: unknown) => told.push(o),
  })
  const tab = new FakeContents()
  // The agent drove this tab and its window closed: no input of the person's since.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())()
  await clock.advance(2_000)
  const asked = gate.expectPersonDownload(tab, "https://unknown.net/paper.pdf")
  const item = new FakeItem("https://unknown.net/paper.pdf", "paper.pdf", "application/pdf")
  gate.download(item, tab)
  expect(item.paused).toBe(false)
  item.complete("%PDF")
  expect(await asked).toEqual({ ok: true, path: path.join(tmp, "Downloads", "paper.pdf") })
  expect(gate.take("s1")).toEqual([])
  expect(gate.report("s1")).toEqual({})
  expect(gate.transfers("s1")?.[0]).toMatchObject({ status: "saved", name: "paper.pdf" })
  // Told once, to the caller: not also as a download of the person's.
  expect(told).toEqual([])
  // Over the cap: the caller hears why.
  const big = gate.expectPersonDownload(tab, "https://unknown.net/big.bin")
  const huge = new FakeItem("https://unknown.net/big.bin", "big.bin")
  gate.download(huge, tab)
  huge.progress("partial", DOWNLOAD_MAX_BYTES + 1)
  expect(await big).toEqual({ ok: false, error: "size" })
  // No download at all: false after the wait.
  const none = gate.expectPersonDownload(tab, "https://unknown.net/none")
  await clock.advance(60_000)
  expect(await none).toBe(false)
})

test("a pop-up a page opens on a timer after the agent's click, and a rebuilt tab, keep the agent's mark", async () => {
  const outcomes: unknown[] = []
  const gate = make({
    sessionOf: () => "s1",
    control: { has: () => false, idle: () => true },
    onPersonDownload: (o: unknown) => outcomes.push(o),
  })
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())()
  await clock.advance(5_000)
  // setTimeout(() => window.open(fileURL), 5000): the pop-up comes after the window closed.
  const popup = new FakeContents()
  gate.inherit(tab, popup)
  const timed = new FakeItem("https://unknown.net/setup.exe", "setup.exe")
  gate.download(timed, popup)
  expect(timed.cancelled).toBe(true)
  await until(() => outcomes.length === 1)
  expect(outcomes[0]).toEqual({ ok: false, error: "unconfirmed" })
  // The person's own click in the pop-up makes its downloads theirs.
  popup.emit("before-mouse-event", {}, { type: "mouseDown", x: 1, y: 1 })
  const clicked = new FakeItem("https://unknown.net/a.csv", "a.csv")
  gate.download(clicked, popup)
  expect(clicked.cancelled).toBe(false)

  // A pop-up of a tab the agent never drove is the person's.
  const mine = new FakeContents()
  const minePopup = new FakeContents()
  gate.inherit(mine, minePopup)
  const free = new FakeItem("https://unknown.net/b.csv", "b.csv")
  gate.download(free, minePopup)
  expect(free.cancelled).toBe(false)

  // An unloaded tab rebuilt with new contents keeps the mark, and input there still clears it.
  const rebuilt = new FakeContents()
  gate.carry(tab, rebuilt)
  const again = new FakeItem("https://unknown.net/c.exe", "c.exe")
  gate.download(again, rebuilt)
  expect(again.cancelled).toBe(true)
  rebuilt.emit("before-input-event", {}, { type: "keyDown", key: "a" })
  const typed = new FakeItem("https://unknown.net/d.csv", "d.csv")
  gate.download(typed, rebuilt)
  expect(typed.cancelled).toBe(false)
  // Nothing to carry from a tab without the mark.
  const plain = new FakeContents()
  gate.carry(mine, plain)
  const loose = new FakeItem("https://unknown.net/e.csv", "e.csv")
  gate.download(loose, plain)
  expect(loose.cancelled).toBe(false)
})

test("the pane's request never claims a download started inside an agent window, or in another tab", async () => {
  const gate = make({ sessionOf: () => "s1", control: { has: () => false, idle: () => true } })
  const tab = new FakeContents()
  const other = new FakeContents()
  const asked = gate.expectPersonDownload(tab, "https://unknown.net/a.pdf")
  // Another tab's download of the same address is not the one asked for (that
  // tab, never driven by the agent, saves it as the person's own).
  const elsewhere = new FakeItem("https://unknown.net/a.pdf", "a.pdf")
  gate.download(elsewhere, other)
  elsewhere.complete("other")
  await until(() => fs.existsSync(path.join(tmp, "Downloads", "a.pdf")))
  // In the asking tab, but while the agent's command drives it: the agent's, held.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const item = new FakeItem("https://unknown.net/a.pdf", "a.pdf")
  gate.download(item, tab)
  expect(item.paused).toBe(true)
  expect(gate.take("s1").map((p: any) => p.kind)).toEqual(["download"])
  await clock.advance(60_000)
  expect(await asked).toBe(false)
})

test("a download a page starts after the agent's click is the person's only after their own input in that tab", async () => {
  const outcomes: unknown[] = []
  const gate = make({
    sessionOf: () => "s1",
    control: { has: (sessionID: string) => controlled.has(sessionID), idle: () => true },
    onPersonDownload: (o: unknown, sessionID: unknown, contents: unknown) => outcomes.push([o, sessionID, contents]),
  })
  const tab = new FakeContents()
  // The agent clicks "your download starts in 5 s"; its window closes after the grace.
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  // Input while the agent's window is open is not the person's.
  tab.emit("before-mouse-event", {}, { type: "mouseDown", x: 1, y: 1 })
  close()
  await clock.advance(5_000)
  const timed = new FakeItem("https://unknown.net/setup.exe", "setup.exe")
  gate.download(timed, tab)
  expect(timed.cancelled).toBe(true)
  expect(gate.take("s1")).toEqual([])
  await until(() => outcomes.length === 1)
  expect(outcomes[0]).toEqual([{ ok: false, error: "unconfirmed" }, "s1", tab])
  expect(fs.readdirSync(path.join(tmp, "Downloads"))).toEqual([])

  // The person clicks in the tab themselves: their next download is theirs.
  tab.emit("before-mouse-event", {}, { type: "mouseDown", x: 1, y: 1 })
  const clicked = new FakeItem("https://unknown.net/data.csv", "data.csv")
  gate.download(clicked, tab)
  expect(clicked.cancelled).toBe(false)
  clicked.complete("a,b")
  await until(() => outcomes.length === 2)
  expect(outcomes[1]).toEqual([{ ok: true, path: path.join(tmp, "Downloads", "data.csv") }, "s1", tab])

  // The agent touches the tab again: back to asking for the person's input. A key press counts too.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())()
  await clock.advance(5_000)
  const again = new FakeItem("https://unknown.net/b.csv", "b.csv")
  gate.download(again, tab)
  expect(again.cancelled).toBe(true)
  tab.emit("before-input-event", {}, { type: "keyDown", key: "Enter" })
  const typed = new FakeItem("https://unknown.net/c.csv", "c.csv")
  gate.download(typed, tab)
  expect(typed.cancelled).toBe(false)

  // The person's own address-bar browsing in the tab counts as input too.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())()
  await clock.advance(5_000)
  gate.personInput(tab)
  const browsed = new FakeItem("https://unknown.net/d.csv", "d.csv")
  gate.download(browsed, tab)
  expect(browsed.cancelled).toBe(false)
})

test("an upload asks with the file and the site, and on allow sets the file input", async () => {
  const gate = make()
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  const file = path.join(project(), "data.csv")
  fs.writeFileSync(file, "a,b\n")
  gate.agentWindow("s1", tab, LISTS, [], project())
  await gate.upload("s1", tab, "#file", file, LISTS, project())
  const [pending] = gate.take("s1")
  expect(pending).toEqual({
    id: expect.any(String),
    kind: "upload",
    url: "https://approved.org/submit",
    host: "approved.org",
    file: { name: "data.csv", size: 4 },
  })
  expect(filesSet).toEqual([])
  await gate.answer(pending.id, true)
  // The private snapshot taken at hold time is set, not the project file.
  expect(filesSet).toEqual([{ contents: tab, selector: "#file", file: expect.any(String) }])
  expect(filesSet[0].file).not.toBe(file)
  expect(path.dirname(path.dirname(filesSet[0].file))).toBe(uploads())
  expect(fs.readFileSync(filesSet[0].file, "utf8")).toBe("a,b\n")
  // Denied: nothing is set, and its snapshot is gone.
  await gate.upload("s1", tab, "#file", file, LISTS, project())
  const [second] = gate.take("s1")
  expect(fs.readdirSync(uploads())).toHaveLength(2)
  await gate.answer(second.id, false)
  expect(filesSet.length).toBe(1)
  expect(fs.readdirSync(uploads())).toHaveLength(1)
  // The tab closes: the snapshot it was given is removed.
  tab.emit("destroyed")
  expect(fs.readdirSync(uploads())).toEqual([])
})

test("while the agent drives, the file chooser is intercepted after the first load and reported", async () => {
  const gate = make()
  const fresh = new FakeContents()
  fresh.url = ""
  fresh.loading = true
  const close = gate.agentWindow("s1", fresh, LISTS, [], project())
  await clock.flush()
  // Page domain calls hang before the first load (Task 2 spike g).
  expect(fresh.debugger.sent).toEqual([])
  fresh.url = "https://approved.org/"
  fresh.loading = false
  fresh.emit("did-finish-load")
  await clock.flush()
  expect(fresh.debugger.sent).toEqual([{ method: "Page.setInterceptFileChooserDialog", params: { enabled: true } }])
  fresh.debugger.emit("message", {}, "Page.fileChooserOpened", { mode: "selectSingle" })
  expect(gate.report("s1")).toEqual({ fileChooser: true })
  close()
  await clock.advance(1_000)
  expect(fresh.debugger.sent.at(-1)).toEqual({
    method: "Page.setInterceptFileChooserDialog",
    params: { enabled: false },
  })
  // With no window open a chooser is the person's: nothing is reported.
  fresh.debugger.emit("message", {}, "Page.fileChooserOpened", { mode: "selectSingle" })
  expect(gate.report("s1")).toEqual({})
})

// --- Fix round 1 ---------------------------------------------------------------

test("background requests pass inside a window: an XHR POST, a ping and a CORS preflight", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  expect(await gate.request(req(tab, "https://unknown.net/api", { method: "POST", resourceType: "xhr" }))).toEqual(PASS)
  expect(await gate.request(req(tab, "https://unknown.net/beacon", { method: "POST", resourceType: "ping" }))).toEqual(
    PASS,
  )
  expect(await gate.request(req(tab, "https://unknown.net/api", { method: "OPTIONS", resourceType: "xhr" }))).toEqual(
    PASS,
  )
  expect(gate.take("s1")).toEqual([])
})

test("an upload is not set when the tab has left the confirmed site", async () => {
  const gate = make()
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  const file = path.join(project(), "data.csv")
  fs.writeFileSync(file, "a,b\n")
  gate.agentWindow("s1", tab, LISTS, [], project())
  await gate.upload("s1", tab, "#file", file, LISTS, project())
  const [pending] = gate.take("s1")
  tab.url = "https://elsewhere.net/upload"
  await gate.answer(pending.id, true)
  expect(filesSet).toEqual([])
  expect(gate.report("s1")).toEqual({ errors: [expect.stringContaining("left the site")] })
})

test("a submit Allow does not outlive its command; browser_confirm keeps it", async () => {
  const gate = make()
  const tab = new FakeContents()
  const close = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const post = gate.request(req(tab, "https://approved.org/comment", { method: "POST" }))
  const [item] = gate.take("s1")
  const closeConfirm = gate.agentWindow("s1", tab, LISTS, [], project(), { confirm: true })
  await gate.answer(item.id, true)
  expect(await post).toEqual(PASS)
  // The confirm's own window: an auto-post that follows passes on that answer.
  expect(await gate.request(req(tab, "https://approved.org/comment", { method: "POST" }))).toEqual(PASS)
  close()
  closeConfirm()
  // A new command while the window is still open asks again.
  const next = gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const again = gate.request(req(tab, "https://approved.org/comment", { method: "POST" }))
  expect(await peek(again)).toBe("pending")
  expect(gate.take("s1").map((p: any) => p.kind)).toEqual(["submit"])
  next()
})

test("refusedInCall names the conversation: a host refused in one is not refused in another", async () => {
  const gate = make()
  const a = new FakeContents()
  const b = new FakeContents()
  gate.agentWindow("s1", a, LISTS, TYPED, project())
  gate.agentWindow("s2", b, LISTS, TYPED, project())
  const held = gate.request(req(a, "https://shared.net/"))
  await clock.advance(100)
  const [item] = gate.take("s1")
  await gate.answer(item.id, false)
  expect(await held).toEqual(CANCEL)
  expect(gate.refusedInCall("s1", "shared.net")).toBe(true)
  expect(gate.refusedInCall("s2", "shared.net")).toBe(false)
  const other = gate.request(req(b, "https://shared.net/"))
  await clock.advance(100)
  expect(await peek(other)).toBe("pending")
  expect(gate.take("s2").map((p: any) => p.host)).toEqual(["shared.net"])
})

test("the person's downloads reach a symlinked Downloads folder and one under a hidden folder, and report each outcome", async () => {
  const outcomes: { ok: boolean; path?: string; error?: string }[] = []
  const real = path.join(tmp, ".hidden", "real-downloads")
  fs.mkdirSync(real, { recursive: true })
  const link = path.join(tmp, "linked-downloads")
  fs.symlinkSync(real, link)
  let dir = link
  const sessions: unknown[] = []
  const gate = make({
    sessionOf: () => "s1",
    downloadsDir: () => dir,
    onPersonDownload: (o: any, sessionID: unknown) => {
      outcomes.push(o)
      sessions.push(sessionID)
    },
  })
  const tab = new FakeContents()
  controlled.add("s1")
  const one = new FakeItem("https://unknown.net/a.csv", "a.csv")
  gate.download(one, tab)
  one.complete("1")
  await until(() => outcomes.length === 1)
  expect(outcomes[0]).toEqual({ ok: true, path: path.join(real, "a.csv") })
  expect(fs.readFileSync(path.join(real, "a.csv"), "utf8")).toBe("1")
  // Straight into the hidden-parent folder too.
  dir = real
  const two = new FakeItem("https://unknown.net/a.csv", "a.csv")
  gate.download(two, tab)
  two.complete("2")
  await until(() => outcomes.length === 2)
  expect(outcomes[1]).toEqual({ ok: true, path: path.join(real, "a-2.csv") })
  // No partial or temporary file is left beside them.
  expect(fs.readdirSync(real).sort()).toEqual(["a-2.csv", "a.csv"])
  // A missing folder and the size cap are reported, not silent.
  dir = path.join(tmp, "missing")
  const three = new FakeItem("https://unknown.net/b.csv", "b.csv")
  gate.download(three, tab)
  three.complete("3")
  await until(() => outcomes.length === 3)
  expect(outcomes[2].ok).toBe(false)
  expect(outcomes[2].error).toBeString()
  dir = real
  const huge = new FakeItem("https://unknown.net/huge.iso", "huge.iso")
  gate.download(huge, tab)
  huge.progress("partial", DOWNLOAD_MAX_BYTES + 1)
  await until(() => outcomes.length === 4)
  expect(outcomes[3]).toEqual({ ok: false, error: "size" })
  // Each outcome names the conversation whose tab downloaded it.
  expect(sessions).toEqual(["s1", "s1", "s1", "s1"])
})

test("a name taken by a symlink is never written through", async () => {
  const gate = make({ sessionOf: () => "s1" })
  const tab = new FakeContents()
  controlled.add("s1")
  const victim = path.join(tmp, "victim.txt")
  fs.writeFileSync(victim, "keep")
  fs.symlinkSync(victim, path.join(tmp, "Downloads", "x.txt"))
  const item = new FakeItem("https://unknown.net/x.txt", "x.txt")
  gate.download(item, tab)
  item.complete("evil")
  await until(() => fs.existsSync(path.join(tmp, "Downloads", "x-2.txt")))
  await until(() => fs.existsSync(item.savePath) === false)
  expect(fs.readFileSync(victim, "utf8")).toBe("keep")
  expect(fs.readFileSync(path.join(tmp, "Downloads", "x-2.txt"), "utf8")).toBe("evil")
})

test("an agent window left open past the command timeout closes", async () => {
  const gate = make({ commandMs: 10 * 60_000 })
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project()) // never closed
  await clock.advance(10 * 60_000 + 1_000)
  expect(await gate.request(req(tab, "https://unknown.net/"))).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("nothing is gated or reported while the person has control, blocked sites included", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  controlled.add("s1")
  expect(await gate.request(req(tab, "https://blocked.com/"))).toEqual(PASS)
  expect(gate.report("s1")).toEqual({})
  expect(gate.refusedInCall("s1", "blocked.com")).toBe(false)
})

test("a destroyed tab's holds are settled as denied", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://unknown.net/"))
  await clock.advance(100)
  const item = new FakeItem("https://unknown.net/a.zip", "a.zip")
  gate.download(item, tab)
  item.progress("aa")
  expect(gate.take("s1").length).toBe(2)
  tab.emit("destroyed")
  expect(await held).toEqual(CANCEL)
  await clock.flush()
  expect(item.cancelled).toBe(true)
  expect(fs.existsSync(item.savePath)).toBe(false)
})

test("a request whose window is cancelled during the submit wait is cancelled; one whose window closed passes", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const waiting = gate.request(req(tab, "https://unknown.net/"))
  gate.cancelAll("s1", "person")
  await clock.advance(100)
  expect(await waiting).toEqual(CANCEL)
  const tab2 = new FakeContents()
  gate.agentWindow("s1", tab2, LISTS, TYPED, project())()
  await clock.advance(950)
  const late = gate.request(req(tab2, "https://unknown.net/"))
  await clock.advance(100)
  expect(await late).toEqual(PASS)
  expect(gate.take("s1")).toEqual([])
})

test("reports accumulate: two saves and two refusals in one command are all reported", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, { ...LISTS, blocked: ["blocked.com", "also-blocked.com"] }, TYPED, project())
  expect(await gate.request(req(tab, "https://blocked.com/"))).toEqual(CANCEL)
  expect(await gate.request(req(tab, "https://also-blocked.com/"))).toEqual(CANCEL)
  expect(await gate.request(req(tab, "https://blocked.com/again"))).toEqual(CANCEL)
  for (const name of ["a.pdf", "b.pdf"]) {
    const item = new FakeItem(`https://approved.org/${name}`, name, "application/pdf")
    gate.download(item, tab)
    item.complete(name)
    await until(() => fs.existsSync(item.savePath) === false)
  }
  await until(() => fs.existsSync(path.join(project(), "sources", "b.pdf")))
  await clock.flush()
  expect(gate.report("s1")).toEqual({
    refused: [
      { reason: "blocked", host: "blocked.com" },
      { reason: "blocked", host: "also-blocked.com" },
    ],
    saved: [path.join(project(), "sources", "a.pdf"), path.join(project(), "sources", "b.pdf")],
  })
})

test("the receiving folder is emptied when the gate starts, and a failed save leaves nothing in sources/", async () => {
  const temp = path.join(tmp, "userData", "web-downloads")
  fs.mkdirSync(temp, { recursive: true })
  fs.writeFileSync(path.join(temp, "orphan"), "left by a crash")
  const gate = make()
  expect(fs.readdirSync(temp)).toEqual([])
  expect(fs.statSync(temp).mode & 0o777).toBe(0o700)
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const item = new FakeItem("https://approved.org/p.pdf", "p.pdf", "application/pdf")
  gate.download(item, tab)
  // The received file vanishes before it is moved: the save fails cleanly.
  item.complete("x")
  fs.rmSync(item.savePath)
  const report = await nextReport(gate, "s1")
  expect(report.errors).toHaveLength(1)
  expect(fs.readdirSync(path.join(project(), "sources"))).toEqual([])
})

// --- Task 14 fix round 1: upload snapshots ----------------------------------------

test.skipIf(process.platform === "win32")(
  "a symlink swapped in after the hold uploads the original bytes",
  async () => {
    const gate = make()
    const tab = new FakeContents()
    tab.url = "https://approved.org/submit"
    const file = path.join(project(), "data.csv")
    fs.writeFileSync(file, "a,b\n")
    const secret = path.join(tmp, "userData", "Partitions", "Cookies")
    fs.mkdirSync(path.dirname(secret), { recursive: true })
    fs.writeFileSync(secret, "session=secret")
    gate.agentWindow("s1", tab, LISTS, [], project())
    await gate.upload("s1", tab, "#file", file, LISTS, project())
    const [pending] = gate.take("s1")
    // Swapped for a link to the web profile while the card is open.
    fs.rmSync(file)
    fs.symlinkSync(secret, file)
    await gate.answer(pending.id, true)
    expect(filesSet).toHaveLength(1)
    expect(fs.readFileSync(filesSet[0].file, "utf8")).toBe("a,b\n")
    expect(fs.lstatSync(filesSet[0].file).isSymbolicLink()).toBe(false)
    expect(fs.statSync(path.dirname(filesSet[0].file)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(uploads()).mode & 0o777).toBe(0o700)
  },
)

test.skipIf(process.platform === "win32")(
  "a symlink, a file outside the project or one in the web profile at hold time is refused",
  async () => {
    const gate = make()
    const tab = new FakeContents()
    tab.url = "https://approved.org/submit"
    const secret = path.join(tmp, "userData", "Partitions", "Cookies")
    fs.mkdirSync(path.dirname(secret), { recursive: true })
    fs.writeFileSync(secret, "session=secret")
    const link = path.join(project(), "data.csv")
    fs.symlinkSync(secret, link)
    const outside = path.join(tmp, "outside.csv")
    fs.writeFileSync(outside, "x")
    gate.agentWindow("s1", tab, LISTS, [], project())
    await expect(gate.upload("s1", tab, "#file", link, LISTS, project())).rejects.toThrow()
    await expect(gate.upload("s1", tab, "#file", outside, LISTS, project())).rejects.toThrow()
    // A project folder that holds the user data: the profile is still refused.
    await expect(gate.upload("s1", tab, "#file", secret, LISTS, tmp)).rejects.toThrow()
    await expect(gate.upload("s1", tab, "#file", project(), LISTS, project())).rejects.toThrow()
    expect(gate.take("s1")).toEqual([])
    expect(fs.existsSync(uploads()) ? fs.readdirSync(uploads()) : []).toEqual([])
  },
)

test("an upload hold that expires removes its snapshot", async () => {
  const gate = make()
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  const file = path.join(project(), "data.csv")
  fs.writeFileSync(file, "a,b\n")
  gate.agentWindow("s1", tab, LISTS, [], project())
  await gate.upload("s1", tab, "#file", file, LISTS, project())
  expect(fs.readdirSync(uploads())).toHaveLength(1)
  await clock.advance(HOLD)
  expect(fs.readdirSync(uploads())).toEqual([])
  expect(filesSet).toEqual([])
})

test("the upload folder is emptied when the gate starts", () => {
  fs.mkdirSync(path.join(uploads(), "old"), { recursive: true })
  fs.writeFileSync(path.join(uploads(), "old", "left.csv"), "x")
  make()
  expect(fs.readdirSync(uploads())).toEqual([])
})

// --- Task 14 fix round 2 ----------------------------------------------------------

test.skipIf(process.platform === "win32")(
  "a snapshot whose resolved path names another file than the one opened is refused",
  async () => {
    const tab = new FakeContents()
    tab.url = "https://approved.org/submit"
    const file = path.join(project(), "data.csv")
    const other = path.join(project(), "other.csv")
    fs.writeFileSync(file, "a,b\n")
    fs.writeFileSync(other, "x")
    // A native verifier must refuse a missing handle. The legacy fallback
    // checks that the resolved name still points to the same file.
    const fallback = make({ fdPath: null })
    fallback.agentWindow("s1", tab, LISTS, [], project())
    const checked = fallback.upload("s1", tab, "#file", file, LISTS, project())
    if (nativeFileChecks()) {
      await expect(checked).rejects.toThrow("could not be verified")
      expect(fallback.take("s1")).toEqual([])
    } else {
      await checked
      expect(fallback.take("s1")).toHaveLength(1)
    }
    // A resolution that lands on another file (a parent link swapped in between) is refused.
    const swapped = make({ fdPath: async () => fs.realpathSync(other) })
    swapped.agentWindow("s2", tab, LISTS, [], project())
    await expect(swapped.upload("s2", tab, "#file", file, LISTS, project())).rejects.toThrow("changed")
    expect(swapped.take("s2")).toEqual([])
  },
)

test("an upload over the size cap is refused before anything is copied", async () => {
  expect(UPLOAD_MAX_BYTES).toBe(512 * 1024 * 1024)
  const gate = make()
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  const file = path.join(project(), "huge.bin")
  fs.writeFileSync(file, "")
  // Sparse: nothing is written to disk.
  fs.truncateSync(file, UPLOAD_MAX_BYTES + 1)
  gate.agentWindow("s1", tab, LISTS, [], project())
  await expect(gate.upload("s1", tab, "#file", file, LISTS, project())).rejects.toThrow("too large to upload")
  expect(gate.take("s1")).toEqual([])
  expect(fs.readdirSync(uploads())).toEqual([])
})

test("a take-over or the command ending during the copy leaves no card and no snapshot", async () => {
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  const file = path.join(project(), "data.csv")
  fs.writeFileSync(file, "a,b\n")
  // The person takes control while the file is being snapshotted.
  const taken = make({
    fdPath: async () => {
      controlled.add("s1")
      return fs.realpathSync(file)
    },
  })
  taken.agentWindow("s1", tab, LISTS, [], project())
  expect(await taken.upload("s1", tab, "#file", file, LISTS, project())).toBeUndefined()
  expect(taken.take("s1")).toEqual([])
  expect(fs.readdirSync(uploads())).toEqual([])

  // The command's window closes while the file is being snapshotted.
  let close = () => {}
  const ended = make({
    fdPath: async () => {
      close()
      return fs.realpathSync(file)
    },
  })
  const other = new FakeContents()
  other.url = "https://approved.org/submit"
  close = ended.agentWindow("s2", other, LISTS, [], project())
  expect(await ended.upload("s2", other, "#file", file, LISTS, project())).toBeUndefined()
  expect(ended.take("s2")).toEqual([])
  expect(fs.readdirSync(uploads())).toEqual([])
})

test("the agent's own download that starts after the person took control is cancelled, never saved as theirs", async () => {
  const gate = make({ sessionOf: () => "s1" })
  const tab = new FakeContents()
  const url = "https://unknown.net/report.pdf"
  // The agent's command expected it; the person took control before it came.
  const expected = gate.expectDownload(tab, url)
  controlled.add("s1")
  const item = new FakeItem(url, "report.pdf", "application/pdf", 10)
  gate.download(item, tab)
  expect(item.cancelled).toBe(true)
  expect(await expected).toBe(true)
  expect(fs.readdirSync(path.join(tmp, "Downloads"))).toEqual([])
  expect(gate.take("s1")).toEqual([])
})

test("after a take-over, the person's download of the link the agent expected is theirs, not cancelled", async () => {
  const gate = make({ sessionOf: () => "s1" })
  const tab = new FakeContents()
  const url = "https://unknown.net/report.pdf"
  // The agent's command expected the download; the person takes over before it came.
  const expected = gate.expectDownload(tab, url)
  controlled.add("s1")
  gate.cancelAll("s1", "person")
  expect(await expected).toBe(false)
  // The person clicks the same link: their own download, in their Downloads folder.
  const item = new FakeItem(url, "report.pdf", "application/pdf", 10)
  gate.download(item, tab)
  expect(item.cancelled).toBe(false)
  item.complete("%PDF-1.4 mine")
  await until(() => gate.transfers("s1")?.[0]?.status === "saved")
  expect(fs.readdirSync(path.join(tmp, "Downloads"))).toEqual(["report.pdf"])
})

test("driving says whether an agent window is open on the tab", async () => {
  const gate = make()
  const tab = new FakeContents()
  expect(gate.driving(tab)).toBe(false)
  const close = gate.agentWindow("s1", tab, LISTS, [], project())
  expect(gate.driving(tab)).toBe(true)
  close()
  clock.advance(60_000)
  await clock.flush()
  expect(gate.driving(tab)).toBe(false)
})

test("an upload snapshot copies at most the size checked, even when the file grows meanwhile", async () => {
  const file = path.join(project(), "data.csv")
  fs.writeFileSync(file, "a,b\n")
  const gate = make({
    // Called after the size check: the file grows here.
    fdPath: async () => {
      fs.appendFileSync(file, "x".repeat(4096))
      return fs.realpathSync(file)
    },
  })
  const tab = new FakeContents()
  tab.url = "https://approved.org/submit"
  gate.agentWindow("s1", tab, LISTS, [], project())
  await gate.upload("s1", tab, "#file", file, LISTS, project())
  const [pending] = gate.take("s1")
  expect(pending.file).toEqual({ name: "data.csv", size: 4 })
  await gate.answer(pending.id, true)
  expect(fs.readFileSync(filesSet[0].file, "utf8")).toBe("a,b\n")
})

test("an http site whose https failed is held as a site marked insecure, for the card", async () => {
  const gate = make()
  const tab = new FakeContents()
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request({ ...req(tab, "http://old.example/page"), insecure: true })
  await clock.advance(100)
  expect(await peek(held)).toBe("pending")
  expect(gate.take("s1")).toEqual([
    { id: expect.any(String), kind: "site", url: "http://old.example/page", host: "old.example", insecure: true },
  ])
})

test("B7: a refused navigation never commits: the tab is stopped first and keeps its page; a sub-frame is not", async () => {
  const told: string[] = []
  const gate = make({ onHolds: (sessionID: string) => told.push(sessionID) })
  const tab = Object.assign(new FakeContents(), {
    stops: 0,
    stop() {
      this.stops++
    },
  })
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://elsewhere.example/search?q=x"))
  await clock.advance(100)
  // While it waits, the pane is told, with the site it waits on.
  expect(gate.waiting("s1")).toEqual([
    { kind: "site", origin: "https://elsewhere.example", url: "https://elsewhere.example/search?q=x" },
  ])
  expect(told).toContain("s1")
  const [pending] = gate.take("s1")
  told.length = 0
  await gate.answer(pending.id, false)
  expect(await held).toEqual(CANCEL)
  expect(tab.stops).toBe(1)
  expect(gate.waiting("s1")).toEqual([])
  expect(told).toEqual(["s1"])
  // Refused at once (the host denied in this window): stopped too.
  expect(await gate.request(req(tab, "https://elsewhere.example/again"))).toEqual(CANCEL)
  expect(tab.stops).toBe(2)
  // A frame inside the page is not the tab's navigation: the page goes on loading.
  expect(
    await gate.request(req(tab, "https://elsewhere.example/f", { method: "POST", resourceType: "subFrame" })),
  ).toEqual(CANCEL)
  expect(tab.stops).toBe(2)
  // Stopped (the turn ends, or the person takes over) while one waits: stopped too, the pane told.
  const waiting = gate.request(req(tab, "https://third.example/x"))
  await clock.advance(100)
  expect(gate.waiting("s1").map((item) => item.origin)).toEqual(["https://third.example"])
  gate.cancelAll("s1", "stopped")
  expect(await waiting).toEqual(CANCEL)
  expect(tab.stops).toBe(3)
  expect(gate.waiting("s1")).toEqual([])
})

test("B9: the tab's last refused navigation is kept until a page commits", async () => {
  const gate = make()
  const tab = Object.assign(new FakeContents(), { stop() {} })
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  expect(gate.lastRefused(tab)).toBeUndefined()
  const held = gate.request(req(tab, "http://elsewhere.example/search?q=x"))
  await clock.advance(100)
  const [pending] = gate.take("s1")
  await gate.answer(pending.id, false)
  expect(await held).toEqual(CANCEL)
  expect(gate.lastRefused(tab)).toBe("http://elsewhere.example/search?q=x")
  // The plain page a tab shows when its first page was refused is not a page the tab moved to.
  tab.emit("did-navigate", {}, NOT_OPENED_PAGE)
  expect(gate.lastRefused(tab)).toBe("http://elsewhere.example/search?q=x")
  tab.emit("did-navigate", {}, "https://approved.org/next")
  expect(gate.lastRefused(tab)).toBeUndefined()
})

test("cleanup 2: a refusal is forgotten when a newer main-frame navigation starts or the tab fails for another reason", async () => {
  const gate = make()
  const refuse = async (tab: FakeContents, url: string) => {
    const held = gate.request(req(tab, url))
    await clock.advance(100)
    const [pending] = gate.take("s1")
    await gate.answer(pending.id, false)
    expect(await held).toEqual(CANCEL)
    expect(gate.lastRefused(tab)).toBe(url)
  }
  const tab = Object.assign(new FakeContents(), { stop() {} })
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  await refuse(tab, "http://elsewhere.example/a")
  // A sub-frame, a same-document move and the plain Not opened page start nothing new.
  tab.emit("did-start-navigation", { url: "https://frame.example/", isMainFrame: false, isSameDocument: false })
  tab.emit("did-start-navigation", { url: "https://approved.org/#x", isMainFrame: true, isSameDocument: true })
  tab.emit("did-start-navigation", { url: NOT_OPENED_PAGE, isMainFrame: true, isSameDocument: false })
  expect(gate.lastRefused(tab)).toBe("http://elsewhere.example/a")
  // A new main-frame navigation: whatever it ends in, it is not that refusal.
  tab.emit("did-start-navigation", { url: "https://dns-fails.example/", isMainFrame: true, isSameDocument: false })
  expect(gate.lastRefused(tab)).toBeUndefined()

  // A main-frame failure for another reason (DNS, certificate) replaces it too; a refusal's
  // own failure (ERR_BLOCKED_BY_CLIENT) or a stop (ERR_ABORTED) and a frame's failure do not.
  await refuse(tab, "http://second.example/b")
  tab.emit("did-fail-load", {}, -20, "ERR_BLOCKED_BY_CLIENT", "http://second.example/b", true)
  tab.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://second.example/b", true)
  tab.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://frame.example/", false)
  expect(gate.lastRefused(tab)).toBe("http://second.example/b")
  tab.emit("did-fail-provisional-load", {}, -202, "ERR_CERT_AUTHORITY_INVALID", "https://bad-cert.example/", true)
  expect(gate.lastRefused(tab)).toBeUndefined()
  await refuse(tab, "http://third.example/c")
  tab.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://dns-fails.example/", true)
  expect(gate.lastRefused(tab)).toBeUndefined()
})

test("C1: an https site allowed in a window never lets its http fallback through: the insecure fallback always asks", async () => {
  const gate = make()
  const tab = Object.assign(new FakeContents(), { stop() {} })
  // The act's window: a link to http://old.example, upgraded to https, is held.
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://old.example/page"))
  await clock.advance(100)
  const [pending] = gate.take("s1")
  expect(pending.kind).toBe("site")
  // The person allows https://old.example (the backend's confirm window: https approved, http not).
  gate.agentWindow("s1", tab, { ...LISTS, origins: [...LISTS.origins, "https://old.example"] }, TYPED, project(), {
    confirm: true,
  })
  await gate.answer(pending.id, true)
  expect(await held).toEqual(PASS)
  // https fails; the http fallback is asked about, with the insecure card.
  const fallback = gate.request(req(tab, "http://old.example/page", { insecure: true }))
  await clock.advance(100)
  const [asked] = gate.take("s1")
  expect(asked).toMatchObject({ kind: "site", url: "http://old.example/page", insecure: true })
  await gate.answer(asked.id, false)
  expect(await fallback).toEqual(CANCEL)
  // Refusing http does not refuse https in the same window: answers are per origin.
  const other = gate.request(req(tab, "https://old.example/other"))
  await clock.advance(100)
  expect(await other).toEqual(PASS)
})

test("C1: an http fallback asks even when the http origin is on the approved lists", async () => {
  const gate = make()
  const tab = Object.assign(new FakeContents(), { stop() {} })
  gate.agentWindow("s1", tab, { ...LISTS, origins: [...LISTS.origins, "http://old.example"] }, TYPED, project())
  const fallback = gate.request(req(tab, "http://old.example/page", { insecure: true }))
  await clock.advance(100)
  const [asked] = gate.take("s1")
  expect(asked).toMatchObject({ kind: "site", insecure: true })
  await gate.answer(asked.id, true)
  expect(await fallback).toEqual(PASS)
  // Allowed once in this window: its next request (a redirect) is not asked again.
  const next = gate.request(req(tab, "http://old.example/next", { insecure: true }))
  await clock.advance(100)
  expect(await next).toEqual(PASS)
})

test("B7: a refusal that settles after the tab moved on to another navigation does not stop that navigation", async () => {
  const gate = make()
  const tab = Object.assign(new FakeContents(), {
    stops: 0,
    stop() {
      this.stops++
    },
  })
  gate.agentWindow("s1", tab, LISTS, TYPED, project())
  const held = gate.request(req(tab, "https://elsewhere.example/a"))
  await clock.advance(100)
  const [pending] = gate.take("s1")
  // The person (or the page) starts another navigation while the first waits.
  const next = gate.request(req(tab, "https://approved.org/next"))
  await clock.advance(100)
  expect(await next).toEqual(PASS)
  await gate.answer(pending.id, false)
  expect(await held).toEqual(CANCEL)
  expect(tab.stops).toBe(0)
})
