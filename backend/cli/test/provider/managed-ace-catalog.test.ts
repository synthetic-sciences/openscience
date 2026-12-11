import { expect, test } from "bun:test"
import { generateText } from "ai"
import { GlobalBus } from "../../src/bus/global"
import { MANAGED_MODEL_DETAILS } from "../../src/provider/managed-catalog"

// Ace alone decides the Wallet list: once it answers with a priced row, the
// app shows exactly its available, validly identified, priced rows.
const key = "osk_fixture_ace_catalog"
const organization = "org_ace_catalog"
const headers = {
  "OpenScience-Funding-Protocol": "1",
  "OpenScience-Funding-Context": `organization:${organization}`,
}
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  available: true,
  upstream_provider: "openrouter",
  hosting_provider: "openrouter",
  context_length: 400_000,
  pricing: {
    hosting_provider: "openrouter",
    funding_fee_bps: 550,
    billing_basis: "provider_reported_cost",
    tiers: [{ input: 1, output: 3 }],
  },
  ...extra,
})
const catalog = [
  // Unknown to the app's hand list: everything comes from the row.
  row("acme/vision-1", {
    label: "Acme Vision 1",
    context_length: 300_000,
    max_output_tokens: 40_000,
    max_input_tokens: 260_000,
    input_modalities: ["text", "image", "pdf"],
    temperature: false,
  }),
  // Unknown and without the new fields: no image, temperature allowed.
  row("acme/plain-2", { max_output_tokens: 20_000 }),
  // Unknown, unconfigured and without the new fields: no image, temperature allowed.
  row("acme/bare-3"),
  // Reviewed, without the new fields: the reviewed entry fills them.
  row("anthropic/claude-opus-5.5", {
    hosting_provider: "anthropic",
    upstream_provider: "anthropic",
    pricing: {
      hosting_provider: "anthropic",
      funding_fee_bps: 0,
      tiers: [{ input: 5, output: 25 }],
    },
  }),
  // Reviewed but requires approval in the hand list: Ace's answer is enough.
  row("anthropic/claude-fable-5.2", {
    hosting_provider: "anthropic",
    upstream_provider: "anthropic",
    pricing: {
      hosting_provider: "anthropic",
      funding_fee_bps: 0,
      tiers: [{ input: 10, output: 50 }],
    },
  }),
  // Explicitly unavailable.
  row("z-ai/glm-5.3", { available: false }),
  // Invalid identities.
  row("Acme/Upper"),
  row("acme/" + "x".repeat(130)),
  row("no-slash"),
  // Price that fails the existing checks (service fee) cannot be charged.
  row("acme/unpriceable", {
    pricing: {
      hosting_provider: "openrouter",
      funding_fee_bps: 550,
      service_fee_bps: 100,
      tiers: [{ input: 1, output: 3 }],
    },
  }),
]
const calls: Array<{ url: string; body: Record<string, any> }> = []
async function gateway(request: Request) {
  const url = new URL(request.url)
  if (url.pathname.endsWith("/model-catalog")) return Response.json({ models: catalog }, { headers })
  calls.push({ url: url.pathname, body: (await request.json()) as Record<string, any> })
  return Response.json(
    {
      id: "chat_fixture",
      created: 1,
      model: "acme/vision-1",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    },
    { headers },
  )
}
const { tmpdir } = await import("../fixture/fixture")
const { OpenScience } = await import("../../src/openscience")
const { Provider } = await import("../../src/provider/provider")
const { Instance } = await import("../../src/project/instance")

test("the Wallet list is exactly Ace's available, valid, priced rows, with row metadata and reviewed fallbacks", async () => {
  calls.length = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((input, init) => gateway(new Request(input, init))) as typeof fetch
  try {
    await using tmp = await tmpdir({
      config: {
        billing: { llm: "managed" },
        provider: {
          openrouter: { models: { "acme/plain-2": { name: "My Plain", limit: { context: 99_000, output: 7_000 } } } },
        },
      },
    })
    await OpenScience.saveSession({
      api_key: key,
      user_id: "fixture",
      organization_id: organization,
      workspace_locked: true,
    })
    const refreshed = new Promise<void>((resolve) => {
      const listener = (event: { payload: { type: string } }) => {
        if (event.payload.type !== "global.disposed") return
        GlobalBus.off("event", listener)
        resolve()
      }
      GlobalBus.on("event", listener)
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await Provider.list()
        await refreshed
        const provider = (await Provider.list()).openrouter
        expect(provider.source).toBe("managed")
        expect(Object.keys(provider.models).sort()).toEqual(
          [
            "acme/bare-3",
            "acme/plain-2",
            "acme/vision-1",
            "anthropic/claude-fable-5.2",
            "anthropic/claude-opus-5.5",
          ].sort(),
        )
        // A reviewed model Ace does not send is hidden.
        await expect(Provider.getModel("openrouter", "openai/gpt-6-astra")).rejects.toThrow()
        await expect(Provider.getModel("openrouter", "z-ai/glm-5.3")).rejects.toThrow()

        const vision = provider.models["acme/vision-1"]
        expect(vision.name).toBe("Acme Vision 1")
        expect(vision.limit).toMatchObject({ context: 300_000, output: 40_000, input: 260_000 })
        expect(vision.capabilities.input.image).toBe(true)
        expect(vision.capabilities.attachment).toBe(true)
        expect(vision.capabilities.input.pdf).toBe(false)
        expect(vision.capabilities.temperature).toBe(false)
        expect(vision.cost.input).toBe(1)
        expect(vision.api).toMatchObject({ id: "acme/vision-1", npm: "@openrouter/ai-sdk-provider" })
        expect(vision.api.url).toEndWith("/api/llm/proxy/openrouter/v1")

        const plain = provider.models["acme/plain-2"]
        expect(plain.name).toBe("My Plain")
        // The priced row's limits are the route's real caps: they beat config.
        expect(plain.limit.context).toBe(400_000)
        expect(plain.limit.output).toBe(20_000)
        expect(plain.capabilities.input.image).toBe(false)
        expect(plain.capabilities.attachment).toBe(false)

        const bare = provider.models["acme/bare-3"]
        expect(bare.name).toBe("acme/bare-3")
        expect(bare.capabilities.input.image).toBe(false)
        expect(bare.capabilities.temperature).toBe(true)

        const opus = provider.models["anthropic/claude-opus-5.5"]
        const reviewed = MANAGED_MODEL_DETAILS["anthropic/claude-opus-5.5"]
        expect(opus.name).toBe(reviewed.name)
        expect(opus.limit.output).toBe(reviewed.output)
        expect(opus.capabilities.input.image).toBe(true)
        expect(opus.capabilities.temperature).toBe(false)

        // The request for an Ace-only model takes the managed route.
        const result = await generateText({
          model: await Provider.getLanguage(vision),
          prompt: "Hi",
          maxOutputTokens: 64,
          maxRetries: 0,
        })
        expect(result.text).toBe("ok")
        expect(calls.at(-1)?.url).toBe("/api/llm/proxy/openrouter/v1/chat/completions")
        expect(calls.at(-1)?.body.model).toBe("acme/vision-1")
      },
    })
  } finally {
    globalThis.fetch = originalFetch
    await OpenScience.clearSession()
    Provider.invalidate()
  }
})

test("an Ace answer with no priceable row falls back to the hand list without requires-approval models", async () => {
  const org = "org_ace_unpriced"
  const unpriced = (id: string) =>
    row(id, {
      pricing: {
        hosting_provider: "openrouter",
        funding_fee_bps: 550,
        service_fee_bps: 100,
        tiers: [{ input: 1, output: 3 }],
      },
    })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    const url = new URL(new Request(input, init).url)
    expect(url.pathname).toEndWith("/model-catalog")
    return Response.json(
      { models: [unpriced("anthropic/claude-opus-5.5"), unpriced("acme/vision-1")] },
      { headers: { ...headers, "OpenScience-Funding-Context": `organization:${org}` } },
    )
  }) as typeof fetch
  try {
    await using tmp = await tmpdir({ config: { billing: { llm: "managed" } } })
    await OpenScience.saveSession({
      api_key: "osk_fixture_ace_unpriced",
      user_id: "fixture",
      organization_id: org,
      workspace_locked: true,
    })
    const refreshed = new Promise<void>((resolve) => {
      const listener = (event: { payload: { type: string } }) => {
        if (event.payload.type !== "global.disposed") return
        GlobalBus.off("event", listener)
        resolve()
      }
      GlobalBus.on("event", listener)
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await Provider.list()
        await refreshed
        const provider = (await Provider.list()).openrouter
        const expected = Object.entries(MANAGED_MODEL_DETAILS)
          .filter(([, model]) => !model.requiresApproval)
          .map(([id]) => id)
        expect(Object.keys(provider.models).sort()).toEqual(expected.sort())
        expect(provider.models["acme/vision-1"]).toBeUndefined()
        for (const model of Object.values(provider.models)) expect(model.pricing).toBeUndefined()
      },
    })
  } finally {
    globalThis.fetch = originalFetch
    await OpenScience.clearSession()
    Provider.invalidate()
  }
})
