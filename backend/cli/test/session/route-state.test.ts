import { expect, test } from "bun:test"
import { RouteState } from "../../src/session/route-state"
import { CodexUsage } from "../../src/plugin/codex-usage"
import { Storage } from "../../src/storage/storage"

const usage = (percent: number, resetAt: number, has = false): CodexUsage.Info => ({
  plan: "prolite",
  windows: [{ name: "primary", usedPercent: percent, windowMinutes: 10080, resetAt }],
  credits: { has, unlimited: false, balance: 0 },
})

test("keys are stable and slash free", () => {
  expect(RouteState.accountKey("openai-codex", "acc")).toBe("account:openai-codex:acc")
  expect(RouteState.modelKey("p", "m")).toBe("model:p:m")
  expect(RouteState.WALLET).toBe("wallet")
})

test("a window at 100% cools the account until its reset", async () => {
  const key = RouteState.accountKey("openai-codex", `acc-${crypto.randomUUID()}`)
  await RouteState.recordUsage(key, usage(100, 2_000_000_000_000))
  expect(await RouteState.cooling(key)).toMatchObject({ until: 2_000_000_000_000 })
  expect(await RouteState.usage(key)).toMatchObject({ plan: "prolite" })
})

test("a limited window cools whether or not credits remain", async () => {
  const key = RouteState.accountKey("openai-codex", `acc-${crypto.randomUUID()}`)
  await RouteState.recordUsage(key, usage(100, 2_000_000_000_000, true))
  expect(await RouteState.cooling(key)).toBeDefined()
})

test("under 100% does not cool", async () => {
  const key = RouteState.accountKey("openai-codex", `acc-${crypto.randomUUID()}`)
  await RouteState.recordUsage(key, usage(99, 2_000_000_000_000))
  expect(await RouteState.cooling(key)).toBeUndefined()
})

test("an account's key with slashes is encoded", async () => {
  const key = RouteState.accountKey("p", "a/b")
  await RouteState.cool({ key, until: Date.now() + 5000, reason: "x", source: "wallet" })
  expect(await RouteState.cooling(key)).toBeDefined()
  await RouteState.clear(key)
  expect(await RouteState.cooling(key)).toBeUndefined()
})

test("cooldowns survive a restart and expire", async () => {
  const key = `model:x:${crypto.randomUUID()}`
  await RouteState.cool({ key, until: Date.now() + 1000, reason: "retry", source: "retry_after" })
  await Storage.close()
  expect(await RouteState.cooling(key)).toBeDefined()
  expect(await RouteState.cooling(key, Date.now() + 2000)).toBeUndefined()
})

test("a shorter cooldown never replaces a longer one", async () => {
  const key = RouteState.accountKey("openai-codex", `acc-${crypto.randomUUID()}`)
  const long = Date.now() + 3_600_000
  await RouteState.recordUsage(key, usage(100, long))
  await RouteState.cool({ key, until: Date.now() + 30_000, reason: "retry", source: "retry_after" })
  expect(await RouteState.cooling(key)).toMatchObject({ until: long, reason: expect.stringContaining("usage limit") })
  const longer = long + 1000
  await RouteState.cool({ key, until: longer, reason: "later", source: "wallet" })
  expect(await RouteState.cooling(key)).toEqual({ until: longer, reason: "later" })
})
