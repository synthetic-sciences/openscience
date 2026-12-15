import { describe, expect, test } from "bun:test"
import { curateQuickModelRows, curateQuickModels } from "./model-quick"

const model = (
  id: string,
  provider: string,
  options?: { latest?: boolean; reasoning?: boolean; released?: string },
) => ({
  id,
  name: id,
  provider: { id: provider, name: provider },
  latest: options?.latest,
  release_date: options?.released,
  capabilities: { reasoning: options?.reasoning ?? true },
  limit: { context: 200_000 },
})

describe("curated composer models", () => {
  test("interleaves connected choices and placeholders in DOM order before explicit exceptions", () => {
    const choice = (key: string) => ({ key })
    const rows = curateQuickModelRows([
      choice("openai/gpt-6-3-astra"),
      choice("openai/gpt-6-2-sol"),
      choice("openai/gpt-6-luna"),
      choice("anthropic/claude-opus-5-5"),
      choice("moonshotai/kimi-k3-1-pro"),
      choice("deepseek/deepseek-v4-1-flash-1214"),
      choice("google/gemini-3-6-flash"),
    ])

    expect(rows.map((row) => row.key)).toEqual([
      "openai/gpt-6-3-astra",
      "openai/gpt-6-2-sol",
      "openai/gpt-6-1-terra",
      "openai/gpt-6-luna",
      "anthropic/claude-opus-5-5",
      "anthropic/claude-fable-5-2",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5-5",
      "google/gemini-4-carbon",
      "google/gemini-4-neon",
      "google/gemini-4-hydrogen",
      "moonshotai/kimi-k3-1-pro",
      "zai/glm-5-4",
      "qwen/qwen4-max",
      "deepseek/deepseek-v4-1-flash-1214",
      "xai/grok-4-7",
      "google/gemini-3-6-flash",
    ])
    expect(rows.filter((row) => row.kind === "choice").map((row) => row.key)).toEqual([
      "openai/gpt-6-3-astra",
      "openai/gpt-6-2-sol",
      "openai/gpt-6-luna",
      "anthropic/claude-opus-5-5",
      "moonshotai/kimi-k3-1-pro",
      "deepseek/deepseek-v4-1-flash-1214",
      "google/gemini-3-6-flash",
    ])
  })

  test("omits connected models hidden by the user while retaining truly unavailable placeholders", () => {
    const choice = (key: string) => ({ key })
    const rows = curateQuickModelRows([choice("openai/gpt-6-2-sol"), choice("anthropic/claude-opus-5-5")], {
      hidden: new Set(["openai/gpt-6-luna"]),
    })

    expect(rows.map((row) => row.key)).not.toContain("openai/gpt-6-luna")
    expect(rows.find((row) => row.key === "zai/glm-5-4")?.kind).toBe("unavailable")
  })

  test("moves pinned roster and catalog choices ahead of the default roster", () => {
    const choice = (key: string) => ({ key })
    const rows = curateQuickModelRows(
      [
        choice("openai/gpt-6-2-sol"),
        choice("openai/gpt-6-luna"),
        choice("anthropic/claude-opus-5-5"),
        choice("google/gemini-3-6-flash"),
      ],
      { pinned: ["anthropic/claude-opus-5-5", "google/gemini-3-6-flash"] },
    )

    expect(rows.slice(0, 4).map((row) => row.key)).toEqual([
      "anthropic/claude-opus-5-5",
      "google/gemini-3-6-flash",
      "openai/gpt-6-3-astra",
      "openai/gpt-6-2-sol",
    ])
  })

  test("shows the requested roster in order and keeps only the explicit current exception", () => {
    const sol = model("gpt-6.2-sol", "openai")
    const luna = model("gpt-6-luna", "openai")
    const opus = model("claude-opus-5.5", "anthropic")
    const current = model("gemini-3.6-flash", "google", { latest: true })
    const previous = model("gpt-6.1-sol", "openai", { latest: true })

    expect(
      curateQuickModels({
        pinned: [],
        current,
        available: [previous, opus, current, luna, sol],
      }).map((item) => item.id),
    ).toEqual(["gpt-6.2-sol", "gpt-6-luna", "claude-opus-5.5", "gemini-3.6-flash"])
  })

  test("puts an explicit pinned exception first while excluding other catalog models", () => {
    const sol = model("gpt-6.2-sol", "openai")
    const pinned = model("gemini-3.6-flash", "google")
    const unrelated = model("grok-4.5", "xai")

    expect(curateQuickModels({ pinned: [pinned], available: [unrelated, pinned, sol] }).map((item) => item.id)).toEqual(
      ["gemini-3.6-flash", "gpt-6.2-sol"],
    )
  })
})

describe("quick rows under an access filter", () => {
  test("list only the filtered models, without connect placeholders", () => {
    const roster = [
      { key: "openai/gpt-6-2-sol", label: "GPT-6.2 Sol", provider: "openai" },
      { key: "anthropic/claude-opus-5-5", label: "Opus 5.5", provider: "anthropic" },
    ]
    const choices = [{ key: "openai/gpt-6-1-terra" }, { key: "openai/gpt-6-2-sol" }]
    const rows = curateQuickModelRows(choices, { roster, placeholders: false })
    expect(rows.map((row) => `${row.kind}:${row.key}`)).toEqual([
      "choice:openai/gpt-6-2-sol",
      "choice:openai/gpt-6-1-terra",
    ])
  })
})
