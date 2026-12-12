import { describe, expect, test } from "bun:test"
import { ModelFamily } from "../../src/provider/family"
import { SystemPrompt } from "../../src/session/system"

describe("ModelFamily", () => {
  test("a new version of a known family takes the family's rules", () => {
    const next = ModelFamily.of("gpt-6.3-astra")
    expect(next?.key).toBe("gpt-astra")
    expect(ModelFamily.header("gpt-6.3-astra")).toBe("gpt-astra")
    expect(ModelFamily.codex("gpt-6.3-astra")?.efforts).toEqual(ModelFamily.codex("gpt-6.2-astra")!.efforts)
    expect(ModelFamily.header("claude-fable-5.3")).toBe("anthropic")
    expect(ModelFamily.of("gpt-6.3-sol")?.key).toBe("gpt-sol")
  })

  test("dot and dash spellings are one family", () => {
    expect(ModelFamily.of("gpt-5-6-sol")?.key).toBe(ModelFamily.of("gpt-5.6-sol")!.key)
    expect(ModelFamily.codex("gpt-5-6-sol")).toEqual(ModelFamily.codex("gpt-5.6-sol"))
  })

  test("an unknown family is not known and gets the default header", () => {
    expect(ModelFamily.known("acme-zeta-1")).toBe(false)
    expect(ModelFamily.of("acme-zeta-1")).toBeUndefined()
    expect(SystemPrompt.family("acme-zeta-1")).toBe("default")
  })

  test("today's ChatGPT sign-in versions keep their own settings", () => {
    expect(ModelFamily.codex("gpt-6-astra")).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      contextDefault: 272_000,
      fast: false,
    })
    expect(ModelFamily.codex("gpt-6.2-sol")?.contextDefault).toBe(500_000)
    expect(ModelFamily.codex("gpt-6.2-sol")?.defaultEffort).toBe("low")
    expect(ModelFamily.codex("gpt-6.1-sol")?.contextDefault).toBeUndefined()
    expect(ModelFamily.codex("gpt-5.5")?.efforts).toEqual(["low", "medium", "high", "xhigh"])
  })

  test("the families of today's catalog are known", () => {
    for (const id of [
      "gpt-6.2-astra",
      "gpt-5.6-luna",
      "gpt-5.6-terra",
      "gpt-5.1-codex-max",
      "gpt-4o",
      "o3",
      "claude-sonnet-4.6",
      "gemini-3-pro",
      "kimi-k3.1-pro",
      "glm-5.4",
      "minimax-m2.1",
      "qwen4-max",
      "deepseek-v4.1-flash",
      "grok-4.7",
      "mistral-large",
    ])
      expect([id, ModelFamily.known(id)]).toEqual([id, true])
  })
})
