import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import vectors from "../browser/fixture/site-match.json"
import addresses from "../browser/fixture/public-address.json"
import registrables from "../browser/fixture/registrable.json"
import { Sites } from "../../src/browser/sites"
import { checkStage, resetStage } from "../../../../frontend/desktop/src/visual/staging.mjs"
import {
  createRequestPolicy,
  createUpgrades,
  INSECURE_MS,
  prepareWebProfile,
  privateAddress,
  registrableDomain,
  SUFFIXES,
  refusedURL,
  siteOf,
  siteState,
  webPartition,
  UPGRADE_STALL_MS,
} from "../../../../frontend/desktop/src/visual/web-policy.mjs"

test("the partition is persistent only with a real keyring backend", () => {
  for (const b of ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"])
    expect(webPartition(b, "linux")).toEqual({ partition: "persist:openscience-web", persistent: true })
  for (const b of ["basic_text", "unknown", ""])
    expect(webPartition(b, "linux")).toEqual({ partition: "openscience-web", persistent: false })
})

test("Mac and Windows keep sign-ins only when native encryption is available", () => {
  for (const platform of ["darwin", "win32"] as const) {
    expect(webPartition("native", platform)).toEqual({ partition: "persist:openscience-web", persistent: true })
    expect(webPartition("unknown", platform)).toEqual({ partition: "openscience-web", persistent: false })
  }
})

test("the web session never changes the user agent or rewrites headers", () => {
  const dir = path.join(import.meta.dir, "../../../../frontend/desktop/src/visual")
  const session = fs.readFileSync(path.join(dir, "web-session.mjs"), "utf8")
  // A browser posing as another is refused by Google's sign-in; Electron's own agent (with `Electron/`) is kept.
  expect(session).not.toMatch(/setUserAgent|onBeforeSendHeaders|userAgent/i)
  expect(fs.readFileSync(path.join(dir, "web-policy.mjs"), "utf8")).not.toMatch(/chromeUserAgent|GOOGLE_SIGNIN/)
  for (const file of fs.readdirSync(dir)) {
    if (!file.startsWith("web-") || !file.endsWith(".mjs")) continue
    expect(fs.readFileSync(path.join(dir, file), "utf8")).not.toMatch(/onBeforeSendHeaders|setUserAgent/)
  }
})

test("local schemes, local names and the sidecar are refused", () => {
  for (const u of [
    "file:///etc/passwd",
    "openscience-visual://" + "a".repeat(32) + "/x.html",
    "devtools://devtools/x",
    "chrome://gpu",
    "chrome-extension://abc/x.html",
    "view-source:https://a.org",
    "http://localhost:4096/",
    "http://LOCALHOST./",
    "http://app.localhost/",
    "http://printer.local/",
    "http://127.0.0.1:4096/session",
    "ws://127.0.0.1:4096/events",
    "http://[::1]/",
    "http://192.168.1.1/",
  ])
    expect(refusedURL(u, "http://127.0.0.1:4096")).toBeDefined()
  expect(refusedURL("https://pubmed.ncbi.nlm.nih.gov/")).toBeUndefined()
  for (const u of [
    "http://example.org/",
    "wss://example.org/socket",
    "blob:https://example.org/5b1c",
    "data:text/plain,hi",
    "about:blank",
  ])
    expect(refusedURL(u, "http://127.0.0.1:4096")).toBeUndefined()
})

test("private, loopback, link-local, CGNAT, ULA and mapped addresses are private", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "169.254.1.1",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:192.168.0.1",
    "0.0.0.0",
    "::",
    "224.0.0.1",
    "ff02::1",
    "not an address",
  ])
    expect(privateAddress(ip)).toBe(true)
  for (const ip of ["93.184.215.14", "2606:2800:220:1:248:1893:25c8:1946", "::ffff:93.184.215.14"])
    expect(privateAddress(ip)).toBe(false)
})

test("shell and backend agree on which addresses are public, IPv6 forms that carry IPv4 included", () => {
  for (const ip of addresses.private) expect(privateAddress(ip), ip).toBe(true)
  for (const ip of addresses.public) expect(privateAddress(ip), ip).toBe(false)
})

test.each(vectors.map((v) => [v.name, v] as const))(
  "shell site matching agrees with the backend vectors: %s",
  (_name, vector) => {
    expect(siteState(vector.url, vector.lists)).toBe(vector.expect as "approved" | "blocked" | "unknown")
    if (vector.origin) expect(siteOf(vector.url)).toBe(vector.origin)
    else expect(() => siteOf(vector.url)).toThrow()
  },
)

function policy(addresses: Record<string, string[] | Error>, gateAnswer = { cancel: false }) {
  const resolved: string[] = []
  const gated: unknown[] = []
  let clock = 0
  const check = createRequestPolicy({
    sidecar: () => "http://127.0.0.1:4096",
    resolve: async (host: string) => {
      resolved.push(host)
      const answer = addresses[host]
      if (!answer || answer instanceof Error) throw answer ?? new Error("ERR_NAME_NOT_RESOLVED")
      return answer
    },
    gate: {
      request: async (details: unknown) => {
        gated.push(details)
        return gateAnswer
      },
    },
    now: () => clock,
  })
  return { check, resolved, gated, advance: (ms: number) => (clock += ms) }
}

test("hostless URLs (data:, blob:, about:blank) pass the request policy without host resolution", async () => {
  const { check, resolved, gated } = policy({})
  for (const url of ["data:image/png;base64,AAAA", "blob:https://example.org/5b1c", "about:blank"])
    expect(await check({ url, resourceType: "image" })).toEqual({ cancel: false })
  expect(resolved).toEqual([])
  expect(gated).toEqual([])
})

test("a refused URL is cancelled before any resolution or gate", async () => {
  const { check, resolved, gated } = policy({ localhost: ["93.184.215.14"] })
  for (const url of ["file:///etc/passwd", "http://localhost/", "http://127.0.0.1:4096/session"])
    expect(await check({ url, resourceType: "mainFrame" })).toEqual({ cancel: true })
  expect(resolved).toEqual([])
  expect(gated).toEqual([])
})

test("a host resolving to any private address, or failing to resolve, is cancelled", async () => {
  const { check, gated } = policy({
    "rebind.example": ["93.184.215.14", "10.0.0.5"],
    "mapped.example": ["::ffff:127.0.0.1"],
    "broken.example": new Error("ERR_NAME_NOT_RESOLVED"),
    "empty.example": [],
  })
  for (const host of ["rebind.example", "mapped.example", "broken.example", "empty.example", "unknown.example"])
    expect(await check({ url: `https://${host}/`, resourceType: "mainFrame" })).toEqual({ cancel: true })
  expect(gated).toEqual([])
})

test("frames of a public host go to the gate; its sub-resources pass", async () => {
  const { check, gated } = policy({ "example.org": ["93.184.215.14"] }, { cancel: true })
  const frame = { url: "https://example.org/a", resourceType: "mainFrame" }
  expect(await check(frame)).toEqual({ cancel: true })
  expect(await check({ url: "https://example.org/f", resourceType: "subFrame" })).toEqual({ cancel: true })
  expect(await check({ url: "https://example.org/x.js", resourceType: "script" })).toEqual({ cancel: false })
  expect(await check({ url: "wss://example.org/socket", resourceType: "webSocket" })).toEqual({ cancel: false })
  expect(gated).toHaveLength(2)
  expect(gated[0]).toBe(frame)
})

test("a gate that fails cancels the request", async () => {
  const check = createRequestPolicy({
    sidecar: () => undefined,
    resolve: async () => ["93.184.215.14"],
    gate: { request: () => Promise.reject(new Error("gone")) },
  })
  expect(await check({ url: "https://example.org/", resourceType: "mainFrame" })).toEqual({ cancel: true })
})

test("IP literals are judged without resolution", async () => {
  const { check, resolved } = policy({})
  expect(await check({ url: "http://93.184.215.14/x.png", resourceType: "image" })).toEqual({ cancel: false })
  expect(await check({ url: "http://[2606:2800:220:1:248:1893:25c8:1946]/", resourceType: "image" })).toEqual({
    cancel: false,
  })
  expect(await check({ url: "http://10.0.0.1/", resourceType: "image" })).toEqual({ cancel: true })
  expect(resolved).toEqual([])
})

test("a host's resolution is cached for 60 s", async () => {
  const { check, resolved, advance } = policy({ "example.org": ["93.184.215.14"] })
  const image = (url: string) => ({ url, resourceType: "image" })
  expect(await check(image("https://example.org/1"))).toEqual({ cancel: false })
  expect(await check(image("https://EXAMPLE.org./2"))).toEqual({ cancel: false })
  advance(59_999)
  expect(await check(image("https://example.org/3"))).toEqual({ cancel: false })
  expect(resolved).toEqual(["example.org"])
  advance(1)
  expect(await check(image("https://example.org/4"))).toEqual({ cancel: false })
  expect(resolved).toEqual(["example.org", "example.org"])
})

// The sidecar's sandbox masks only folders that exist when it starts, so the
// shell makes them first.
test.skipIf(process.platform === "win32")("the web profile folders exist, private, before the sidecar starts", () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openscience-web-profile-"))
  try {
    fs.mkdirSync(path.join(userData, "Partitions", "openscience-web"), { recursive: true })
    fs.writeFileSync(path.join(userData, "Partitions", "openscience-web", "Cookies"), "kept")
    fs.mkdirSync(path.join(userData, "web-state"), { mode: 0o755 })
    fs.writeFileSync(path.join(userData, "web-state", "signins.json"), '{"version":1,"hosts":["a.org"]}')
    // The record's old place, beside the folders: a leftover is removed.
    fs.writeFileSync(path.join(userData, "web-signins.json"), '{"version":1,"hosts":["old.org"]}')
    const profile = prepareWebProfile(userData)
    expect(profile.signIns).toBe(path.join(userData, "web-state", "signins.json"))
    expect(fs.existsSync(path.join(userData, "web-signins.json"))).toBe(false)
    fs.mkdirSync(path.join(userData, "web-uploads", "old"), { recursive: true })
    fs.writeFileSync(path.join(userData, "web-uploads", "old", "left.csv"), "x")
    prepareWebProfile(userData)
    // What an earlier run left to upload is gone.
    expect(fs.readdirSync(path.join(userData, "web-uploads"))).toEqual([])
    for (const name of ["Partitions", "web-downloads", "web-uploads", "web-state"]) {
      const stat = fs.statSync(path.join(userData, name))
      expect(stat.isDirectory()).toBe(true)
      expect(stat.mode & 0o777).toBe(0o700)
    }
    expect(fs.readFileSync(profile.signIns, "utf8")).toBe('{"version":1,"hosts":["a.org"]}')
    expect(fs.readFileSync(path.join(userData, "Partitions", "openscience-web", "Cookies"), "utf8")).toBe("kept")
    fs.rmSync(path.join(userData, "Partitions"), { recursive: true })
    prepareWebProfile(userData)
    expect(fs.statSync(path.join(userData, "Partitions")).mode & 0o777).toBe(0o700)
  } finally {
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

// A link planted at one of the folders would have the shell chmod, and then
// write sign-ins or downloads, through it into wherever it points.
test.skipIf(process.platform === "win32")(
  "a symlink planted at a web profile folder is replaced, its target untouched",
  () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openscience-web-profile-"))
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "openscience-web-elsewhere-"))
    try {
      fs.chmodSync(elsewhere, 0o755)
      for (const name of ["Partitions", "web-downloads", "web-uploads", "web-state"])
        fs.symlinkSync(elsewhere, path.join(userData, name))
      fs.symlinkSync(path.join(elsewhere, "gone"), path.join(userData, "web-signins.json"))
      const profile = prepareWebProfile(userData)
      for (const name of ["Partitions", "web-downloads", "web-uploads", "web-state"]) {
        const stat = fs.lstatSync(path.join(userData, name))
        expect(stat.isSymbolicLink()).toBe(false)
        expect(stat.isDirectory()).toBe(true)
        expect(stat.mode & 0o777).toBe(0o700)
      }
      expect(fs.existsSync(path.join(userData, "web-signins.json"))).toBe(false)
      expect(path.dirname(fs.realpathSync(path.dirname(profile.signIns)))).toBe(fs.realpathSync(userData))
      expect(fs.statSync(elsewhere).mode & 0o777).toBe(0o755)
      expect(fs.readdirSync(elsewhere)).toEqual([])
    } finally {
      fs.rmSync(userData, { recursive: true, force: true })
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")("a file where a web profile folder belongs is refused, not removed", () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openscience-web-profile-"))
  try {
    fs.writeFileSync(path.join(userData, "web-state"), "someone's file")
    expect(() => prepareWebProfile(userData)).toThrow("web-state")
    expect(fs.readFileSync(path.join(userData, "web-state"), "utf8")).toBe("someone's file")
  } finally {
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test("shell and backend agree on a host's registrable site", () => {
  expect(SUFFIXES).toEqual(Sites.SUFFIXES)
  for (const [host, site] of registrables) {
    expect(registrableDomain(host), host).toBe(site)
    expect(Sites.registrable(host), host).toBe(site)
  }
})

// B5: Chrome's HTTPS-Upgrades. An approved https site reached over http
// (arxiv.org's search 308s to http://) is the same site: the navigation goes
// to https before any check, and http is asked about only when https fails.

function upgrading(addresses: Record<string, string[]>) {
  const upgrades = createUpgrades({ now: () => clock.t })
  const clock = { t: 0 }
  const gated: any[] = []
  const resolved: string[] = []
  const check = createRequestPolicy({
    sidecar: () => "http://127.0.0.1:4096",
    resolve: async (host: string) => {
      resolved.push(host)
      return addresses[host] ?? []
    },
    gate: {
      request: async (details: unknown) => {
        gated.push(details)
        return { cancel: false }
      },
    },
    upgrades,
  })
  return { check, upgrades, gated, resolved, clock }
}

test("a top-level http navigation goes to https first: no site question, no lookup, for the http address", async () => {
  const { check, gated, resolved } = upgrading({ "arxiv.org": ["151.101.3.42"] })
  const hop = { url: "http://arxiv.org/search/?query=diffusion+models&source=header", resourceType: "mainFrame" }
  expect(await check(hop)).toEqual({
    cancel: false,
    redirectURL: "https://arxiv.org/search/?query=diffusion+models&source=header",
  })
  expect(gated).toEqual([])
  expect(resolved).toEqual([])
  // The https request comes back through and is judged as itself.
  const https = { url: "https://arxiv.org/search/?query=diffusion+models&source=header", resourceType: "mainFrame" }
  expect(await check(https)).toEqual({ cancel: false })
  expect(gated).toEqual([https])
  // :80 is the default port; a form posting over http is upgraded as well.
  expect(await check({ url: "http://arxiv.org:80/a", resourceType: "mainFrame", method: "POST" })).toMatchObject({
    redirectURL: "https://arxiv.org/a",
  })
})

test("what is not upgraded: other ports, IP literals, sub-frames, sub-resources, refused addresses", async () => {
  const { check } = upgrading({ "example.org": ["93.184.215.14"] })
  for (const details of [
    { url: "http://example.org:8080/", resourceType: "mainFrame" },
    { url: "http://93.184.215.14/", resourceType: "mainFrame" },
    { url: "http://example.org/frame", resourceType: "subFrame" },
    { url: "http://example.org/x.png", resourceType: "image" },
  ])
    expect((await check(details)) as { redirectURL?: string }).not.toHaveProperty("redirectURL")
  expect(await check({ url: "http://localhost/", resourceType: "mainFrame" })).toEqual({ cancel: true })
  expect(await check({ url: "http://10.0.0.1/", resourceType: "mainFrame" })).toEqual({ cancel: true })
})

test("https that fails falls back to http once, asked about as an insecure site; an aborted load does not", async () => {
  const { check, upgrades, gated } = upgrading({ "old.example": ["93.184.215.14"] })
  await check({ url: "http://old.example/page", resourceType: "mainFrame" })
  // A stopped load (ERR_ABORTED) is not a failure of https.
  expect(upgrades.failed("https://old.example/page", -3)).toBeUndefined()
  await check({ url: "http://old.example/page", resourceType: "mainFrame" })
  // A connection or certificate error is: the http address is loaded instead, and stays http.
  expect(upgrades.failed("https://old.example/page", -200)).toBe("http://old.example/page")
  expect(upgrades.failed("https://old.example/page", -200)).toBeUndefined()
  const http = { url: "http://old.example/page", resourceType: "mainFrame" }
  expect(await check(http)).toEqual({ cancel: false })
  expect(gated).toEqual([{ ...http, insecure: true }])
  expect(upgrades.insecure("http://old.example/other")).toBe(true)
  expect(upgrades.insecure("https://old.example/other")).toBe(false)
})

test("an https page that sends the same address back to http (a loop) falls back to http, asked about", async () => {
  const { check, upgrades, clock } = upgrading({ "loop.example": ["93.184.215.14"] })
  const http = { url: "http://loop.example/", resourceType: "mainFrame" }
  expect(((await check(http)) as { redirectURL?: string }).redirectURL).toBe("https://loop.example/")
  clock.t += 100
  // Not committed yet, and here again: the https site redirected back.
  expect(((await check(http)) as { redirectURL?: string }).redirectURL).toBeUndefined()
  expect(upgrades.insecure(http.url)).toBe(true)
})

test("a committed upgrade is done: the same http address later is upgraded again, not taken for a loop", async () => {
  const { check, upgrades, clock } = upgrading({ "fine.example": ["93.184.215.14"] })
  const http = { id: 1, url: "http://fine.example/", resourceType: "mainFrame" }
  expect(((await check(http)) as { redirectURL?: string }).redirectURL).toBe("https://fine.example/")
  upgrades.committed("https://fine.example/")
  clock.t += 100
  expect(((await check({ ...http, id: 2 })) as { redirectURL?: string }).redirectURL).toBe("https://fine.example/")
  // Nor is one whose load went elsewhere (another navigation, another request id).
  clock.t += 60_000
  expect(((await check({ ...http, id: 3 })) as { redirectURL?: string }).redirectURL).toBe("https://fine.example/")
})

// I1: a loop is the https site sending one navigation back to http (Chrome
// follows the redirect chain); the http mark it leaves is the tab's, for a while.

test("I1: the same http address asked again by another navigation (a retry, a second Enter, a held upgrade) is not a loop", async () => {
  const { check, upgrades, clock } = upgrading({ "slow.example": ["93.184.215.14"] })
  const first = { id: 1, webContentsId: 7, url: "http://slow.example/", resourceType: "mainFrame" }
  expect(((await check(first)) as { redirectURL?: string }).redirectURL).toBe("https://slow.example/")
  clock.t += 100
  const again = { ...first, id: 2 }
  expect(((await check(again)) as { redirectURL?: string }).redirectURL).toBe("https://slow.example/")
  expect(upgrades.insecure(first.url, 7)).toBe(false)
})

test("I1: a loop inside one navigation marks the host http for that tab only, and the mark expires", async () => {
  const { check, upgrades, clock } = upgrading({ "loop.example": ["93.184.215.14"] })
  const hop = { id: 5, webContentsId: 7, url: "http://loop.example/", resourceType: "mainFrame" }
  expect(((await check(hop)) as { redirectURL?: string }).redirectURL).toBe("https://loop.example/")
  // The https response redirects the same request back to the http address.
  expect(((await check(hop)) as { redirectURL?: string }).redirectURL).toBeUndefined()
  expect(upgrades.insecure(hop.url, 7)).toBe(true)
  // Another tab (another conversation) is not told by this page: it is upgraded.
  expect(upgrades.insecure(hop.url, 8)).toBe(false)
  expect(((await check({ ...hop, id: 6, webContentsId: 8 })) as { redirectURL?: string }).redirectURL).toBe(
    "https://loop.example/",
  )
  clock.t += INSECURE_MS
  expect(upgrades.insecure(hop.url, 7)).toBe(false)
})

test("I1: an upgrade held for minutes still falls back when https fails; a form post does not fall back by itself", async () => {
  const { check, upgrades, clock } = upgrading({ "old.example": ["93.184.215.14"], "other.example": ["93.184.215.14"] })
  await check({ id: 1, webContentsId: 7, url: "http://old.example/page", resourceType: "mainFrame" })
  clock.t += 3 * 60_000
  // An unrelated upgrade meanwhile (another tab's: one of this tab would supersede it, A2) does not drop it.
  await check({ id: 2, webContentsId: 8, url: "http://other.example/", resourceType: "mainFrame" })
  expect(upgrades.failed("https://old.example/page", -200, 7)).toBe("http://old.example/page")
  expect(upgrades.insecure("http://old.example/page", 7)).toBe(true)
  // A POST would lose its body as a GET reload: nothing is loaded, the host is
  // http for the tab, so sending it again is asked about as an insecure site.
  await check({ id: 3, webContentsId: 7, url: "http://other.example/form", resourceType: "mainFrame", method: "POST" })
  expect(upgrades.failed("https://other.example/form", -200, 7)).toBeUndefined()
  expect(upgrades.insecure("http://other.example/form", 7)).toBe(true)
})

// Chrome's fallback timer: an upgraded navigation whose https gets no
// response within UPGRADE_STALL_MS (a port 443 that drops packets) falls back
// to http, asked about as insecure; one that answers, however slowly, never does.

function stalling(addresses: Record<string, string[]>) {
  const clock = { t: 0 }
  const timers: { at: number; fn: () => void; done: boolean }[] = []
  const stalls: [number | undefined, string][] = []
  const upgrades = createUpgrades({
    now: () => clock.t,
    setTimer: (fn: () => void, ms: number) => {
      const timer = { at: clock.t + ms, fn, done: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer: any) => timer && (timer.done = true),
  })
  upgrades.onStall((tab: number | undefined, url: string) => stalls.push([tab, url]))
  const gated: any[] = []
  const check = createRequestPolicy({
    sidecar: () => "http://127.0.0.1:4096",
    resolve: async (host: string) => addresses[host] ?? [],
    gate: {
      request: async (details: unknown) => {
        gated.push(details)
        // The person takes a while to answer: the time at the gate is not the site's.
        clock.t += 10_000
        tick()
        return { cancel: false }
      },
    },
    upgrades,
  })
  const tick = () => {
    for (const timer of timers)
      if (!timer.done && timer.at <= clock.t) {
        timer.done = true
        timer.fn()
      }
  }
  const advance = (ms: number) => {
    clock.t += ms
    tick()
  }
  return { check, upgrades, gated, stalls, advance }
}

test("an upgraded navigation with no response in 3 s is stopped and falls back to http, asked about as insecure", async () => {
  const { check, upgrades, gated, stalls, advance } = stalling({ "dark.example": ["93.184.215.14"] })
  const http = { id: 1, webContentsId: 7, url: "http://dark.example/page", resourceType: "mainFrame" }
  await check(http)
  await check({ ...http, url: "https://dark.example/page" })
  advance(UPGRADE_STALL_MS - 1)
  expect(stalls).toEqual([])
  advance(1)
  expect(stalls).toEqual([[7, "https://dark.example/page"]])
  // The stop it asked for ends the load as ERR_ABORTED: a failure of https here.
  expect(upgrades.failed("https://dark.example/page", -3, 7)).toBe("http://dark.example/page")
  gated.length = 0
  await check({ ...http, id: 2 })
  expect(gated).toEqual([{ ...http, id: 2, insecure: true }])
})

test("an https site that answers, however slowly, is never dropped to http", async () => {
  const { check, upgrades, stalls, advance } = stalling({ "slow.example": ["93.184.215.14"] })
  const http = { id: 1, webContentsId: 7, url: "http://slow.example/", resourceType: "mainFrame" }
  await check(http)
  await check({ ...http, url: "https://slow.example/" })
  // Its headers come just before the timer; its body takes much longer.
  advance(UPGRADE_STALL_MS - 100)
  upgrades.responded({ id: 1 })
  advance(60_000)
  expect(stalls).toEqual([])
  // A stop of that load (the person's, a new navigation) is not a failure of https.
  expect(upgrades.failed("https://slow.example/", -3, 7)).toBeUndefined()
  expect(upgrades.insecure(http.url, 7)).toBe(false)
  // A redirect is a response too.
  await check({ ...http, id: 2 })
  await check({ ...http, id: 2, url: "https://slow.example/" })
  advance(1_000)
  upgrades.responded({ id: 2 })
  advance(60_000)
  expect(stalls).toEqual([])
})

test("A2: a tab's next main-frame request ends its earlier upgrades: a stale timer never stops a later navigation", async () => {
  const { check, stalls, advance } = stalling({ "dark.example": ["93.184.215.14"], "next.example": ["93.184.215.14"] })
  await check({ id: 1, webContentsId: 7, url: "http://dark.example/", resourceType: "mainFrame" })
  await check({ id: 1, webContentsId: 7, url: "https://dark.example/", resourceType: "mainFrame" })
  // The old page navigates (a click, a script) before 3 s: the stalled one is superseded.
  advance(1_000)
  await check({ id: 2, webContentsId: 7, url: "https://next.example/", resourceType: "mainFrame" })
  advance(10_000)
  expect(stalls).toEqual([])
  // Another tab's request ends nothing of this one.
  await check({ id: 3, webContentsId: 7, url: "http://dark.example/", resourceType: "mainFrame" })
  await check({ id: 3, webContentsId: 7, url: "https://dark.example/", resourceType: "mainFrame" })
  await check({ id: 4, webContentsId: 8, url: "https://next.example/", resourceType: "mainFrame" })
  // A sub-frame or a sub-resource of the same tab is no new navigation.
  await check({ id: 5, webContentsId: 7, url: "https://next.example/frame", resourceType: "subFrame" })
  await check({ id: 6, webContentsId: 7, url: "https://next.example/x.png", resourceType: "image" })
  advance(UPGRADE_STALL_MS)
  expect(stalls).toEqual([[7, "https://dark.example/"]])
})

test("the stall timer starts when https leaves the gate, and ends on commit, stop, take-over or tab close", async () => {
  const { check, upgrades, stalls, advance } = stalling({ "held.example": ["93.184.215.14"] })
  const at = (id: number, tab = 7) => ({
    id,
    webContentsId: tab,
    url: "http://held.example/",
    resourceType: "mainFrame",
  })
  const https = (id: number, tab = 7) => ({ ...at(id, tab), url: "https://held.example/" })
  // Held 10 s at the gate (stalling's gate): no stall from that time.
  await check(at(1))
  await check(https(1))
  expect(stalls).toEqual([])
  upgrades.committed("https://held.example/", 7)
  advance(10_000)
  expect(stalls).toEqual([])
  // Stopped: its failure ends it.
  await check(at(2))
  await check(https(2))
  upgrades.failed("https://held.example/", -3, 7)
  advance(10_000)
  expect(stalls).toEqual([])
  // Taken over, or the tab closed: its timers go.
  await check(at(3, 8))
  await check(https(3, 8))
  upgrades.drop(8)
  advance(10_000)
  expect(stalls).toEqual([])
})

test("B7: an upgrade the gate refused (stopped, or cancelled: ERR_BLOCKED_BY_CLIENT) never falls back to http", async () => {
  const { check, upgrades } = upgrading({ "refused.example": ["93.184.215.14"] })
  await check({ id: 1, webContentsId: 7, url: "http://refused.example/", resourceType: "mainFrame" })
  expect(upgrades.failed("https://refused.example/", -20, 7)).toBeUndefined()
  expect(upgrades.insecure("http://refused.example/", 7)).toBe(false)
  await check({ id: 2, webContentsId: 7, url: "http://refused.example/", resourceType: "mainFrame" })
  expect(upgrades.failed("https://refused.example/", -3, 7)).toBeUndefined()
  expect(upgrades.insecure("http://refused.example/", 7)).toBe(false)
})

test("re-review A: any commit in a tab ends that tab's pending upgrades (a redirect that landed elsewhere)", async () => {
  const { check, upgrades } = upgrading({ "a.example": ["93.184.215.14"] })
  await check({ id: 1, webContentsId: 7, url: "http://a.example/", resourceType: "mainFrame" })
  // The upgrade redirected and committed https://a.example/home.
  upgrades.committed("https://a.example/home", 7)
  // A later failing load of exactly https://a.example/ is not an upgrade: no fallback.
  expect(upgrades.failed("https://a.example/", -200, 7)).toBeUndefined()
  expect(upgrades.insecure("http://a.example/", 7)).toBe(false)
})

test("re-review 3: an open of a host the tab fell back to http for tries https again", async () => {
  const { check, upgrades } = upgrading({ "old.example": ["93.184.215.14"] })
  await check({ id: 1, webContentsId: 7, url: "http://old.example/", resourceType: "mainFrame" })
  expect(upgrades.failed("https://old.example/", -200, 7)).toBe("http://old.example/")
  expect(upgrades.insecure("http://old.example/x", 7)).toBe(true)
  upgrades.forget("http://old.example/x", 7)
  expect(upgrades.insecure("http://old.example/x", 7)).toBe(false)
  expect(
    ((await check({ id: 2, webContentsId: 7, url: "http://old.example/x", resourceType: "mainFrame" })) as any)
      .redirectURL,
  ).toBe("https://old.example/x")
})

test("the browser refuses replacement staging folders and checks privacy again before use", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "web-stage-"))
  try {
    for (const direction of ["download", "upload"]) {
      const stage = path.join(tmp, "private fixture " + direction)
      resetStage(stage)
      checkStage(stage, direction)
      if (process.platform === "win32") {
        const inherited = path.join(stage, "inherited")
        fs.mkdirSync(inherited)
        expect(() => checkStage(inherited, direction)).toThrow("not private")
      } else {
        fs.chmodSync(stage, 0o755)
        expect(() => checkStage(stage, direction)).toThrow("not private")
        fs.chmodSync(stage, 0o700)
        const linked = path.join(tmp, "linked " + direction)
        fs.symlinkSync(stage, linked)
        expect(() => checkStage(linked, direction)).toThrow("not private")
      }
      fs.rmSync(stage, { recursive: true })
      fs.writeFileSync(stage, "preserved")
      expect(() => checkStage(stage, direction)).toThrow("not private")
      expect(fs.readFileSync(stage, "utf8")).toBe("preserved")
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
