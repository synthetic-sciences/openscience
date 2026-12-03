import { describe, expect, test } from "bun:test"
import { modelName, walletNotice, workerView } from "./worker-card"

const entry = (modelID: string, route: string) => ({ providerID: "p", modelID, route })
const stretch = (modelID: string, route: string, reason: string) => ({
  entry: entry(modelID, route),
  startedAt: 1,
  reason,
})

describe("worker card view", () => {
  test("first-in-list Wallet worker has the badge flag and a toast without a reason", () => {
    const view = workerView({
      role: "fast",
      stretches: [stretch("gpt-5-mini", "managed", "first in list")],
      skipped: [],
      wallet: true,
    })!
    expect(view.wallet).toBe(true)
    expect(view.route).toBe("Wallet")
    expect(view.role).toBe("Fast worker")
    expect(
      walletNotice("s1", {
        role: "fast",
        stretches: [{ ...stretch("gpt-5-mini", "managed", ""), reason: "" }],
        skipped: [],
        wallet: true,
      }),
    ).toEqual({
      key: "s1:0",
      title: "Worker on Wallet: GPT 5 Mini",
      description: undefined,
    })
  })

  test("skipped entries carry their reasons and the toast leads with the first", () => {
    const view = workerView({
      role: "deep",
      reason: "hard problem",
      stretches: [stretch("m", "managed", "r")],
      skipped: [
        { entry: entry("a", "chatgpt"), label: "GPT 5", reason: "ChatGPT weekly limit" },
        { entry: entry("b", "byok"), label: "Opus", reason: "no key" },
      ],
      wallet: true,
    })!
    expect(view.skipped).toBe("Skipped GPT 5 (ChatGPT weekly limit), Opus (no key)")
    expect(view.reason).toBe("hard problem")
  })

  test("extra stretches become one line each", () => {
    const view = workerView({
      role: "deep",
      stretches: [stretch("gpt", "chatgpt", "first"), stretch("Opus 5.5", "byok", "ChatGPT weekly limit")],
      skipped: [],
      wallet: false,
    })!
    expect(view.wallet).toBe(false)
    expect(view.model).toBe("Opus 5.5")
    expect(view.stretches).toEqual(["Resumed on Opus 5.5 · Your key (ChatGPT weekly limit)"])
    expect(view.reread).toBeUndefined()
  })

  test("a resume onto the Wallet shows the re-read cost", () => {
    const view = workerView({
      role: "deep",
      stretches: [stretch("a", "byok", "x"), stretch("b", "managed", "limit")],
      skipped: [],
      wallet: true,
      rereadUsd: 0.4,
    })!
    expect(view.reread).toBe("about $0.40 to re-read")
  })

  test("the re-read cost is formatted here from the number the task stores", () => {
    const base = {
      role: "deep",
      stretches: [stretch("a", "byok", "x"), stretch("b", "managed", "limit")],
      skipped: [],
      wallet: true,
    }
    expect(workerView({ ...base, rereadUsd: 0.004 })!.reread).toBe("about $0.004 to re-read")
    expect(workerView({ ...base, rereadUsd: 1234.5 })!.reread).toBe("about $1,234.50 to re-read")
    // A formatted string (what earlier builds stored) is not a figure the card can trust.
    expect(workerView({ ...base, rereadUsd: "$0.40" })!.reread).toBeUndefined()
  })

  test("missing or malformed metadata gives no card", () => {
    expect(workerView(undefined)).toBeUndefined()
    expect(workerView({ role: "fast", stretches: [] })).toBeUndefined()
  })

  test("a null route leaves no trailing separator", () => {
    const view = workerView({
      role: "deep",
      stretches: [
        stretch("a", "byok", "x"),
        { entry: { providerID: "p", modelID: "b", route: null }, startedAt: 1, reason: "" },
      ],
      skipped: [],
      wallet: false,
    })!
    expect(view.stretches).toEqual(["Resumed on B"])
  })

  test("the Wallet notice takes its reason from the stretch and is keyed per stretch", () => {
    const worker = (stretches: unknown[]) => ({ role: "deep", stretches, skipped: [], wallet: true })
    const first = walletNotice("s1", worker([stretch("m", "managed", "ChatGPT weekly limit")]))!
    expect(first.description).toBe("ChatGPT weekly limit")
    const moved = walletNotice("s1", worker([stretch("a", "byok", "x"), stretch("m", "managed", "key limit")]))!
    expect(moved.key).toBe("s1:1")
    expect(moved.key).not.toBe(first.key)
    expect(moved.description).toBe("key limit")
    expect(walletNotice("s1", { ...worker([stretch("a", "byok", "x")]), wallet: false })).toBeUndefined()
  })
})

test("model ids read as names", () => {
  expect(modelName("anthropic/claude-sonnet-5.5")).toBe("Claude Sonnet 5.5")
  expect(modelName("gpt-6.2-sol")).toBe("GPT 6.2 Sol")
  expect(modelName("z-ai/glm-5.3")).toBe("GLM 5.3")
  expect(modelName("openai/o4-mini")).toBe("o4 Mini")
  expect(modelName("deepseek/deepseek-r1:free")).toBe("Deepseek R1 (free)")
})
