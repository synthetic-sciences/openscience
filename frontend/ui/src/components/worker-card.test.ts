import { describe, expect, test } from "bun:test"
import { workerView } from "./worker-card"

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
    expect(view.toast).toEqual({ title: "Worker on Wallet: gpt-5-mini", description: undefined })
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
    expect(view.skipped).toEqual(["Skipped GPT 5: ChatGPT weekly limit", "Skipped Opus: no key"])
    expect(view.toast.description).toBe("ChatGPT weekly limit")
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

  test("missing or malformed metadata gives no card", () => {
    expect(workerView(undefined)).toBeUndefined()
    expect(workerView({ role: "fast", stretches: [] })).toBeUndefined()
  })
})
