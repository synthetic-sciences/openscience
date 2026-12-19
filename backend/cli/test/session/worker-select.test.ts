import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "fs/promises"
import { Auth } from "../../src/auth"
import { WorkerSettings } from "../../src/config/worker-settings"
import { OpenScience } from "../../src/openscience"
import { Instance } from "../../src/project/instance"
import * as AccessRoute from "../../src/session/access-route"
import { RouteState } from "../../src/session/route-state"
import { WorkerSelect } from "../../src/session/worker-select"
import { tmpdir } from "../fixture/fixture"

type Entry = WorkerSelect.Entry
const job = { contextTokens: 1_000, hasImages: false }
const ok: WorkerSelect.Admit = async () => ({ ok: true })
const e = (providerID: string, modelID: string, route: Entry["route"] = "byok"): Entry => ({
  providerID,
  modelID,
  route,
})

const config = {
  enabled_providers: ["wk"],
  billing: { llm: "byok" as const },
  provider: {
    wk: {
      name: "Worker fixture",
      npm: "@ai-sdk/openai-compatible",
      env: [],
      options: { apiKey: "wk-fixture-only", baseURL: "https://example.invalid/v1" },
      models: {
        "opus-5-5": { name: "Opus 5.5", tool_call: true, limit: { context: 200_000, output: 4_096 } },
        kimi: { name: "Kimi", tool_call: true, limit: { context: 200_000, output: 4_096 } },
        notools: { name: "No Tools", tool_call: false, limit: { context: 200_000, output: 4_096 } },
        textonly: {
          name: "Text Only",
          tool_call: true,
          modalities: { input: ["text" as const], output: ["text" as const] },
          limit: { context: 200_000, output: 4_096 },
        },
      },
    },
  },
}

async function inProject(fn: () => Promise<void>) {
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({ directory: tmp.path, fn })
}

const cooled: string[] = []
afterEach(async () => {
  for (const key of cooled.splice(0)) await RouteState.clear(key)
  // Saved lists are global: left behind, they offer worker_status to every later test.
  await fs.rm(WorkerSettings.file(), { force: true })
})

test("fast with a configured list never falls through to deep", async () => {
  await inProject(async () => {
    const settings = { deep: [e("wk", "opus-5-5")], fast: [e("ghost", "glm-5.3")] }
    const error = await WorkerSelect.select({ role: "fast", job, settings, admit: ok }).catch((x) => x)
    expect(error).toBeInstanceOf(WorkerSelect.NoModel)
    expect(error.message).toStartWith("No fast model available: glm-5.3 · Your key (not connected).")
    expect(error.message).toEndWith("start it as role deep if it needs a stronger model.")
  })
})

test("an empty fast list borrows deep", async () => {
  await inProject(async () => {
    const opus = e("wk", "opus-5-5")
    const result = await WorkerSelect.select({ role: "fast", job, settings: { deep: [opus], fast: [] }, admit: ok })
    expect(result.entry).toMatchObject(opus)
  })
})

test("order dedupes by provider, model and route", () => {
  const a = e("wk", "kimi")
  expect(WorkerSelect.order("deep", { deep: [a, { ...a }, e("wk", "kimi", "managed")], fast: [] })).toHaveLength(2)
})

test("first passing entry in the person's order wins and earlier skips are reported", async () => {
  await inProject(async () => {
    const kimi = e("wk", "kimi")
    const key = RouteState.modelKey("wk", "kimi")
    cooled.push(key)
    await RouteState.cool({ key, until: Date.now() + 3_600_000, reason: "429", source: "retry_after" })
    const result = await WorkerSelect.select({
      role: "deep",
      job,
      settings: { deep: [kimi, e("wk", "opus-5-5")], fast: [] },
      admit: ok,
    })
    expect(result.entry.modelID).toBe("opus-5-5")
    expect(result.skipped[0]!.reason).toMatch(/^limit until \d\d:\d\d$/)
  })
})

test("a Wallet entry cooling after a Wallet stop gives the reason, not a time", async () => {
  await inProject(async () => {
    const spies = [
      spyOn(AccessRoute, "resolveCredentialSource").mockResolvedValue("managed"),
      spyOn(OpenScience, "getBalance").mockResolvedValue(10),
    ]
    cooled.push(RouteState.WALLET)
    await RouteState.cool({
      key: RouteState.WALLET,
      until: Date.now() + 600_000,
      reason: "Wallet empty or workspace limit reached",
      source: "wallet",
    })
    try {
      expect(await WorkerSelect.reject(e("wk", "kimi", "managed"), job)).toBe("Wallet empty or workspace limit reached")
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

test("entry whose route resolves differently is skipped", async () => {
  await inProject(async () => {
    expect(await WorkerSelect.reject(e("wk", "kimi", "managed"), job)).toBe("route changed (credential changed)")
  })
})

test("a model the catalog does not offer is skipped", async () => {
  await inProject(async () => {
    expect(await WorkerSelect.reject(e("wk", "missing"), job)).toBe("not offered on this route")
  })
})

test("admission failure moves to the next entry", async () => {
  await inProject(async () => {
    const result = await WorkerSelect.select({
      role: "deep",
      job,
      settings: { deep: [e("wk", "kimi"), e("wk", "opus-5-5")], fast: [] },
      admit: async (entry) =>
        entry.modelID === "kimi" ? { ok: false, reason: "Wallet cap reached for this conversation" } : { ok: true },
    })
    expect(result.entry.modelID).toBe("opus-5-5")
    expect(result.skipped[0]!.reason).toBe("Wallet cap reached for this conversation")
  })
})

test("capability and size checks", async () => {
  await inProject(async () => {
    expect(await WorkerSelect.reject(e("wk", "notools"), job)).toBe("cannot call tools")
    expect(await WorkerSelect.reject(e("wk", "notools"), job, "availability")).toBeUndefined()
    expect(await WorkerSelect.reject(e("wk", "textonly"), { contextTokens: 10, hasImages: true })).toBe(
      "cannot read images",
    )
    expect(await WorkerSelect.reject(e("wk", "textonly"), { contextTokens: 10, hasImages: true }, "availability")).toBe(
      undefined,
    )
    expect(await WorkerSelect.reject(e("wk", "opus-5-5"), { contextTokens: 170_000, hasImages: false })).toBe(
      "history too large for context",
    )
    expect(await WorkerSelect.reject(e("wk", "opus-5-5"), { contextTokens: 150_000, hasImages: false })).toBeUndefined()
  })
})

test("excluded entries are not considered", async () => {
  await inProject(async () => {
    const opus = e("wk", "opus-5-5")
    const result = await WorkerSelect.select({
      role: "deep",
      job,
      settings: { deep: [opus, e("wk", "kimi")], fast: [] },
      exclude: [opus],
      admit: ok,
    })
    expect(result.entry.modelID).toBe("kimi")
  })
})

test("a null route is filled in from the resolved credential", async () => {
  await inProject(async () => {
    await WorkerSettings.write({ version: 1, deep: [e("wk", "opus-5-5", null), e("wk", "kimi")], fast: [] } as never)
    const result = await WorkerSelect.select({
      role: "deep",
      job,
      settings: { deep: [e("wk", "opus-5-5", null)], fast: [] },
      admit: ok,
    })
    expect(result.entry.route).toBe("byok")
    const saved = (await WorkerSettings.read()).settings!
    expect(saved.deep!.map((x) => x.route)).toEqual(["byok", "byok"])
  })
})

test("label uses the catalog name and route label", async () => {
  await inProject(async () => {
    expect(await WorkerSelect.label(e("wk", "opus-5-5"))).toBe("Opus 5.5 · Your key")
    expect(await WorkerSelect.label(e("wk", "opus-5-5", "chatgpt"))).toBe("Opus 5.5 · Subscription")
  })
})

test("no candidates gives a readable message", async () => {
  await inProject(async () => {
    const error = await WorkerSelect.select({ role: "fast", job, settings: { deep: [], fast: [] }, admit: ok }).catch(
      (x) => x,
    )
    expect(error).toBeInstanceOf(WorkerSelect.NoModel)
    expect(error.message).toStartWith(
      "No fast model available: no models in your list are left to try. Do the work yourself,",
    )
  })
})

test("exclude matches an entry whose route is null", async () => {
  await inProject(async () => {
    const result = await WorkerSelect.select({
      role: "deep",
      job,
      settings: { deep: [e("wk", "opus-5-5", null), e("wk", "kimi")], fast: [] },
      exclude: [e("wk", "opus-5-5", "byok")],
      admit: ok,
    })
    expect(result.entry.modelID).toBe("kimi")
  })
})

test("subscription routes cool by account, others by model", async () => {
  const previous = await Auth.get("openai-codex")
  await Auth.set("openai-codex", { type: "oauth", access: "a", refresh: "r", expires: 0, accountId: "acct-1" })
  try {
    const entry = e("openai-codex", "sol", "chatgpt")
    expect(await WorkerSelect.coolingKey(entry, "chatgpt")).toBe(RouteState.accountKey("openai-codex", "acct-1"))
    expect(await WorkerSelect.coolingKey(entry, "subscription")).toBe(RouteState.accountKey("openai-codex", "acct-1"))
    expect(await WorkerSelect.coolingKey(entry, "managed")).toBe(RouteState.WALLET)
    expect(await WorkerSelect.coolingKey(entry, "byok")).toBe(RouteState.modelKey("openai-codex", "sol"))
  } finally {
    if (previous) await Auth.set("openai-codex", previous)
    else await Auth.remove("openai-codex")
  }
})
