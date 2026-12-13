import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { BrowserSettings } from "../../src/settings/browser"
import { Global } from "../../src/global"
import { Sites } from "../../src/browser/sites"

const file = path.join(Global.Path.data, "settings", "browser.json")

afterEach(async () => {
  await fs.rm(file, { force: true })
})

test("browser settings default to web on, visuals on, no sites, scholarly off", async () => {
  await fs.rm(file, { force: true })
  expect(await BrowserSettings.get()).toEqual({
    web: true,
    visuals: true,
    sites: [],
    scholarly: false,
    linkSites: [],
    researchRemoved: [],
    noticeDismissed: false,
  })
  expect(await Bun.file(file).exists()).toBe(false)
})

test("a malformed browser settings file turns web browsing off", async () => {
  for (const value of [
    "{",
    "[]",
    JSON.stringify({ version: 2, web: true, visuals: true, sites: [], scholarly: false, linkSites: [] }),
    JSON.stringify({ version: 1, web: "yes", visuals: true, sites: [], scholarly: false, linkSites: [] }),
    JSON.stringify({
      version: 1,
      web: true,
      visuals: true,
      sites: [{ origin: "https://example.org/path", subdomains: false }],
      scholarly: false,
      linkSites: [],
    }),
  ]) {
    await Bun.write(file, value)
    // Closed: browsing off, no sites, the research sites not approved either.
    expect(await BrowserSettings.get(), value).toEqual({
      web: false,
      visuals: true,
      sites: [],
      scholarly: false,
      linkSites: [],
      researchRemoved: Sites.RESEARCH.map((site) => site.origin),
      noticeDismissed: false,
    })
    expect(await Bun.file(file).text()).toBe(value)
  }
})

test("set persists a version 1 file readable only by the owner and round-trips", async () => {
  const state = {
    web: false,
    visuals: false,
    sites: [{ origin: "https://www.overleaf.com", subdomains: false }],
    scholarly: true,
    linkSites: ["https://arxiv.org"],
    researchRemoved: ["https://github.com"],
    noticeDismissed: true,
  }
  expect(await BrowserSettings.set(state)).toEqual(state)
  expect(await BrowserSettings.get()).toEqual(state)
  expect(await Bun.file(file).json()).toEqual({ version: 1, ...state })
  if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600)

  await expect(BrowserSettings.set({ ...state, linkSites: ["https://arxiv.org/abs"] })).rejects.toThrow()
  await expect(
    BrowserSettings.set({ ...state, sites: [{ origin: "file:///etc", subdomains: false }] }),
  ).rejects.toThrow()
  expect(await BrowserSettings.get()).toEqual(state)
})

test("allowSite stores the canonical origin once and keeps the subdomains flag", async () => {
  await BrowserSettings.allowSite("https://login.uni.edu", false)
  await BrowserSettings.allowSite("https://login.uni.edu", false)
  // An "and its subdomains" approval is stored on the offered parent domain's origin.
  await BrowserSettings.allowSite("https://proxy.uni.edu", true)
  // Approving the exact site again does not narrow an earlier subdomain approval.
  await BrowserSettings.allowSite("https://proxy.uni.edu", false)
  await BrowserSettings.allowSite("https://login.uni.edu", true)
  await BrowserSettings.allowSite("https://journal.example:8443", false)

  expect((await BrowserSettings.get()).sites).toEqual([
    { origin: "https://login.uni.edu", subdomains: true },
    { origin: "https://proxy.uni.edu", subdomains: true },
    { origin: "https://journal.example:8443", subdomains: false },
  ])

  for (const invalid of [
    "https://proxy.uni.edu/path",
    "https://proxy.uni.edu?x=1",
    "https://accounts.google.com@evil.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "proxy.uni.edu",
    "http://127.0.0.1",
    "http://localhost:3000",
    "https://[::1]",
    "http://192.168.0.10",
    "http://10.1.2.3",
    "http://172.20.0.1",
    "http://169.254.169.254",
    "https://93.184.216.34",
  ]) {
    await expect(BrowserSettings.allowSite(invalid, false), invalid).rejects.toThrow()
    await expect(BrowserSettings.allowLinkSite(invalid), invalid).rejects.toThrow()
  }

  expect((await BrowserSettings.removeSite("https://login.uni.edu")).sites).toEqual([
    { origin: "https://proxy.uni.edu", subdomains: true },
    { origin: "https://journal.example:8443", subdomains: false },
  ])
})

test("concurrent approvals are serialized so none is lost", async () => {
  const origins = Array.from({ length: 8 }, (_, index) => `https://site${index}.example`)
  await Promise.all(origins.map((origin) => BrowserSettings.allowSite(origin, false)))
  expect((await BrowserSettings.get()).sites.map((site) => site.origin).sort()).toEqual(origins.sort())
})

test("allowLinkSite adds a canonical origin once", async () => {
  await BrowserSettings.allowLinkSite("https://arxiv.org")
  const state = await BrowserSettings.allowLinkSite("https://arxiv.org")
  expect(state.linkSites).toEqual(["https://arxiv.org"])
  await expect(BrowserSettings.allowLinkSite("https://arxiv.org/abs/1")).rejects.toThrow()
})

test("allowSite and allowLinkSite store the canonical origin of a look-alike spelling", async () => {
  await BrowserSettings.allowSite("https://Proxy.Uni.edu.:443/", true)
  await BrowserSettings.allowSite("https://bücher.example", false)
  await BrowserSettings.allowLinkSite("HTTPS://ArXiv.org.")
  const state = await BrowserSettings.get()
  expect(state.sites).toEqual([
    { origin: "https://proxy.uni.edu", subdomains: true },
    { origin: "https://xn--bcher-kva.example", subdomains: false },
  ])
  expect(state.linkSites).toEqual(["https://arxiv.org"])
})

test("set refuses a non-canonical, local, private or IP-literal origin", async () => {
  const state = { web: true, visuals: true, sites: [], scholarly: false, linkSites: [] }
  for (const origin of [
    "https://Proxy.uni.edu",
    "https://proxy.uni.edu:443",
    "https://proxy.uni.edu.",
    "http://127.0.0.1",
    "http://localhost:3000",
    "https://[::1]",
    "http://192.168.1.1",
    "https://93.184.216.34",
  ]) {
    await expect(BrowserSettings.set({ ...state, sites: [{ origin, subdomains: false }] }), origin).rejects.toThrow()
    await expect(BrowserSettings.set({ ...state, linkSites: [origin] }), origin).rejects.toThrow()
  }
})

test("no change is built on the closed state of an unreadable file: allowSite, link sites and a panel save are refused", async () => {
  const value = JSON.stringify({
    version: 2,
    web: true,
    visuals: true,
    sites: [{ origin: "https://keep.example", subdomains: false }],
    scholarly: true,
    linkSites: [],
  })
  await Bun.write(file, value)
  const refused = /cannot be read, so it was not changed/
  await expect(BrowserSettings.allowSite("https://new.example", false)).rejects.toThrow(refused)
  await expect(BrowserSettings.allowLinkSite("https://new.example")).rejects.toThrow(refused)
  await expect(BrowserSettings.removeSite("https://keep.example")).rejects.toThrow(refused)
  await expect(BrowserSettings.set({ ...(await BrowserSettings.get()), visuals: false })).rejects.toThrow(refused)
  expect(await Bun.file(file).text()).toBe(value)
})

test("an earlier version 1 file without the newer fields still reads, with research defaults kept and the notice not yet dismissed", async () => {
  const earlier = { version: 1, web: true, visuals: true, sites: [], scholarly: false, linkSites: [] }
  await Bun.write(file, JSON.stringify(earlier))
  expect(await BrowserSettings.get()).toEqual({
    web: true,
    visuals: true,
    sites: [],
    scholarly: false,
    linkSites: [],
    researchRemoved: [],
    noticeDismissed: false,
  })
})

test("a removed research site and a dismissed notice persist through the panel's save", async () => {
  const state = await BrowserSettings.get()
  await BrowserSettings.set({
    ...state,
    researchRemoved: ["https://github.com", "https://github.com"],
    noticeDismissed: true,
  })
  expect(await BrowserSettings.get()).toMatchObject({ researchRemoved: ["https://github.com"], noticeDismissed: true })
  expect(await Bun.file(file).json()).toMatchObject({ researchRemoved: ["https://github.com"], noticeDismissed: true })
  // There is no separate writer for them: the panel and the pane save the whole state.
  expect("removeResearch" in BrowserSettings).toBe(false)
  expect("dismissNotice" in BrowserSettings).toBe(false)
})

test("a save that does not name the newer fields (an earlier client) keeps the stored removals and notice", async () => {
  await BrowserSettings.set({
    ...(await BrowserSettings.get()),
    researchRemoved: ["https://github.com"],
    noticeDismissed: true,
  })
  await BrowserSettings.set({ web: true, visuals: true, sites: [], scholarly: false, linkSites: [] })
  expect(await BrowserSettings.get()).toMatchObject({ researchRemoved: ["https://github.com"], noticeDismissed: true })
})
