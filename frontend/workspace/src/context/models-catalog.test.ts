import { describe, expect, test } from "bun:test"
import {
  canonicalKey,
  chosenModelRoute,
  COMPOSER_MODEL_ROSTER,
  composerModelRoster,
  displayProviderForModel,
  foldedRouteMode,
  FRONTIER_MODELS,
  frontierModelKeys,
  groupModelRoutes,
  isChatModel,
  isFrontier,
  isUserProviderConnection,
  modelDisplayName,
  modelContext,
  modelFunding,
  modelRouteValue,
  modelSummary,
  logicalModelKey,
  parseModelRoute,
  preferredModel,
  preferredModels,
  preservedModelRoute,
  routableModelKey,
  restoreModelChoice,
} from "./model-catalog"

describe("frontier model canonicalization", () => {
  test("Grok subscription and API key share one model row and keep distinct funding", () => {
    const api = { id: "grok-4.7", provider: { id: "xai" } }
    const grok = { id: api.id, provider: { id: "xai-subscription" } }
    const grouped = groupModelRoutes({
      models: [api, grok],
      current: { providerID: grok.provider.id, modelID: grok.id },
    })
    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.model).toBe(grok)
    expect(grouped[0]?.routes).toEqual([grok, api])
    expect(modelFunding({ providerID: grok.provider.id, credential: "custom" })).toBe("Subscription")
    expect(modelFunding({ providerID: api.provider.id, credential: "api" })).toBe("Your key")
  })

  test("retired Sol selections keep their original identities", () => {
    const sol = { id: "gpt-6.1-sol", provider: { id: "openai" } }
    const previous = { id: "gpt-6-sol", provider: { id: "openai" } }
    expect(isFrontier({ providerID: "openai", modelID: sol.id })).toBe(false)
    expect(modelDisplayName(sol.id, "openai", sol.id)).toBe("6.1 Sol")
    expect(groupModelRoutes({ models: [sol, previous] })).toHaveLength(2)
    expect(routableModelKey({ providerID: "openai", modelID: sol.id }, () => false)).toEqual({
      providerID: "openai",
      modelID: sol.id,
    })
  })

  test.each(["gpt-6-sol", "gpt-6.1-sol"])(
    "%s keeps ChatGPT subscription access selected alongside its API route",
    (id) => {
      const api = { id, provider: { id: "openai" } }
      const subscription = { id: api.id, provider: { id: "openai-codex" } }
      const current = { providerID: subscription.provider.id, modelID: subscription.id }
      const grouped = groupModelRoutes({ models: [api, subscription], current })
      expect(isFrontier(current)).toBe(false)
      expect(modelDisplayName(subscription.id, subscription.provider.id, subscription.id)).toBe(
        id === "gpt-6-sol" ? "6 Sol" : "6.1 Sol",
      )
      expect(grouped).toHaveLength(1)
      expect(grouped[0]?.model).toBe(subscription)
      expect(grouped[0]?.routes).toEqual([subscription, api])
      expect(modelFunding({ providerID: current.providerID, credential: "api" })).toBe("Subscription")
      expect(routableModelKey(current, () => true)).toEqual(current)
    },
  )

  test("Astra groups native, subscription, and managed identities without changing the selected route", () => {
    const models = [
      { id: "gpt-6-astra", provider: { id: "openai" } },
      { id: "gpt-6-astra", provider: { id: "openai-codex" } },
      { id: "openai/gpt-6-astra", provider: { id: "openrouter" } },
    ]
    for (const model of models) {
      expect(isFrontier({ providerID: model.provider.id, modelID: model.id })).toBe(false)
      expect(modelDisplayName(model.id, model.provider.id, model.id)).toBe("6 Astra")
    }
    const grouped = groupModelRoutes({ models, current: { providerID: "openai-codex", modelID: "gpt-6-astra" } })
    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.model).toBe(models[1]!)
    expect(grouped[0]?.routes).toHaveLength(3)
  })

  test("retired Fable representations share a label while saved selections stay on their provider", () => {
    const direct = { providerID: "anthropic", modelID: "claude-fable-5-1" }
    const managed = { providerID: "openrouter", modelID: "anthropic/claude-fable-5.1" }
    for (const model of [direct, managed]) {
      expect(isFrontier(model)).toBe(false)
      expect(modelDisplayName(model.modelID, model.providerID, model.modelID)).toBe("Fable 5.1")
    }
    expect(logicalModelKey(direct.providerID, direct.modelID)).toBe(
      logicalModelKey(managed.providerID, managed.modelID),
    )
    expect(routableModelKey(direct, (model) => model.modelID === managed.modelID)).toEqual(direct)
    expect(routableModelKey(direct, () => true)).toEqual(direct)
    expect(routableModelKey(direct, () => false)).toEqual(direct)
    expect(isFrontier({ providerID: "anthropic", modelID: "claude-fable-5" })).toBe(false)
  })

  test.each([
    ["openai-codex", "gpt-6.3-astra", "openai/gpt-6.3-astra", "6.3 Astra"],
    ["openai-codex", "gpt-6.1-terra", "openai/gpt-6.1-terra", "6.1 Terra"],
    ["openai-codex", "gpt-6-luna", "openai/gpt-6-luna", "6 Luna"],
    ["openai", "gpt-6.2-sol", "openai/gpt-6.2-sol", "6.2 Sol"],
    ["anthropic", "claude-fable-5-2", "anthropic/claude-fable-5.2", "Fable 5.2"],
    ["moonshotai", "kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro"],
    ["google", "gemini-4-carbon", "google/gemini-4-carbon", "Gemini 4 Carbon"],
    ["google", "gemini-4-neon", "google/gemini-4-neon", "Gemini 4 Neon"],
    ["google", "gemini-4-hydrogen", "google/gemini-4-hydrogen", "Gemini 4 Hydrogen"],
    ["qwen", "qwen4-max", "qwen/qwen4-max", "Qwen4 Max"],
    ["deepseek", "deepseek-v4.1-flash-1214", "deepseek/deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash"],
  ])("%s/%s groups with its matching OpenRouter route", (providerID, modelID, routedID, label) => {
    const direct = { providerID, modelID }
    const models = [
      { id: routedID, provider: { id: "openrouter" } },
      { id: modelID, provider: { id: providerID } },
    ]
    const groups = groupModelRoutes({ models, current: direct })
    expect(groups).toHaveLength(1)
    expect(groups[0]?.routes).toEqual([models[1], models[0]])
    for (const model of models) {
      expect(isFrontier({ providerID: model.provider.id, modelID: model.id })).toBe(true)
      expect(modelDisplayName(model.id, model.provider.id, model.id)).toBe(label)
    }
  })

  test("Ace offers one generation per family as the account gains each replacement", () => {
    const model = (id: string, source: string, provider = "openrouter") => ({ id, provider: { id: provider, source } })
    const previous = model("anthropic/claude-fable-5.1", "managed")
    const next = model("anthropic/claude-fable-5.2", "managed")
    const native = model("claude-fable-5-2", "api", "anthropic")
    const labels = (catalog: ReturnType<typeof model>[], billing?: "managed" | "byok") =>
      composerModelRoster(catalog, billing)
        .filter((slot) => slot.key.includes("fable"))
        .map((slot) => slot.label)
    expect(labels([previous])).toEqual(["Fable 5.1"])
    expect(labels([previous, next])).toEqual(["Fable 5.2"])
    expect(labels([previous, native])).toEqual(["Fable 5.2"])
    expect(labels([previous, native], "managed")).toEqual(["Fable 5.1"])
    expect(labels([previous], "byok")).toEqual(["Fable 5.2"])
    expect(labels([model(previous.id, "api")])).toEqual(["Fable 5.2"])
    expect(labels([])).toEqual(["Fable 5.2"])
  })

  test("DeepSeek V4 Pro on Ace shows the dated route without redirecting a saved model or a personal key", () => {
    const old = { providerID: "openrouter", modelID: "deepseek/deepseek-v4-pro" }
    const current = { ...old, modelID: "deepseek/deepseek-v4-pro-0813" }
    expect(isFrontier(current)).toBe(true)
    expect(
      restoreModelChoice(
        [old],
        (route) => route.modelID === current.modelID,
        () => current,
      ),
    ).toBeUndefined()
    const direct = { providerID: "deepseek", modelID: "deepseek-v4-pro" }
    expect(routableModelKey(direct, (route) => route.providerID === "deepseek")).toEqual(direct)
  })

  test("Wallet predecessors fill their own slots in order and never rewrite a saved route", () => {
    const wallet = (id: string) => ({ id, provider: { id: "openrouter", source: "managed" } })
    const old = [
      "google/gemini-3.1-pro-preview",
      "google/gemini-4-argon",
      "google/gemini-3.8-flash",
      "moonshotai/kimi-k2.7-code",
      "qwen/qwen3.8-max",
      "deepseek/deepseek-v4.1-flash",
    ]
    const current = [
      "google/gemini-4-carbon",
      "google/gemini-4-neon",
      "google/gemini-4-hydrogen",
      "moonshotai/kimi-k3.1-pro",
      "qwen/qwen4-max",
      "deepseek/deepseek-v4.1-flash-1214",
    ]
    const keys = (ids: string[]) => composerModelRoster(ids.map(wallet), "managed").map((slot) => slot.key)
    const before = keys(old)
    const after = keys([...old, ...current])
    for (const id of old) {
      const key = logicalModelKey("openrouter", id)
      expect(before).toContain(key)
      expect(after).not.toContain(key)
      const saved = { providerID: "openrouter", modelID: id }
      expect(
        restoreModelChoice(
          [saved],
          () => false,
          () => ({ ...saved, modelID: current[0]! }),
        ),
      ).toBeUndefined()
      expect(
        restoreModelChoice(
          [saved],
          () => true,
          () => undefined,
        ),
      ).toEqual(saved)
    }
    for (const id of current) expect(after).toContain(logicalModelKey("openrouter", id))
    expect(keys([...old, "moonshotai/kimi-k3"])).toContain("moonshotai/kimi-k3")
    expect(modelDisplayName("", "openrouter", "deepseek/deepseek-v4.1-flash")).toBe("DeepSeek V4.1 Flash")
    expect(isFrontier({ providerID: "openrouter", modelID: "qwen/qwen3.8-flash" })).toBe(true)
    expect(isFrontier({ providerID: "openrouter", modelID: "z-ai/glm-5.3-flash" })).toBe(true)
  })

  test("the Astra slot follows each account through two generations of upgrades", () => {
    const wallet = (id: string) => ({ id: "openai/" + id, provider: { id: "openrouter", source: "managed" } })
    const older = wallet("gpt-6-astra")
    const prior = wallet("gpt-6.2-astra")
    const latest = wallet("gpt-6.3-astra")
    expect(composerModelRoster([older])[0]?.label).toBe("6 Astra")
    expect(composerModelRoster([older, prior])[0]?.label).toBe("6.2 Astra")
    expect(composerModelRoster([older, prior, latest])[0]?.label).toBe("6.3 Astra")
    expect(composerModelRoster([{ id: "gpt-6.2-astra", provider: { id: "openai-codex" } }])[0]?.label).toBe("6.2 Astra")
  })

  test("account-specific replacements remain visible under their access filters", () => {
    const subscription = (id: string) => ({ id, provider: { id: "openai-codex" } })
    const models = [
      { id: "gpt-6.3-astra", provider: { id: "openai" } },
      subscription("gpt-6.2-astra"),
      subscription("gpt-6.1-sol"),
      { id: "openai/gpt-6-astra", provider: { id: "openrouter", source: "managed" } },
    ]
    expect(frontierModelKeys(models)).toEqual(
      new Set(["openai/gpt-6-3-astra", "openai/gpt-6-2-astra", "openai/gpt-6-1-sol", "openai/gpt-6-astra"]),
    )
    const latest = frontierModelKeys([...models, subscription("gpt-6.3-astra")])
    expect(latest.has("openai/gpt-6-2-astra")).toBe(false)
    expect(latest.has("openai/gpt-6-astra")).toBe(true)
  })

  test("the generic GPT-5.6 API route stays exact while presentation groups it with Sol", () => {
    for (const id of ["gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
      expect(canonicalKey("openai", id)).toBe(canonicalKey("openrouter", `openai/${id}`))
      expect(isFrontier({ providerID: "openai", modelID: id })).toBe(false)
    }
    expect(canonicalKey("openai", "gpt-5.6")).not.toBe(canonicalKey("openai", "gpt-5.6-sol"))
    expect(logicalModelKey("openai", "gpt-5.6")).toBe(logicalModelKey("openai", "gpt-5.6-sol"))
    expect(modelDisplayName("GPT-5.6", "openai", "gpt-5.6")).toBe("5.6 Sol")
    expect(modelDisplayName("GPT-5.6 Luna", "openai", "gpt-5.6-luna")).toBe("GPT-5.6 Luna")
  })

  test("keeps a selected generic exact route inside the grouped Sol choice", () => {
    const provider = { id: "openai" }
    const generic = { id: "gpt-5.6", provider }
    const sol = { id: "gpt-5.6-sol", provider }
    const chatgpt = { id: "gpt-5.6-sol", provider: { id: "openai-codex" } }
    const grouped = groupModelRoutes({
      models: [sol, generic, chatgpt],
      current: { providerID: "openai", modelID: generic.id },
    })

    expect(preferredModels([generic, sol])).toEqual([generic, sol])
    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.model).toBe(generic)
    expect(grouped[0]?.routes).toEqual([generic, chatgpt])
  })

  test("prefers the explicit Sol id when no existing selection needs its generic API alias", () => {
    const provider = { id: "openai" }
    const generic = { id: "gpt-5.6", provider }
    const sol = { id: "gpt-5.6-sol", provider }
    const grouped = groupModelRoutes({ models: [generic, sol] })

    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.model).toBe(sol)
    expect(grouped[0]?.routes).toEqual([sol])
  })

  test("xAI and OpenRouter Grok vendor aliases dedupe", () => {
    const direct = canonicalKey("xai", "grok-4.5")
    const managed = canonicalKey("openrouter", "x-ai/grok-4.5")
    expect(direct).toBe(managed)
    expect(FRONTIER_MODELS.has(direct)).toBe(true)
  })

  test("dated Anthropic aliases collapse to their stable model ids", () => {
    expect(canonicalKey("anthropic", "claude-opus-4-5-20251101")).toBe(canonicalKey("anthropic", "claude-opus-4-5"))
    expect(canonicalKey("anthropic", "claude-sonnet-4-5-20250929")).toBe(
      canonicalKey("openrouter", "anthropic/claude-sonnet-4.5"),
    )
  })

  test("current Anthropic frontier models are reachable through native and managed routes", () => {
    for (const id of ["claude-opus-5", "claude-sonnet-5.5", "claude-haiku-5.5"]) {
      expect(canonicalKey("anthropic", id)).toBe(canonicalKey("openrouter", `anthropic/${id}`))
      expect(FRONTIER_MODELS.has(canonicalKey("anthropic", id))).toBe(true)
    }
  })

  test("Muse Spark is part of the default frontier set", () => {
    expect(FRONTIER_MODELS.has(canonicalKey("meta", "muse-spark-1.1"))).toBe(true)
  })

  test("OpenRouter vendor slugs display under their branded provider families", () => {
    const openrouter = { id: "openrouter", name: "OpenRouter" }
    expect(displayProviderForModel(openrouter, "anthropic/claude-sonnet-5")).toEqual({
      id: "anthropic",
      name: "Anthropic",
    })
    expect(displayProviderForModel(openrouter, "openai/gpt-5.6-sol")).toEqual({ id: "openai", name: "OpenAI" })
    expect(displayProviderForModel(openrouter, "google/gemini-3.6-flash")).toEqual({ id: "google", name: "Google" })
    expect(displayProviderForModel(openrouter, "x-ai/grok-4.5")).toEqual({ id: "xai", name: "xAI" })
    expect(displayProviderForModel(openrouter, "z-ai/glm-5.2")).toEqual({ id: "zai", name: "Z.AI" })
    expect(displayProviderForModel({ id: "openai-codex", name: "OpenAI (Codex subscription)" }, "gpt-5.6-sol")).toEqual(
      {
        id: "openai",
        name: "OpenAI",
      },
    )
  })

  test("model metadata stays factual and formats advertised windows calmly", () => {
    expect(modelContext(1_050_000)).toBe("1.05M")
    expect(modelContext(1_310_720)).toBe("1.31M")
    expect(modelContext(400_000)).toBe("400K")
    expect(modelSummary({ reasoning: true, context: 1_050_000, provider: "OpenAI" })).toBe(
      "Reasoning · 1.05M context · OpenAI",
    )
  })

  test("the current Ace families have provider identities and visible frontier defaults", () => {
    const ids = [
      "google/gemini-3.8-flash",
      "meta/muse-spark-1.3",
      "qwen/qwen3.8-max",
      "qwen/qwen3.8-flash",
      "minimax/minimax-m3",
      "nvidia/nemotron-3-ultra-550b-a55b",
      "z-ai/glm-5.3-flash",
      "anthropic/claude-haiku-5.5",
    ]
    for (const modelID of ids) expect(isFrontier({ providerID: "openrouter", modelID })).toBe(true)
    expect(displayProviderForModel({ id: "openrouter", name: "OpenRouter" }, ids[4]!)).toEqual({
      id: "minimax",
      name: "MiniMax",
    })
    expect(displayProviderForModel({ id: "openrouter", name: "OpenRouter" }, ids[5]!)).toEqual({
      id: "nvidia",
      name: "NVIDIA",
    })
  })

  test("exact access routes survive before logical presentation grouping", () => {
    const provider = (id: string) => ({ id, name: id })
    const models = preferredModels([
      {
        id: "anthropic/claude-sonnet-5",
        provider: provider("openrouter"),
      },
      {
        id: "openai/gpt-5.6-sol",
        provider: provider("openrouter"),
      },
      {
        id: "openai/gpt-5.6-sol-pro",
        provider: provider("openrouter"),
      },
      {
        id: "meta/muse-spark-1.1",
        provider: provider("openrouter"),
      },
      {
        id: "claude-sonnet-5",
        provider: provider("anthropic"),
      },
      {
        id: "gpt-5.6-sol",
        provider: provider("openai-codex"),
      },
    ])

    expect(models.map((model) => `${model.provider.id}/${model.id}`)).toEqual([
      "openrouter/anthropic/claude-sonnet-5",
      "openrouter/openai/gpt-5.6-sol",
      "openrouter/openai/gpt-5.6-sol-pro",
      "openrouter/meta/muse-spark-1.1",
      "anthropic/claude-sonnet-5",
      "openai-codex/gpt-5.6-sol",
    ])
  })

  test("presents API and ChatGPT as one logical model while retaining exact routes", () => {
    const provider = (id: string) => ({ id, name: id })
    const api = { id: "gpt-5.6-sol", provider: provider("openai") }
    const chatgpt = { id: "gpt-5.6-sol", provider: provider("openai-codex") }
    const grouped = groupModelRoutes({
      models: [api, chatgpt],
      current: { providerID: "openai-codex", modelID: chatgpt.id },
      recent: [{ providerID: "openai", modelID: api.id }],
    })

    expect(logicalModelKey("openai-codex", chatgpt.id)).toBe(logicalModelKey("openai", api.id))
    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.model).toBe(chatgpt)
    expect(grouped[0]?.routes).toEqual([chatgpt, api])
  })

  test("presents Sol, Luna, and Terra once while retaining exact API and ChatGPT routes", () => {
    const provider = (id: string) => ({ id, name: id })
    const input = [
      { id: "gpt-5.6", provider: provider("openai") },
      { id: "gpt-5.6-sol", provider: provider("openai") },
      { id: "gpt-5.6-sol", provider: provider("openai-codex") },
      { id: "gpt-5.6-luna", provider: provider("openai") },
      { id: "gpt-5.6-luna", provider: provider("openai-codex") },
      { id: "gpt-5.6-terra", provider: provider("openai") },
      { id: "gpt-5.6-terra", provider: provider("openai-codex") },
    ]
    const groups = groupModelRoutes({ models: input })

    expect(groups.map((group) => group.key)).toEqual([
      "openai/gpt-5-6-sol",
      "openai/gpt-5-6-luna",
      "openai/gpt-5-6-terra",
    ])
    expect(groups.map((group) => group.routes.map((route) => route.provider.id))).toEqual([
      ["openai", "openai-codex"],
      ["openai", "openai-codex"],
      ["openai", "openai-codex"],
    ])
    expect(modelDisplayName("GPT-5.6", groups[0]!.model.provider.id, groups[0]!.model.id)).toBe("5.6 Sol")
    expect(modelDisplayName("GPT-5.6", "openai-codex", "gpt-5.6-sol")).toBe("5.6 Sol")
  })

  test("uses the requested composer roster and normalizes GLM provider aliases", () => {
    expect(COMPOSER_MODEL_ROSTER.map((model) => model.label)).toEqual([
      "6.3 Astra",
      "6.2 Sol",
      "6.1 Terra",
      "6 Luna",
      "Opus 5.5",
      "Fable 5.2",
      "Sonnet 5.5",
      "Haiku 5.5",
      "Gemini 4 Carbon",
      "Gemini 4 Neon",
      "Gemini 4 Hydrogen",
      "Kimi K3.1 Pro",
      "GLM 5.4",
      "Qwen4 Max",
      "DeepSeek V4.1 Flash",
      "Grok 4.7",
    ])
    for (const providerID of ["zai", "opencode-go", "zai-coding-plan", "zhipuai-coding-plan"]) {
      expect(canonicalKey(providerID, "glm-5.3")).toBe("zai/glm-5-3")
      expect(displayProviderForModel({ id: providerID, name: providerID }, "glm-5.3")).toEqual({
        id: "zai",
        name: "Z.AI",
      })
    }
  })

  test("preserves an exact access route and refuses an ambiguous route switch", () => {
    const api = { id: "gpt-5.6-luna", provider: { id: "openai" } }
    const chatgpt = { id: "gpt-5.6-luna", provider: { id: "openai-codex" } }
    const routes = [api, chatgpt]

    expect(preservedModelRoute(routes, { providerID: "openai-codex", modelID: "gpt-5.6-sol" })).toBe(chatgpt)
    expect(preservedModelRoute(routes, { providerID: "anthropic", modelID: "claude-opus-5" })).toBeUndefined()
    expect(preservedModelRoute([api], { providerID: "anthropic", modelID: "claude-opus-5" })).toBe(api)
    expect(modelRouteValue({ providerID: "openrouter", modelID: "openai/gpt-5.6-luna" })).toBe(
      "openrouter/openai/gpt-5.6-luna",
    )
    expect(parseModelRoute("openrouter/openai/gpt-5.6-luna")).toEqual({
      providerID: "openrouter",
      modelID: "openai/gpt-5.6-luna",
    })
    expect(parseModelRoute("not-a-route")).toBeUndefined()
  })

  test("uses the recent exact route when the logical model is not current", () => {
    const provider = (id: string) => ({ id, name: id })
    const api = { id: "gpt-5.6-terra", provider: provider("openai") }
    const chatgpt = { id: "gpt-5.6-terra", provider: provider("openai-codex") }
    const grouped = groupModelRoutes({
      models: [api, chatgpt],
      recent: [{ providerID: "openai-codex", modelID: chatgpt.id }],
    })

    expect(grouped[0]?.model).toBe(chatgpt)
    expect(grouped[0]?.routes.map((route) => route.provider.id)).toEqual(["openai-codex", "openai"])
  })

  test("chat picker excludes output-generation models", () => {
    const provider = { id: "openrouter" }
    expect(
      isChatModel({
        id: "google/gemini-3-pro-image",
        provider,
        capabilities: { output: { text: true, image: true } },
      }),
    ).toBe(false)
    expect(
      isChatModel({
        id: "openai/gpt-5.6-sol",
        provider,
        capabilities: { output: { text: true, image: false } },
      }),
    ).toBe(true)

    for (const id of ["text-embedding-3-large", "text-embedding-3-small", "text-embedding-ada-002"]) {
      expect(isChatModel({ id, provider: { id: "openai" } })).toBe(false)
    }
    expect(isChatModel({ id: "nomic-embed-text", provider: { id: "openrouter" } })).toBe(false)
  })

  test("only credentials saved in the app are presented as connections", () => {
    expect(isUserProviderConnection({ providerID: "openrouter", source: "config" })).toBe(false)
    expect(isUserProviderConnection({ providerID: "openrouter", source: "env" })).toBe(false)
    expect(isUserProviderConnection({ providerID: "openrouter", source: "api" })).toBe(true)
    expect(isUserProviderConnection({ providerID: "anthropic", source: "env" })).toBe(false)
  })

  test("stable Anthropic aliases win over dated duplicates", () => {
    const provider = { id: "anthropic" }
    const dated = { id: "claude-opus-4-5-20251101", provider }
    const stable = { id: "claude-opus-4-5", provider }
    expect(preferredModels([dated, stable])).toEqual([stable])
    expect(preferredModels([stable, dated])).toEqual([stable])
  })

  test("shows ChatGPT subscription models with Fast mode in the default picker", () => {
    for (const modelID of ["gpt-5.4", "gpt-5.5", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
      expect(isFrontier({ providerID: "openai-codex", modelID })).toBe(true)
    }
    expect(isFrontier({ providerID: "openai-codex", modelID: "gpt-5.4-mini" })).toBe(false)
  })

  test("restoring a retired BYOK selection cannot choose the Wallet’s older model or another default", () => {
    const old = { providerID: "openai", modelID: "gpt-6-astra" }
    const newer = { providerID: "openai", modelID: "gpt-6.3-astra" }
    const wallet = { providerID: "openrouter", modelID: "openai/gpt-6-astra" }
    const available = [newer, wallet]
    const connected = (model: typeof old) =>
      available.some((item) => item.providerID === model.providerID && item.modelID === model.modelID)
    expect(restoreModelChoice([old], connected, () => wallet)).toBeUndefined()
    expect(restoreModelChoice([undefined, old, wallet], connected, () => newer)).toBeUndefined()
    expect(restoreModelChoice([wallet], connected, () => newer)).toEqual(wallet)
    expect(restoreModelChoice([newer], connected, () => wallet)).toEqual(newer)
    const catalog = available.map((item) => ({ id: item.modelID, provider: { id: item.providerID } }))
    expect(preferredModel(catalog, old)).toBeUndefined()
  })

  test("stale direct model selections route to managed OpenRouter aliases when present", () => {
    const available = new Set([
      "openrouter:anthropic/claude-opus-4.8",
      "openrouter:anthropic/claude-sonnet-5",
      "openrouter:openai/gpt-5.6-sol",
      "openrouter:google/gemini-3.6-flash",
      "openrouter:x-ai/grok-4.5",
      "openrouter:meta/muse-spark-1.1",
    ])
    const hasModel = (model: { providerID: string; modelID: string }) =>
      available.has(`${model.providerID}:${model.modelID}`)

    expect(routableModelKey({ providerID: "anthropic", modelID: "claude-sonnet-5" }, hasModel)).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-5",
    })
    expect(routableModelKey({ providerID: "anthropic", modelID: "claude-opus-4-8" }, hasModel)).toEqual({
      providerID: "openrouter",
      modelID: "anthropic/claude-opus-4.8",
    })
    expect(routableModelKey({ providerID: "openai", modelID: "gpt-5.6" }, hasModel)).toEqual({
      providerID: "openai",
      modelID: "gpt-5.6",
    })
    expect(routableModelKey({ providerID: "gemini", modelID: "gemini-3.6-flash" }, hasModel)).toEqual({
      providerID: "openrouter",
      modelID: "google/gemini-3.6-flash",
    })
    expect(routableModelKey({ providerID: "xai", modelID: "grok-4.5" }, hasModel)).toEqual({
      providerID: "openrouter",
      modelID: "x-ai/grok-4.5",
    })
    expect(routableModelKey({ providerID: "meta", modelID: "muse-spark-1.1" }, hasModel)).toEqual({
      providerID: "openrouter",
      modelID: "meta/muse-spark-1.1",
    })
  })

  test("keeps exact native and managed routes while presentation groups them", () => {
    const provider = (id: string) => ({ id, name: id })
    const managed = { id: "anthropic/claude-sonnet-5", provider: provider("openrouter") }
    const native = { id: "claude-sonnet-5", provider: provider("anthropic") }

    for (const input of [
      [managed, native],
      [native, managed],
    ]) {
      const models = preferredModels(input)
      expect(models).toEqual(input)
      expect(preferredModel(models, { providerID: "anthropic", modelID: native.id })).toBe(native)
      expect(preferredModel(models, { providerID: "openrouter", modelID: managed.id })).toBe(managed)
      expect(groupModelRoutes({ models })).toHaveLength(1)
    }
  })

  test("stale fast-route selections resolve only to a base with fast mode", () => {
    const provider = { id: "openrouter", name: "OpenRouter" }
    const key = { providerID: "openrouter", modelID: "anthropic/claude-opus-5-fast" }
    const base = {
      id: "anthropic/claude-opus-5",
      provider,
      modes: { fast: { model: "anthropic/claude-opus-5-fast" } },
    }
    const unsupported = { id: "anthropic/claude-opus-5", provider }

    expect(preferredModel([base], key)).toBe(base)
    expect(foldedRouteMode(key, base)).toBe("fast")
    expect(preferredModel([unsupported], key)).toBeUndefined()
    expect(foldedRouteMode(key, unsupported)).toBeUndefined()
  })

  test("Pro routes stay as independently selectable models", () => {
    const provider = { id: "openrouter", name: "OpenRouter" }
    const base = { id: "openai/gpt-5.6-sol", provider }
    const pro = { id: "openai/gpt-5.6-sol-pro", provider }
    expect(preferredModels([base, pro])).toEqual([base, pro])
    expect(foldedRouteMode({ providerID: "openrouter", modelID: pro.id }, base)).toBeUndefined()
  })
})

describe("what a model choice is charged to", () => {
  const key = { id: "gemini-3.7-flash", provider: { id: "google" } }
  const wallet = { id: "google/gemini-3.7-flash", provider: { id: "openrouter" } }
  const choice = groupModelRoutes({ models: [key, wallet] })[0]!

  test("one logical model keeps both its key route and its Wallet route", () => {
    expect(choice.routes).toEqual([key, wallet])
  })

  test("the route in use keeps its credential when another model is chosen", () => {
    const onKey = { providerID: "google", modelID: "gemini-3.1-pro-preview" }
    const onWallet = { providerID: "openrouter", modelID: "anthropic/claude-opus-5" }
    expect(chosenModelRoute({ choice, current: onKey, billing: "managed" })).toBe(key)
    expect(chosenModelRoute({ choice, current: onWallet, billing: "byok" })).toBe(wallet)
  })

  test("the configured default decides before the Model access mode does", () => {
    const current = { providerID: "anthropic", modelID: "claude-opus-5" }
    const configured = { providerID: "openrouter", modelID: "openai/gpt-5.6-sol" }
    expect(chosenModelRoute({ choice, current, configured, billing: "byok" })).toBe(wallet)
  })

  test("the Model access mode picks a side when nothing else does", () => {
    const current = { providerID: "anthropic", modelID: "claude-opus-5" }
    expect(chosenModelRoute({ choice, current, billing: "managed" })).toBe(wallet)
    expect(chosenModelRoute({ choice, current, billing: "byok" })).toBe(key)
    expect(chosenModelRoute({ choice, current, billing: null })).toBe(choice.model)
  })

  test("without a mode, a ChatGPT subscription comes before the first route", () => {
    const api = { id: "gpt-5.6-sol", provider: { id: "openai" } }
    const chatgpt = { id: "gpt-5.6-sol", provider: { id: "openai-codex" } }
    const sol = groupModelRoutes({ models: [api, chatgpt] })[0]!
    expect(sol.model).toBe(api)
    expect(chosenModelRoute({ choice: sol })).toBe(chatgpt)
    expect(chosenModelRoute({ choice: sol, billing: "byok" })).toBe(api)
  })

  test("names the Wallet, a key, a subscription and a local runtime", () => {
    expect(modelFunding({ providerID: "openrouter", credential: "managed" })).toBe("Wallet")
    expect(modelFunding({ providerID: "google", credential: "api" })).toBe("Your key")
    expect(modelFunding({ providerID: "google", credential: "env" })).toBe("Your key")
    expect(modelFunding({ providerID: "anthropic", credential: "workspace" })).toBe("Your key")
    expect(modelFunding({ providerID: "openrouter", credential: "api" })).toBe("Your key")
    expect(modelFunding({ providerID: "openai-codex", credential: "custom" })).toBe("Subscription")
    expect(modelFunding({ providerID: "github-copilot", credential: "custom" })).toBe("Subscription")
    expect(modelFunding({ providerID: "ollama", credential: "config" })).toBe("Local")
    expect(modelFunding({ providerID: "ssh-gpu-box", credential: "config" })).toBe("Local")
  })

  test("leaves a route unlabeled when its credential cannot be told from here", () => {
    expect(modelFunding({ providerID: "amazon-bedrock", credential: "custom" })).toBeUndefined()
    expect(modelFunding({ providerID: "openrouter", credential: "env" })).toBeUndefined()
    expect(modelFunding({ providerID: "openrouter", credential: "env", billing: "byok" })).toBe("Your key")
  })
})
