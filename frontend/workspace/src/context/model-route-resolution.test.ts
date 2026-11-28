import { describe, expect, test } from "bun:test"
import { initialModelRoute, resolveModelAccessRoute, type ModelAccessRoute } from "./model-route-resolution"

const managed: ModelAccessRoute = {
  providerID: "openrouter",
  modelID: "openai/gpt-5.6-sol",
  access: "managed",
}
const byok: ModelAccessRoute = { providerID: "openai", modelID: "gpt-5.6-sol", access: "byok" }
const chatgpt: ModelAccessRoute = { providerID: "openai-codex", modelID: "gpt-5.6-sol", access: "chatgpt" }

describe("exact model access route resolution", () => {
  test("Automatic prefers connected ChatGPT, Ace stays managed, and BYOK stays direct", () => {
    const routes = [managed, byok, chatgpt]
    expect(resolveModelAccessRoute({ routes, billing: null })).toBe(chatgpt)
    expect(resolveModelAccessRoute({ routes, billing: "managed" })).toBe(managed)
    expect(resolveModelAccessRoute({ routes, billing: "byok" })).toBe(byok)
    expect(resolveModelAccessRoute({ routes: [managed], billing: "byok" })).toBeUndefined()
  })

  test("never swaps an existing exact route for a logical sibling", () => {
    const routes = [managed, byok, chatgpt]
    expect(resolveModelAccessRoute({ routes, billing: "managed", current: chatgpt })).toBe(chatgpt)
    expect(resolveModelAccessRoute({ routes, billing: null, current: managed })).toBe(managed)
  })
})

test("the first-run Sol choice uses the current model on the selected account", () => {
  const providers = [
    { id: "openai", source: "api", models: { "gpt-6-sol": {}, "gpt-6.2-sol": {} } },
    { id: "openai-codex", source: "custom", models: { "gpt-5.6-sol": {}, "gpt-6.2-sol": {} } },
    { id: "openrouter", source: "managed", models: { "openai/gpt-6.2-sol": {} } },
  ]
  expect(initialModelRoute(providers, null)).toEqual({
    providerID: "openai-codex",
    modelID: "gpt-6.2-sol",
  })
  expect(initialModelRoute(providers, "byok")).toEqual({ providerID: "openai", modelID: "gpt-6.2-sol" })
  expect(initialModelRoute(providers, "managed")).toEqual({
    providerID: "openrouter",
    modelID: "openai/gpt-6.2-sol",
  })
  const wallet = {
    id: "openrouter",
    source: "managed",
    models: { "openai/gpt-6-astra": {}, "google/gemini-4-argon": {} },
  }
  expect(initialModelRoute([providers[0]!, wallet], "managed", { openrouter: "google/gemini-4-argon" })).toEqual({
    providerID: "openrouter",
    modelID: "google/gemini-4-argon",
  })
  expect(initialModelRoute([providers[0]!, wallet], "managed")).toEqual({
    providerID: "openrouter",
    modelID: "openai/gpt-6-astra",
  })
  expect(initialModelRoute([providers[0]!], "managed")).toBeUndefined()
})
