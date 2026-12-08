import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "../../src/global"
import { Network } from "../../src/settings/network"
import { BrowserSettings } from "../../src/settings/browser"
import { BrowserSettingsRoutes } from "../../src/server/routes/settings/browser"

type Payload = { state: BrowserSettings.State; blocked: string[]; scholarly: string[] }

afterEach(async () => {
  await fs.rm(path.join(Global.Path.data, "settings", "browser.json"), { force: true })
  for (const host of (await Network.get()).blocked) await Network.unblock(host)
})

test("GET /settings/browser returns state, blocked hosts and the scholarly group; DELETE unblocks", async () => {
  const app = BrowserSettingsRoutes()
  await Network.block("login.uni.edu")
  await Network.block("tracker.example")

  const current = await app.request("/")
  expect(current.status).toBe(200)
  const payload = (await current.json()) as Payload
  expect(payload.state).toEqual({
    web: true,
    visuals: true,
    sites: [],
    scholarly: false,
    linkSites: [],
    researchRemoved: [],
    noticeDismissed: false,
  })
  expect(payload.blocked).toEqual(["login.uni.edu", "tracker.example"])
  expect(Array.isArray(payload.scholarly)).toBe(true)

  const removed = await app.request("/blocked/LOGIN.uni.edu.", { method: "DELETE" })
  expect(removed.status).toBe(200)
  expect(((await removed.json()) as Payload).blocked).toEqual(["tracker.example"])
  expect(await Network.isBlocked("login.uni.edu")).toBe(false)
  expect(await Network.isBlocked("tracker.example")).toBe(true)

  const invalid = await app.request("/blocked/127.0.0.1", { method: "DELETE" })
  expect(invalid.status).toBe(400)
})

test("PUT /settings/browser saves the whole state and rejects a non-canonical origin", async () => {
  const app = BrowserSettingsRoutes()
  const state = {
    web: false,
    visuals: true,
    sites: [{ origin: "https://proxy.uni.edu", subdomains: true }],
    scholarly: true,
    linkSites: [],
  }
  const update = await app.request("/", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state),
  })
  expect(update.status).toBe(200)
  const saved = { ...state, researchRemoved: [], noticeDismissed: false }
  expect(((await update.json()) as Payload).state).toEqual(saved)
  expect(await BrowserSettings.get()).toEqual(saved)

  const invalid = await app.request("/", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...state, sites: [{ origin: "https://proxy.uni.edu/path", subdomains: false }] }),
  })
  expect(invalid.status).toBe(400)
  expect(await BrowserSettings.get()).toEqual(saved)

  // A save from an earlier client, without the newer fields, keeps a removal and the notice.
  await BrowserSettings.set({ ...saved, researchRemoved: ["https://github.com"], noticeDismissed: true })
  const earlier = await app.request("/", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(state),
  })
  expect(((await earlier.json()) as Payload).state).toMatchObject({
    researchRemoved: ["https://github.com"],
    noticeDismissed: true,
  })
})

test("GET /settings/browser also serves the built-in research sites", async () => {
  const app = BrowserSettingsRoutes()
  const payload = (await (await app.request("/")).json()) as any
  expect(payload.research).toContainEqual({ origin: "https://arxiv.org", subdomains: true })
  expect(payload.research).toContainEqual({ origin: "https://github.com", subdomains: false })
  expect(payload.state.researchRemoved).toEqual([])
})
