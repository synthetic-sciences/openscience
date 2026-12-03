import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Network } from "../../src/settings/network"
import { BrowserSettings } from "../../src/settings/browser"
import { BrowserGuard } from "../../src/browser/guard"
import { WebFetchTool } from "../../src/tool/webfetch"
import { Global } from "../../src/global"
import type { Tool } from "../../src/tool/tool"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { tmpdir } from "../fixture/fixture"

const realFetch = globalThis.fetch
const REFRAIN =
  "Do not try to reach the same result another way (not via web fetch, the terminal, another tab or another tool); explain what you couldn't do and ask."
const BLOCKED = `This site is blocked; the person can undo that in Settings > Browser. ${REFRAIN}`
const DENIED = `The person refused this. ${REFRAIN}`

type Request = Parameters<Tool.Context["ask"]>[0]

function context(sessionID: string, ask: Tool.Context["ask"]): Tool.Context {
  return {
    sessionID,
    messageID: "message_test",
    agent: "research",
    abort: new AbortController().signal,
    extra: {},
    messages: [],
    metadata: () => {},
    ask,
  }
}

// Records every request and every network call; a request whose permission is
// in `stop` fails, which ends the call before any socket is opened.
function harness(stop: string[] = []) {
  const asked: Request[] = []
  const fetched: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    fetched.push(url)
    if (url === "https://example.com/hop-blocked") {
      return new Response(null, { status: 302, headers: { Location: "https://blocked.example/x" } })
    }
    if (url === "https://example.com/hop-refused") {
      return new Response(null, { status: 302, headers: { Location: "https://refused.example/x" } })
    }
    if (url === "https://example.com/hop-out") {
      return new Response(null, { status: 302, headers: { Location: "https://example.org/x" } })
    }
    return new Response("fetched", { headers: { "content-type": "text/plain" } })
  }) as typeof fetch
  const ask: Tool.Context["ask"] = async (request) => {
    asked.push(request)
    if (stop.includes(request.permission)) throw new Error(`stopped at ${request.permission}`)
  }
  return { asked, fetched, ask }
}

async function run(sessionID: string, url: string, ask: Tool.Context["ask"]) {
  return (await WebFetchTool.init()).execute({ url, format: "text" }, context(sessionID, ask))
}

afterEach(async () => {
  globalThis.fetch = realFetch
  for (const id of ["ses_web_a", "ses_web_b"]) BrowserGuard.clear(id)
  await Network.unblock("blocked.example")
  await Network.set({ allowlistEnabled: false, enabled: ["package-management"], custom: [] })
  await fs.rm(path.join(Global.Path.data, "settings", "browser.json"), { force: true })
})

test("web fetch refuses a blocked host and a host refused in this conversation, with the refusal copy", async () => {
  for (const allowlistEnabled of [true, false]) {
    await Network.set({ allowlistEnabled, enabled: [], custom: ["example.com", "blocked.example"] })
    await Network.block("blocked.example")
    await BrowserGuard.refuse("ses_web_a", "refused.example")

    const probe = harness()
    await expect(run("ses_web_a", "https://Blocked.Example./paper", probe.ask)).rejects.toThrow(BLOCKED)
    await expect(run("ses_web_b", "https://blocked.example/paper", probe.ask)).rejects.toThrow(BLOCKED)
    await expect(run("ses_web_a", "https://refused.example/paper", probe.ask)).rejects.toThrow(DENIED)
    // Refused up front: no prompt, no request.
    expect(probe.asked).toEqual([])
    expect(probe.fetched).toEqual([])

    // A redirect into a blocked or refused host is refused at that hop.
    await expect(run("ses_web_a", "https://example.com/hop-blocked", probe.ask)).rejects.toThrow(BLOCKED)
    await expect(run("ses_web_a", "https://example.com/hop-refused", probe.ask)).rejects.toThrow(DENIED)
    expect(probe.fetched).toEqual(["https://example.com/hop-blocked", "https://example.com/hop-refused"])
    expect(probe.asked.map((request) => request.permission)).toEqual(["webfetch", "webfetch"])
  }
})

test("a host refused in one conversation is not refused in another", async () => {
  await Network.set({ allowlistEnabled: true, enabled: [], custom: [] })
  await BrowserGuard.refuse("ses_web_a", "refused.example")
  const probe = harness(["network"])
  await expect(run("ses_web_b", "https://refused.example/paper", probe.ask)).rejects.toThrow("stopped at network")
  expect(probe.asked.map((request) => request.permission)).toEqual(["network"])
})

test("after a signed-in read, web fetch asks web_egress for an unlisted host, not for a Network-listed one", async () => {
  await Network.set({ allowlistEnabled: true, enabled: [], custom: ["example.com"] })
  await BrowserGuard.markSignedInRead("ses_web_a")

  const unlisted = harness(["web_egress"])
  await expect(run("ses_web_a", "https://Unlisted.Example/data?q=1", unlisted.ask)).rejects.toThrow(
    "stopped at web_egress",
  )
  expect(unlisted.asked).toEqual([
    {
      permission: "web_egress",
      patterns: ["unlisted.example"],
      always: ["unlisted.example"],
      metadata: {
        url: "https://unlisted.example/data?q=1",
        network: { host: "unlisted.example" },
        egress: true,
      },
    },
  ])
  expect(unlisted.fetched).toEqual([])

  const listed = harness()
  expect((await run("ses_web_a", "https://example.com/paper", listed.ask)).output).toBe("fetched")
  expect(listed.asked.map((request) => request.permission)).toEqual(["webfetch"])

  // A redirect out of a listed host asks at that hop, once per host.
  const hop = harness()
  expect((await run("ses_web_a", "https://example.com/hop-out", hop.ask)).output).toBe("fetched")
  expect(hop.asked.map((request) => [request.permission, request.patterns])).toEqual([
    ["webfetch", ["https://example.com/hop-out"]],
    ["web_egress", ["example.org"]],
    ["network", ["example.org"]],
  ])

  // Another conversation without a signed-in read is unaffected.
  const other = harness(["network"])
  await expect(run("ses_web_b", "https://unlisted.example/data", other.ask)).rejects.toThrow("stopped at network")
  expect(other.asked.map((request) => request.permission)).toEqual(["network"])
})

test("after a signed-in read, a site on the browser's approved list does not ask web_egress", async () => {
  await Network.set({ allowlistEnabled: true, enabled: [], custom: [] })
  await BrowserGuard.markSignedInRead("ses_web_a")
  await BrowserSettings.allowSite("https://approved.example", false)
  await BrowserSettings.allowSite("https://ezproxy.uni.edu", true)

  for (const url of ["https://approved.example/a", "https://www-nature-com.ezproxy.uni.edu/a"]) {
    const probe = harness(["network"])
    await expect(run("ses_web_a", url, probe.ask)).rejects.toThrow("stopped at network")
    expect(
      probe.asked.map((request) => request.permission),
      url,
    ).toEqual(["network"])
  }

  // An approval is for its scheme: plain http still asks, for an exact site and under a subdomain grant.
  for (const url of ["http://approved.example/a", "http://www-nature-com.ezproxy.uni.edu/a"]) {
    const insecure = harness(["web_egress"])
    await expect(run("ses_web_a", url, insecure.ask), url).rejects.toThrow("stopped at web_egress")
  }
})

test("a worker shares its conversation's refused hosts and signed-in read", async () => {
  await Network.set({ allowlistEnabled: true, enabled: [], custom: ["example.com"] })
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const lead = await Session.create({})
      const worker = await Session.create({ parentID: lead.id })
      await BrowserGuard.refuse(lead.id, "refused.example")
      await BrowserGuard.markSignedInRead(lead.id)

      const refused = harness()
      await expect(run(worker.id, "https://refused.example/paper", refused.ask)).rejects.toThrow(DENIED)
      expect(refused.asked).toEqual([])

      const egress = harness(["web_egress"])
      await expect(run(worker.id, "https://unlisted.example/data", egress.ask)).rejects.toThrow("stopped at web_egress")
      expect(egress.asked.map((request) => request.permission)).toEqual(["web_egress"])
      BrowserGuard.clear(lead.id)
    },
  })
})

test("without a signed-in read, web fetch is unchanged", async () => {
  await Network.set({ allowlistEnabled: true, enabled: [], custom: ["example.com"] })
  const unlisted = harness(["network"])
  await expect(run("ses_web_a", "https://unlisted.example/data", unlisted.ask)).rejects.toThrow("stopped at network")
  expect(unlisted.asked.map((request) => request.permission)).toEqual(["network"])

  const hop = harness()
  expect((await run("ses_web_a", "https://example.com/hop-out", hop.ask)).output).toBe("fetched")
  expect(hop.asked.map((request) => request.permission)).toEqual(["webfetch", "network"])
})
