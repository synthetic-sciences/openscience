import { expect, test } from "bun:test"
import { Provider } from "../../src/provider/provider"
import { Instance } from "../../src/project/instance"
import { SubagentBudget } from "../../src/session/subagent-budget"
import { SubagentDispatch } from "../../src/session/subagent-dispatch"
import { WorkerRecord } from "../../src/session/worker-record"
import { tmpdir } from "../fixture/fixture"
import { stressProviderConfig, STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL } from "../fixture/stress-provider"

// Catalog shape of Opus 5.5: $5 / $25 per 1M tokens, 64K output.
const opus = {
  cost: { input: 5, output: 25 },
  limit: { context: 200_000, output: 64_000 },
} as unknown as Provider.Model

async function within(fn: () => Promise<void>) {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({ directory: tmp.path, fn })
}

const worker = (
  sessionID: string,
  input: {
    route: "chatgpt" | "byok" | "managed"
    allocation?: number
    settings: SubagentBudget.Settings
    floor?: number
    resume?: boolean
    walletCap?: number
    assignmentID?: string
    modelID?: string
  },
) =>
  SubagentBudget.open({
    rootSessionID: "root",
    parentSessionID: "root",
    sessionID,
    assignmentID: input.assignmentID ?? `assignment-${sessionID}`,
    objective: "Compare sources",
    expectedOutput: "Findings and limitations",
    model: { providerID: "test", modelID: input.modelID ?? "model" },
    route: input.route,
    unit: input.route === "chatgpt" ? "tokens" : "usd",
    allocation: input.allocation,
    settings: input.settings,
    floor: input.floor,
    resume: input.resume,
    walletCap: input.walletCap,
  })

test("floor is three requests of the starting size and never above the default", async () => {
  // opus $5/$25 per 1M, 20K brief → 3 × (0.10 + 0.20) = $0.90
  expect(SubagentBudget.usd(SubagentBudget.floor({ model: opus, unit: "usd", inputTokens: 20_000 })).toFixed(2)).toBe(
    "0.90",
  )
  expect(SubagentBudget.floor({ model: opus, unit: "tokens", inputTokens: 20_000 })).toBe(84_000)
  const small = { ...opus, limit: { context: 32_000, output: 4_000 } } as unknown as Provider.Model
  expect(SubagentBudget.floor({ model: small, unit: "tokens", inputTokens: 20_000 })).toBe(72_000)
  await within(async () => {
    // A $2 pool's default grant is $0.50: the $0.90 floor gives way to it.
    const granted = await worker("a", {
      route: "byok",
      allocation: SubagentBudget.dollars(0.1),
      floor: SubagentBudget.dollars(0.9),
      settings: { usd: 2 },
    })
    expect(granted.limit).toBe(SubagentBudget.dollars(0.5))
  })
})

test("a small allocation is raised to the floor", async () => {
  await within(async () => {
    const granted = await worker("a", {
      route: "byok",
      allocation: SubagentBudget.dollars(0.1),
      floor: SubagentBudget.floor({ model: opus, unit: "usd", inputTokens: 20_000 }),
      settings: { usd: 10 },
    })
    expect(granted.limit).toBe(SubagentBudget.dollars(0.9))
    // A larger allocation is kept as asked.
    const raised = await worker("b", {
      route: "byok",
      allocation: SubagentBudget.dollars(3),
      floor: SubagentBudget.dollars(0.9),
      settings: { usd: 10 },
    })
    expect(raised.limit).toBe(SubagentBudget.dollars(3))
  })
})

test("no allocation gives a quarter of what is left", async () => {
  await within(async () => {
    const granted = await worker("a", { route: "byok", floor: SubagentBudget.dollars(0.9), settings: { usd: 10 } })
    expect(granted.limit).toBe(SubagentBudget.dollars(2.5))
  })
})

test("Wallet cap applies with bounded runs off and refuses once used", async () => {
  const settings = { enabled: false, walletCap: 1 }
  await within(async () => {
    expect(await SubagentBudget.initialize("root", settings, { capOnly: true })).toBe(false)
    const pool = (await SubagentBudget.inspect("root"))!
    expect(pool.enabled).toBe(false)
    expect(pool.capOnly).toBe(true)
    await worker("a", { route: "managed", allocation: SubagentBudget.dollars(1), walletCap: 1, settings })
    await SubagentBudget.reserve("a", "call", SubagentBudget.dollars(1))
    await SubagentBudget.settle("a", "call", SubagentBudget.dollars(1))
    await SubagentBudget.release("a")
    expect((await SubagentBudget.inspect("root"))!.walletSpent).toBe(SubagentBudget.dollars(1))
    await expect(worker("b", { route: "managed", walletCap: 1, settings })).rejects.toThrow(
      "Wallet cap reached for this conversation",
    )
    // A byok worker in the same conversation is not limited: it is not held in the pool at all.
    expect(await SubagentBudget.read("c")).toBeUndefined()
  })
})

test("a capOnly pool leaves non-Wallet workers unbounded, even after a resume off the Wallet", async () => {
  const config = stressProviderConfig("http://127.0.0.1:9/v1")
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const model = await Provider.getModel(STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL)
      const settings = { enabled: false, walletCap: 1 }
      await SubagentBudget.initialize("root", settings, { capOnly: true })
      await worker("a", { route: "managed", allocation: SubagentBudget.dollars(0.5), walletCap: 1, settings })
      await SubagentBudget.reserve("a", "call", SubagentBudget.dollars(0.2))
      await SubagentBudget.settle("a", "call", SubagentBudget.dollars(0.2))
      await SubagentBudget.release("a")
      await worker("a", { route: "byok", resume: true, assignmentID: "second", walletCap: 1, settings })
      expect(await SubagentBudget.read("a")).toBeUndefined()
      expect(
        await SubagentDispatch.prepare({
          sessionID: "a",
          model,
          route: "byok",
          inputTokens: 1_000_000,
          maxOutputTokens: 4000,
        }),
      ).toBeUndefined()
      // The Wallet stretch's spend still counts against the cap; its unused grant came back.
      const reopened = await worker("b", {
        route: "managed",
        allocation: SubagentBudget.dollars(0.8),
        walletCap: 1,
        settings,
      })
      expect(reopened.limit).toBe(SubagentBudget.dollars(0.8))
    },
  })
})

test("with bounded runs on a Wallet grant must fit both the dollar pool and the cap", async () => {
  await within(async () => {
    await expect(
      worker("a", { route: "managed", allocation: SubagentBudget.dollars(2), walletCap: 1, settings: { usd: 10 } }),
    ).rejects.toThrow("Wallet cap reached for this conversation")
    // The default grant shrinks to what the cap still allows.
    const granted = await worker("b", { route: "managed", walletCap: 1, settings: { usd: 10 } })
    expect(granted.limit).toBe(SubagentBudget.dollars(1))
    // Own-key workers ignore the cap.
    const own = await worker("c", { route: "byok", walletCap: 1, settings: { usd: 10 } })
    expect(own.limit).toBe(SubagentBudget.dollars(2.5))
  })
})

test("resume opens a grant in the other pool and returns the unused grant", async () => {
  const settings = { tokens: 400_000, usd: 10 }
  await within(async () => {
    await worker("a", { route: "chatgpt", allocation: 100_000, settings })
    await SubagentBudget.reserve("a", "call", 50_000)
    await SubagentBudget.settle("a", "call", 40_000)
    await SubagentBudget.release("a")
    const resumed = await worker("a", { route: "byok", resume: true, assignmentID: "second", settings })
    expect(resumed.unit).toBe("usd")
    expect(resumed.route).toBe("byok")
    expect(resumed.limit).toBe(SubagentBudget.dollars(2.5))
    const pool = (await SubagentBudget.inspect("root"))!
    // tokens grant 100K, spent 40K: the pool regains the other 60K and keeps the 40K spent.
    expect(SubagentBudget.available(pool, "tokens")).toBe(360_000)
    expect(SubagentBudget.available(pool, "usd")).toBe(SubagentBudget.dollars(7.5))
  })
})

test("a third resume is refused", async () => {
  await within(async () => {
    const entry = { providerID: "test", modelID: "model", route: "chatgpt" as const }
    await WorkerRecord.start({
      sessionID: "a",
      rootSessionID: "root",
      role: "fast",
      listRole: "fast",
      skipped: [],
      stretch: { entry, startedAt: 1, reason: "first in list" },
    })
    await WorkerRecord.resume("a", { entry: { ...entry, route: "byok" }, startedAt: 2, reason: "limit" })
    await WorkerRecord.resume("a", { entry: { ...entry, route: "managed" }, startedAt: 3, reason: "limit" })
    await expect(WorkerRecord.resume("a", { entry, startedAt: 4, reason: "limit" })).rejects.toThrow(/resume/i)
  })
})

test("ordinary continuation still refuses a route change", async () => {
  const settings = { tokens: 400_000, usd: 10 }
  await within(async () => {
    await worker("a", { route: "chatgpt", allocation: 100_000, settings })
    await SubagentBudget.release("a")
    await expect(worker("a", { route: "byok", assignmentID: "second", settings })).rejects.toMatchObject({
      reason: "route_changed",
    })
  })
})

test("dispatch allows a model change only onto the record's current stretch", async () => {
  const config = stressProviderConfig("http://127.0.0.1:9/v1")
  await using tmp = await tmpdir({ git: true, config })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const model = await Provider.getModel(STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL)
      await SubagentBudget.open({
        rootSessionID: "root",
        parentSessionID: "root",
        sessionID: "child",
        assignmentID: "task",
        objective: "test",
        expectedOutput: "report",
        model: { providerID: model.providerID, modelID: "earlier-model" },
        route: "local",
        unit: "tokens",
        allocation: 10_000,
        settings: { tokens: 20_000 },
      })
      const entry = { providerID: model.providerID, modelID: "earlier-model", route: "local" as const }
      await WorkerRecord.start({
        sessionID: "child",
        rootSessionID: "root",
        role: "deep",
        listRole: "deep",
        skipped: [],
        stretch: { entry, startedAt: 1, reason: "first in list" },
      })
      const ask = () =>
        SubagentDispatch.prepare({ sessionID: "child", model, route: "local", inputTokens: 10, maxOutputTokens: 100 })
      // Not the record's current stretch: refused as before.
      await expect(ask()).rejects.toMatchObject({ reason: "route_changed" })
      await SubagentBudget.release("child")
      await SubagentBudget.open({
        rootSessionID: "root",
        parentSessionID: "root",
        sessionID: "child",
        assignmentID: "resumed",
        objective: "test",
        expectedOutput: "report",
        model: { providerID: model.providerID, modelID: "earlier-model" },
        route: "local",
        unit: "tokens",
        allocation: 5_000,
        settings: { tokens: 20_000 },
        resume: true,
      })
      await WorkerRecord.resume("child", {
        entry: { providerID: model.providerID, modelID: model.id, route: "local" },
        startedAt: 2,
        reason: "limit",
      })
      expect(await ask()).toMatchObject({ maxOutputTokens: 100 })
    },
  })
})
