import { afterEach, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { WorkerSettings } from "../../src/config/worker-settings"
import { Instance } from "../../src/project/instance"
import { WorkerStatus } from "../../src/session/worker-status"
import { WorkerSelect } from "../../src/session/worker-select"
import { ToolRegistry } from "../../src/tool/registry"
import { WorkerStatusTool } from "../../src/tool/worker-status"
import { tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await fs.rm(WorkerSettings.file(), { force: true })
})

const info: WorkerStatus.Info = {
  newer: false,
  roles: [
    {
      role: "deep",
      entries: [
        {
          label: "GPT-6.2 Sol · Subscription",
          route: "chatgpt",
          usage: { usedPercent: 37, windowMinutes: 10080, resetAt: new Date(2030, 11, 9, 14, 30).getTime() },
          next: true,
        },
        { label: "Opus 5.5 · Your key", route: "byok", price: { input: 5, output: 25 }, next: false },
        { label: "Sonnet 5.5 · Wallet", route: "managed", skipped: "not offered on this route", next: false },
      ],
    },
    {
      role: "fast",
      entries: [
        { label: "GLM 5.3 · Your key", route: "byok", price: { input: 0.6, output: 2.2 }, next: true },
        {
          label: "Kimi K3 · Wallet",
          route: "managed",
          price: { input: 0.6, output: 2.5 },
          cooling: {
            until: new Date(2030, 11, 9, 14, 30).getTime(),
            reason: "Wallet empty or workspace limit reached",
          },
          next: false,
        },
      ],
    },
  ],
  grants: { defaultUsd: "$2.50", floorUsd: "$0.68", model: "Opus 5.5 · Your key" },
  pools: { usdLeft: "$10.00", usdLimit: "$10", tokensLeft: 1_200_000, tokensLimit: 2_000_000 },
  walletCapLeft: "$5.00",
  walletBalance: "$42.10",
}

test("render shows next and then per role, grants, pools, cooling", () => {
  const text = WorkerStatus.render(info)
  expect(text).toBe(
    [
      "deep: next = GPT-6.2 Sol · Subscription — ChatGPT 37% of weekly limit, resets Dec 9 14:30",
      "      then = Opus 5.5 · Your key — $5 / $25 per 1M tokens in/out",
      "      then = Sonnet 5.5 · Wallet (costs you) (skipped: not offered on this route)",
      "fast: next = GLM 5.3 · Your key — $0.6 / $2.2 per 1M tokens in/out",
      "      then = Kimi K3 · Wallet — $0.6 / $2.5 per 1M tokens in/out (costs you)",
      "grants: default $2.50 on Opus 5.5 · Your key; floor $0.68 for a 5K brief",
      "pools: dollars $10.00 left of $10 · tokens 1.2M left of 2M · Wallet cap $5.00 left · Wallet balance $42.10",
      // A Wallet stop lifts when funds or the workspace limit change, not at a time.
      "cooling down: Kimi K3 · Wallet (Wallet empty or workspace limit reached)",
    ].join("\n"),
  )
})

test("a subscription cooldown keeps its time", () => {
  const until = new Date(2030, 11, 9, 14, 30).getTime()
  const text = WorkerStatus.render({
    newer: false,
    roles: [
      {
        role: "deep",
        entries: [
          {
            label: "GPT-6.2 Sol · Subscription",
            route: "chatgpt",
            cooling: { until, reason: "usage limit" },
            next: false,
          },
        ],
      },
    ],
  })
  expect(text).toEndWith("cooling down: GPT-6.2 Sol · Subscription until Dec 9 14:30 (usage limit)")
})

test("render omits pools when bounded runs are off but keeps the Wallet lines", () => {
  const text = WorkerStatus.render({ ...info, pools: undefined })
  expect(text).toContain("wallet: Wallet cap $5.00 left · Wallet balance $42.10")
  expect(text).not.toContain("pools:")
})

test("render says none are cooling and none available", () => {
  const text = WorkerStatus.render({
    newer: false,
    roles: [{ role: "deep", entries: [{ label: "A · Your key", route: "byok", next: false }] }],
  })
  expect(text).toContain("deep: next = none available now")
  expect(text).toEndWith("cooling down: none")
})

test("the tool is offered only when a list is non-empty, with a fixed description", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const model = { providerID: "test", modelID: "test" }
      const ids = async () => (await ToolRegistry.tools(model)).map((tool) => tool.id)
      expect(await ids()).not.toContain("worker_status")
      await WorkerSettings.write({
        version: 1,
        deep: [{ providerID: "wk", modelID: "m", route: "byok" }],
        fast: [],
      } as never)
      const tools = await ToolRegistry.tools(model)
      const tool = tools.find((item) => item.id === "worker_status")
      expect(tool?.description).toBe(
        "Show which model each worker role would use now, its price or subscription usage, the default grant, the pools and the Wallet cap. Figures can change before a worker starts; the app still decides.",
      )
      expect(WorkerStatusTool.id).toBe("worker_status")
    },
  })
})

test("read lists the entries of each role with next marking the first available", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await WorkerSettings.write({
        version: 1,
        deep: [{ providerID: "ghost", modelID: "m", route: "byok" }],
        fast: [],
      } as never)
      const result = await WorkerStatus.read({})
      expect(result.roles.map((role) => role.role)).toEqual(["deep", "fast"])
      // The fast list is empty, so it borrows the deep list; the entry's provider is not connected.
      expect(result.roles[0].entries).toHaveLength(1)
      expect(result.roles[0].entries[0].next).toBe(false)
      expect(result.roles[1].entries).toHaveLength(1)
    },
  })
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
        "opus-5-5": {
          name: "Opus 5.5",
          tool_call: true,
          cost: { input: 5, output: 25 },
          limit: { context: 200_000, output: 4_096 },
        },
      },
    },
  },
}
const opus = { providerID: "wk", modelID: "opus-5-5", route: "byok" }

test("read with bounded runs on reports grants and pools; the floor never exceeds the default", async () => {
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await WorkerSettings.write({
        version: 1,
        enabled: true,
        usd: 10,
        tokens: 2_000_000,
        deep: [opus],
        fast: [],
      } as never)
      const result = await WorkerStatus.read({})
      expect(result.roles[0].entries[0]).toMatchObject({
        label: "Opus 5.5 · Your key",
        route: "byok",
        next: true,
        price: { input: 5, output: 25 },
      })
      // Floor: 3 x (5K in at $5 + 4096 out at $25 per 1M) = $0.38, under the $2.50 default.
      expect(result.grants).toEqual({ defaultUsd: "$2.50", floorUsd: "$0.38", model: "Opus 5.5 · Your key" })
      expect(result.pools).toMatchObject({
        usdLeft: "$10.00",
        usdLimit: "$10",
        tokensLeft: 2_000_000,
        tokensLimit: 2_000_000,
      })
      expect(result.walletCapLeft).toBeUndefined()

      await WorkerSettings.write({ version: 1, enabled: true, usd: 1, deep: [opus], fast: [] } as never)
      const small = await WorkerStatus.read({})
      expect(small.grants).toEqual({ defaultUsd: "$0.25", floorUsd: "$0.25", model: "Opus 5.5 · Your key" })
    },
  })
})

test("read with bounded runs off keeps the Wallet cap line and no pools", async () => {
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await WorkerSettings.write({
        version: 1,
        enabled: false,
        deep: [opus, { providerID: "wk", modelID: "opus-5-5", route: "managed" }],
        fast: [],
      } as never)
      const result = await WorkerStatus.read({})
      expect(result.pools).toBeUndefined()
      expect(result.grants).toBeUndefined()
      expect(result.walletCapLeft).toBe("$5.00")
      expect(WorkerStatus.render(result)).toContain("wallet: Wallet cap $5.00 left")
    },
  })
})

test("read reports the Wallet balance in dollars, converting a cents reply", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json(
        { effective_balance_cents: 4210 },
        { headers: { "OpenScience-Funding-Protocol": "1", "OpenScience-Funding-Context": "personal" } },
      ),
  })
  const previous = process.env.OPENSCIENCE_API_BASE
  process.env.OPENSCIENCE_API_BASE = server.url.toString()
  try {
    await using tmp = await tmpdir({ git: true, config })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await WorkerSettings.write({
          version: 1,
          deep: [{ providerID: "wk", modelID: "opus-5-5", route: "managed" }],
          fast: [],
        } as never)
        const funding = { api_key: "osk_fixture_ws", user_id: "user_ws", account: "user_ws" }
        const result = await WorkerStatus.read({ funding })
        expect(result.walletBalance).toBe("$42.10")
        expect(WorkerStatus.render(result)).toContain("Wallet balance $42.10")
      },
    })
  } finally {
    server.stop(true)
    if (previous === undefined) delete process.env.OPENSCIENCE_API_BASE
    else process.env.OPENSCIENCE_API_BASE = previous
  }
})

test("read reports a worker.json saved by a newer version, even with empty lists", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect((await WorkerStatus.read({})).newer).toBe(false)
      await fs.mkdir(path.dirname(WorkerSettings.file()), { recursive: true })
      await Bun.write(WorkerSettings.file(), JSON.stringify({ version: 2, deep: [], fast: [] }))
      const result = await WorkerStatus.read({})
      expect(result.newer).toBe(true)
      expect(result.roles).toEqual([])
    },
  })
})

test("read with routes reports each connected model's route as selection resolves it", async () => {
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      // No lists yet: Settings still needs the routes to offer the first entry.
      const result = await WorkerStatus.read({ routes: true })
      const route = result.routes?.find((item) => item.providerID === "wk" && item.modelID === "opus-5-5")?.route
      expect(route).toBe("byok")
      const verdict = await WorkerSelect.check(
        { providerID: "wk", modelID: "opus-5-5", route: route! },
        { contextTokens: 0, hasImages: false },
      )
      expect(verdict).toEqual({ route: route! })
      // The main agent's readout does not pay for the per-model routes.
      expect((await WorkerStatus.read({})).routes).toBeUndefined()
    },
  })
})
