import { describe, expect, test } from "bun:test"
import { filterModelRoutes, groupModelRoutes, routeFilters } from "./model-catalog"
import { catalogGroup } from "../components/model-groups"

type Source = "env" | "config" | "custom" | "api" | "workspace" | "managed"
const route = (providerID: string, id: string, source: Source) => ({ id, provider: { id: providerID, source } })

// One logical model on three routes, a Wallet-only model and a ChatGPT-only model.
const models = [
  route("openai-codex", "gpt-6.2-sol", "custom"),
  route("openrouter", "openai/gpt-6.2-sol", "managed"),
  route("openai", "gpt-6.2-sol", "api"),
  route("openrouter", "anthropic/claude-opus-5.5", "managed"),
  route("openai-codex", "gpt-6.1-terra", "custom"),
]
const groups = () => groupModelRoutes({ models })

describe("route filters", () => {
  test("offer one chip per kind of access present, in a fixed order", () => {
    expect(routeFilters(groups())).toEqual(["Subscription", "Wallet", "Your key"])
  })

  test("offer no chips when every model is on one kind of access", () => {
    const wallet = groupModelRoutes({ models: models.filter((model) => model.provider.source === "managed") })
    expect(routeFilters(wallet)).toEqual([])
  })

  test("show a chip only for access that is set up", () => {
    const only = (...sources: Source[]) =>
      routeFilters(groupModelRoutes({ models: models.filter((model) => sources.includes(model.provider.source)) }))
    // ChatGPT sign-in and the Wallet, no API key: no "Your key" chip.
    expect(only("custom", "managed")).toEqual(["Subscription", "Wallet"])
    // The Wallet and an API key, no subscription: no "Subscription" chip.
    expect(only("managed", "api")).toEqual(["Wallet", "Your key"])
    // ChatGPT sign-in and an API key, no Wallet: no "Wallet" chip.
    expect(only("custom", "api")).toEqual(["Subscription", "Your key"])
  })

  test("narrow each row to that access, so a click picks it", () => {
    const subscription = filterModelRoutes(groups(), "Subscription")
    expect(subscription.map((group) => group.routes.map((item) => item.provider.id))).toEqual([
      ["openai-codex"],
      ["openai-codex"],
    ])
    expect(subscription.map((group) => group.model.id).sort()).toEqual(["gpt-6.1-terra", "gpt-6.2-sol"])

    const wallet = filterModelRoutes(groups(), "Wallet")
    expect(wallet.map((group) => group.model.id).sort()).toEqual(["anthropic/claude-opus-5.5", "openai/gpt-6.2-sol"])
    expect(wallet.every((group) => group.routes.every((item) => item.provider.source === "managed"))).toBe(true)
  })

  test("All keeps every row and route as it was", () => {
    expect(filterModelRoutes(groups(), "All")).toEqual(groups())
  })
})

describe("All models sections", () => {
  test("a row that runs on the ChatGPT subscription is filed under it, not under OpenAI", () => {
    expect(catalogGroup(route("openai-codex", "gpt-6.2-sol", "custom"))).toBe("codex")
    expect(catalogGroup(route("openai", "gpt-6.2-sol", "api"))).toBe("openai")
    expect(catalogGroup(route("openrouter", "openai/gpt-6.2-sol", "managed"))).toBe("openai")
    expect(catalogGroup(route("openai-codex", "gpt-6.2-sol", "custom"), true)).toBe("pinned")
  })
})
