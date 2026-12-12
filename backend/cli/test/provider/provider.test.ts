import { afterEach, test, expect, mock } from "bun:test"
import path from "path"

// Mock BunProc and default plugins to prevent actual installations during tests
mock.module("../../src/bun/index", () => ({
  BunProc: {
    install: async (pkg: string, _version?: string) => {
      // Return package name without version for mocking
      const lastAtIndex = pkg.lastIndexOf("@")
      return lastAtIndex > 0 ? pkg.substring(0, lastAtIndex) : pkg
    },
    run: async () => {
      throw new Error("BunProc.run should not be called in tests")
    },
    which: () => process.execPath,
    InstallFailedError: class extends Error {},
  },
}))

const mockPlugin = () => ({})
mock.module("openscience-copilot-auth", () => ({ default: mockPlugin }))
mock.module("openscience-anthropic-auth", () => ({ default: mockPlugin }))
mock.module("@gitlab/openscience-gitlab-auth", () => ({ default: mockPlugin }))

import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { ProviderTransform } from "../../src/provider/transform"
import { Env } from "../../src/env"
import { Auth } from "../../src/auth"
import { ModelsDev } from "../../src/provider/models"
import { MANAGED_MODEL_DETAILS } from "../../src/provider/managed-catalog"
import { OpenScience } from "../../src/openscience"
import { modelPricing, routeRates } from "../../../../frontend/workspace/src/context/model-pricing"

/* Keep this list aligned with live-catalog.test.ts. The committed fixture makes
   PR CI deterministic; the scheduled live check catches upstream delistings. */
const FRONTIER_MODELS = {
  anthropic: ["claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
  openai: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
  xai: [
    "grok-4.3",
    "grok-4.5",
    "grok-build-0.1",
    "grok-4.20-0309-reasoning",
    "grok-4.20-0309-non-reasoning",
    "grok-4.20-multi-agent-0309",
  ],
  moonshotai: ["kimi-k3.1-pro"],
  zai: ["glm-5.3-flash"],
  zhipuai: ["glm-5.3-flash"],
  vercel: ["meta/muse-spark-1.1"],
  openrouter: [
    "anthropic/claude-opus-5",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6.2-astra",
    "openai/gpt-6.2-sol",
    "x-ai/grok-4.5",
    "moonshotai/kimi-k3.1-pro",
    "meta/muse-spark-1.1",
  ],
}
const SONNET = "claude-sonnet-4-6"
const OPUS = "claude-opus-4-5"

test("Ace preserves reviewed fallback models but requires approval for new bound-thinking routes", async () => {
  await using tmp = await tmpdir({
    config: { billing: { llm: "managed" }, provider: { anthropic: { options: { apiKey: "fixture-native-key" } } } },
  })
  await OpenScience.saveSession({
    api_key: "osk_fixture_managed_catalog",
    user_id: "fixture",
    organization_id: "fixture-org",
    workspace_locked: true,
  })
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const provider = (await Provider.list()).openrouter
        expect(provider.source).toBe("managed")
        expect((await Provider.list()).anthropic).toBeDefined()
        expect((await Provider.defaultModel()).providerID).toBe("openrouter")
        await expect(Provider.getModel("openai", "gpt-6-astra")).rejects.toThrow()
        expect((await Provider.getModel("openrouter", "openai/gpt-6-astra")).providerID).toBe("openrouter")
        const available = Object.entries(MANAGED_MODEL_DETAILS).filter(([, model]) => !model.requiresApproval)
        expect(Object.keys(provider.models).sort()).toEqual(available.map(([id]) => id).sort())
        expect(Object.keys(provider.models)).toHaveLength(21)
        // Offline parity with Ace, which serves GPT-6 Sol.
        expect(provider.models["openai/gpt-6-sol"].name).toBe("GPT-6 Sol")
        // No row and no reviewed value: the models.dev value stands.
        expect(provider.models["moonshotai/kimi-k3"].capabilities.temperature).toBe(false)
        expect(provider.models["anthropic/claude-fable-5.1"]).toBeUndefined()
        expect(provider.models["anthropic/claude-fable-5"]).toBeUndefined()
        await expect(Provider.getModel("openrouter", "google/gemini-3.7-flash")).rejects.toThrow()
        await expect(Provider.getModel("openrouter", "meta/muse-spark-1.2")).rejects.toThrow()
        await expect(Provider.getModel("openrouter", "anthropic/claude-fable-5")).rejects.toThrow()
        for (const [id, reviewed] of available) {
          const model = provider.models[id]
          expect(model.api.id).toBe(id)
          expect(model.name).toBe(reviewed.name)
          expect(model.limit.context).toBe(reviewed.context)
          expect(model.limit.output).toBe(reviewed.output)
        }
        expect(provider.models["qwen/qwen3.8-flash"].name).toBe("Qwen 3.8 Flash Next")
        expect(provider.models["nvidia/nemotron-3-ultra-550b-a55b"].capabilities.input.image).toBe(false)
        // The managed envelope accepts text and images only; audio, video and
        // documents are cleared on the Ace route even for multimodal models.
        expect(provider.models["google/gemini-3.8-flash"].capabilities.input.video).toBe(false)
        expect(provider.models["google/gemini-3.8-flash"].capabilities.input.image).toBe(true)
        for (const id of ["openai/gpt-6-luna"]) {
          expect(Object.keys(provider.models[id].variants ?? {})).toEqual([
            "none",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
          ])
          expect(provider.models[id].modes).toEqual({})
        }
        for (const id of ["openai/gpt-6-astra"]) {
          expect(Object.keys(provider.models[id].variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
          expect(provider.models[id].modes).toEqual({})
        }
      },
    })
  } finally {
    await OpenScience.clearSession()
  }
})

test("normalized catalog providers satisfy the public provider schema without an API URL", () => {
  const catalog = ModelsDev.Provider.parse({
    id: "native",
    name: "Native",
    env: [],
    npm: "@ai-sdk/openai",
    models: {
      echo: {
        id: "echo",
        name: "Echo",
        release_date: "2026-01-01",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        limit: {
          context: 128_000,
          output: 4_096,
        },
        options: {},
      },
    },
  })
  const provider = Provider.fromModelsDevProvider(catalog)
  expect(Provider.Info.safeParse(provider).success).toBe(true)
})

test("Codex OAuth allowlist includes the GPT-5.6 family", () => {
  for (const id of ["gpt-5.6-sol", "gpt-5-6-sol", "gpt-5.6-terra", "gpt-5-6-terra", "gpt-5.6-luna", "gpt-5-6-luna"]) {
    expect(Provider.isCodexOAuthModel(id)).toBe(true)
  }
  for (const unsupported of ["gpt-5.6", "gpt-5-6", "gpt-5.2", "gpt-5-2", "gpt-5.3-codex", "gpt-5-3-codex"]) {
    expect(Provider.isCodexOAuthModel(unsupported)).toBe(false)
  }
})

test("Codex OAuth includes the exact GPT-6.1 Sol model without inventing adjacent models", () => {
  expect(Provider.isCodexOAuthModel("gpt-6-sol")).toBe(true)
  expect(Provider.isCodexOAuthModel("gpt-6.1-sol")).toBe(true)
  for (const id of ["gpt-6.1", "gpt-6.1-sol-pro", "gpt-6.1-astra", "gpt-6.1-luna"]) {
    expect(Provider.isCodexOAuthModel(id)).toBe(false)
  }
})

test("Codex OAuth excludes API-only GPT-5.4 models", () => {
  for (const id of ["gpt-5.4", "gpt-5-4", "gpt-5.4-mini", "gpt-5-4-mini"]) {
    expect(Provider.isCodexOAuthModel(id)).toBe(false)
  }
})

test("synthesized Codex OAuth models use Codex variants and preserve model-specific context", async () => {
  const previous = await Auth.get("openai-codex")
  await using tmp = await tmpdir({
    config: {
      // The real Codex plugin performs this provider merge after OAuth. Force
      // the same catalog entry active while default plugins are disabled in
      // the hermetic test preload.
      provider: {
        openai: { options: { apiKey: "openai-test" } },
        "openai-codex": { options: { apiKey: "codex-test" } },
      },
    },
  })
  try {
    await Auth.set("openai-codex", {
      type: "oauth",
      refresh: "refresh-test",
      access: "access-test",
      expires: Date.now() + 60_000,
    })
    Provider.invalidate()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const providers = await Provider.list()
        const codex = providers["openai-codex"]
        expect(codex).toBeDefined()

        const sol = await Provider.getModel("openai-codex", "gpt-5.6-sol")
        expect(sol.providerID).toBe("openai-codex")
        expect(sol.limit.context).toBe(1_050_000)
        expect(sol.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
        expect(Object.keys(sol.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
        expect(Object.keys(sol.modes ?? {})).toEqual(["fast"])
        expect(sol.modes?.fast.provider?.body).toEqual({ service_tier: "priority" })

        const sol6 = await Provider.getModel("openai-codex", "gpt-6-sol")
        expect(sol6.providerID).toBe("openai-codex")
        expect(sol6.api.id).toBe("gpt-6-sol")
        expect(sol6.api.npm).toBe("@ai-sdk/openai")
        expect(sol6.limit).toEqual({ context: 872_000, output: 128_000 })
        expect(sol6.contextOptions).toEqual([272_000, 872_000])
        expect(sol6.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
        expect(Object.keys(sol6.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
        expect(sol6.modes?.fast.provider?.body).toEqual({ service_tier: "priority" })
        expect(sol6.modes?.fast.cost).toBeUndefined()
        expect((await Provider.getModel("openai", sol6.id)).cost.input).toBe(2)

        const sol61 = await Provider.getModel("openai-codex", "gpt-6.1-sol")
        expect(sol61.providerID).toBe("openai-codex")
        expect(sol61.api.id).toBe("gpt-6.1-sol")
        expect(sol61.api.npm).toBe("@ai-sdk/openai")
        expect(sol61.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
        expect(sol61.contextOptions).toEqual([272_000, 1_050_000])
        expect(Object.keys(sol61.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
        expect(Object.keys(sol61.modes ?? {})).toEqual(["fast"])
        expect(sol61.modes?.fast.provider?.body).toEqual({ service_tier: "priority" })
        expect(sol61.modes?.fast.cost).toBeUndefined()
        expect((await Provider.getModel("openai", sol61.id)).cost.input).toBe(2)

        for (const [id, window] of [
          ["gpt-6.2-astra", 272_000],
          ["gpt-6.2-sol", 500_000],
        ] as const) {
          const model = codex.models[id]
          expect(model.api.id).toBe(id)
          expect(model.limit).toEqual({ context: 872_000, output: 128_000 })
          expect(model.contextOptions).toEqual([window, 872_000])
          expect(model.contextDefault).toBe(window)
          expect(model.capabilities.input.pdf).toBe(false)
          expect(model.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
          expect(model.modes?.fast.provider?.body).toEqual({ service_tier: "priority" })
          expect(Object.keys(model.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
          expect(ProviderTransform.options({ model, sessionID: "fixture" }).reasoningEffort).toBe("low")
        }

        expect(codex.models["gpt-5.4"]).toBeUndefined()
        expect(codex.models["gpt-5.4-mini"]).toBeUndefined()
        expect(providers.openai?.models["gpt-5.4"]).toBeDefined()
        expect(providers.openai?.models["gpt-5.4-mini"]).toBeDefined()
        expect(codex.name).toBe("OpenAI (Codex subscription)")

        const publicSol = await Provider.getModel("openai", "gpt-5.6-sol")
        const astra = await Provider.getModel("openai-codex", "gpt-6-astra")
        expect(astra.limit).toEqual({ context: 872_000, output: 128_000 })
        expect(astra.contextOptions).toEqual([272_000, 872_000])
        expect(astra.modes).toBeUndefined()
        expect(Object.keys(astra.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
        for (const retired of [sol.id, sol6.id, sol61.id, astra.id]) {
          expect(codex.models[retired]).toBeUndefined()
          expect(providers.openai.models[retired]).toBeUndefined()
        }
        for (const [id, model] of Object.entries(codex.models)) {
          expect(model.limit.context).toBe(
            id === "gpt-6-astra" || id === "gpt-6-sol" || id === "gpt-6.2-astra" || id === "gpt-6.2-sol"
              ? 872_000
              : providers.openai?.models[id]?.limit.context,
          )
        }
        expect(Object.keys(publicSol?.variants ?? {})).toEqual(["none", "low", "medium", "high", "xhigh", "max"])
      },
    })
  } finally {
    if (previous) await Auth.set("openai-codex", previous)
    else await Auth.remove("openai-codex")
    Provider.invalidate()
  }
})

test("current frontier models are routable from the seeded catalog", async () => {
  await using tmp = await tmpdir({
    config: {
      provider: Object.fromEntries(Object.keys(FRONTIER_MODELS).map((id) => [id, {}])),
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      for (const [provider, expected] of Object.entries(FRONTIER_MODELS)) {
        const models = Object.keys(providers[provider]?.models ?? {})
        for (const id of expected) {
          if (models.includes(id)) continue
          throw new Error(
            `test fixture is missing ${provider}/${id} — regenerate test/fixture/models-catalog.json.gz or update FRONTIER_MODELS (the scheduled live-catalog job catches upstream delistings)`,
          )
        }
      }
      for (const [provider, id] of [
        ["anthropic", "claude-sonnet-5"],
        ["anthropic", "claude-haiku-4-5"],
        ["anthropic", "claude-haiku-4-5-20251001"],
        ["anthropic", "claude-fable-5-1"],
        ["openrouter", "anthropic/claude-sonnet-5"],
        ["openrouter", "anthropic/claude-haiku-4.5"],
        ["openrouter", "moonshotai/kimi-k3"],
        ["moonshotai", "kimi-k3"],
      ]) {
        expect(providers[provider].models[id]).toBeUndefined()
        expect((await Provider.getModel(provider, id)).id).toBe(id)
      }
      expect(Object.keys(providers["moonshotai"].models["kimi-k3.1-pro"].variants ?? {})).toEqual([
        "low",
        "high",
        "max",
      ])
      expect(Object.keys(providers["xai"].models["grok-4.3"].variants ?? {})).toEqual(["none", "low", "medium", "high"])
      expect(Object.keys(providers["xai"].models["grok-4.5"].variants ?? {})).toEqual(["low", "medium", "high"])
      expect(providers["xai"].models["grok-4.5"].cost.cache.read).toBe(0.3)
      expect(providers["openrouter"].models["x-ai/grok-4.5"].cost.cache.read).toBe(0.5)
      expect(Object.keys(providers["xai"].models["grok-4.20-multi-agent-0309"].variants ?? {})).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
      ])
      expect((providers["openai"].models["gpt-5.4"] as any).modes?.fast?.provider?.body).toEqual({
        service_tier: "priority",
      })
      const oldSol = await Provider.getModel("openrouter", "openai/gpt-5.6-sol")
      expect(Object.keys((await Provider.getModel("openai", "gpt-5.6-sol")).modes ?? {})).toEqual(["fast"])
      expect(oldSol.modes?.fast?.provider?.body).toEqual({
        service_tier: "priority",
      })
      expect(oldSol.modes?.fast?.cost?.input).toBe(oldSol.cost.input * 2)
      expect(providers["openrouter"].models["x-ai/grok-4.5"].modes?.fast).toBeUndefined()
      expect(providers["openrouter"].models["anthropic/claude-opus-5"].modes?.fast).toBeUndefined()
      expect(providers["xai"].models["grok-4.5"].modes?.fast).toBeUndefined()
      expect(oldSol.modes?.pro).toBeUndefined()
      expect(providers["openrouter"].models["openai/gpt-5.6-sol-pro"]).toBeDefined()
      expect((providers["anthropic"].models["claude-opus-4-8"] as any).modes?.fast?.provider?.body).toEqual({
        speed: "fast",
      })
      expect((providers["anthropic"].models["claude-opus-4-8"] as any).modes?.fast?.provider?.headers).toEqual({
        "anthropic-beta": "fast-mode-2026-02-01",
      })
      expect((providers["anthropic"].models["claude-opus-4-7"] as any).modes).toBeUndefined()
      expect((providers["anthropic"].models["claude-opus-4-6"] as any).modes).toBeUndefined()
    },
  })
})

test("Codex OAuth exposes current GPTs as subscription models", async () => {
  await Auth.set("openai-codex", {
    type: "oauth",
    refresh: "test-refresh",
    access: "test-access",
    expires: Date.now() + 60_000,
  })
  await using tmp = await tmpdir({
    config: {
      provider: {
        "openai-codex": {},
      },
    },
  })
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const providers = await Provider.list()
        const codex = providers["openai-codex"]
        expect(codex).toBeDefined()
        for (const id of FRONTIER_MODELS.openai.filter((modelID) => Provider.isCodexOAuthModel(modelID))) {
          expect(codex.models[id]).toBeDefined()
          expect(codex.models[id].providerID).toBe("openai-codex")
          expect(codex.models[id].cost).toEqual({
            input: 0,
            output: 0,
            cache: { read: 0, write: 0 },
          })
          expect(Object.keys(codex.models[id].modes ?? {})).toEqual(["fast"])
        }
      },
    })
  } finally {
    await Auth.remove("openai-codex")
    Provider.invalidate()
  }
})

test("direct BYOK advertises the current Sol, retains exact older requests, and loads Grok and Muse", async () => {
  await using tmp = await tmpdir({})
  try {
    await Instance.provide({
      directory: tmp.path,
      init: async () => {
        Env.set("OPENAI_API_KEY", "sk-openai-user")
        Env.set("XAI_API_KEY", "xai-user")
        Env.set("META_MODEL_API_KEY", "meta-user")
        Provider.invalidate()
      },
      fn: async () => {
        const providers = await Provider.list()
        for (const id of ["gpt-6.2-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
          expect(providers.openai.models[id]?.api.id).toBe(id)
        }
        for (const id of ["gpt-5.6", "gpt-5.6-sol"]) {
          expect(providers.openai.models[id]).toBeUndefined()
          expect((await Provider.getModel("openai", id)).api.id).toBe(id)
        }
        const grok = providers["xai"]?.models["grok-4.5"]
        expect(grok).toBeDefined()
        const grokLanguage = await Provider.getLanguage(grok!)
        expect(grokLanguage.provider).toBe("xai.responses")
        const muse = providers["meta"]?.models["muse-spark-1.1"]
        expect(muse).toBeDefined()
        expect(muse?.release_date).toBe("2026-07-09")
        expect(muse?.limit).toMatchObject({ context: 1_048_576, output: 131_072 })
        const language = await Provider.getLanguage(muse!)
        expect(language.provider).toBe("meta.responses")
      },
    })
  } finally {
    for (const key of ["OPENAI_API_KEY", "XAI_API_KEY", "META_MODEL_API_KEY"]) delete process.env[key]
    Provider.invalidate()
  }
})

const MANAGED_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_GENERATIVE_AI_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_BASE_URL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
] as const
const PROVIDER_ENV_KEYS = [
  ...MANAGED_ENV_KEYS,
  "XAI_API_KEY",
  "META_MODEL_API_KEY",
  "GITHUB_TOKEN",
  "MULTI_ENV_KEY_1",
  "MULTI_ENV_KEY_2",
  "SINGLE_ENV_KEY",
  "PRIMARY_KEY",
  "FALLBACK_KEY",
] as const
const providerEnv = new Map(PROVIDER_ENV_KEYS.map((key) => [key, process.env[key]]))

function clearManagedLLMEnv() {
  for (const key of MANAGED_ENV_KEYS) {
    delete process.env[key]
  }
}

afterEach(() => {
  for (const key of PROVIDER_ENV_KEYS) {
    const value = providerEnv.get(key)
    if (value === undefined) delete process.env[key]
    if (value !== undefined) process.env[key] = value
  }
  Provider.invalidate()
})

test("provider loaded from env variable", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      // Provider should retain its connection source even if custom loaders
      // merge additional options.
      expect(providers["anthropic"].source).toBe("env")
      expect(providers["anthropic"].options.headers["anthropic-beta"]).toBeDefined()
    },
  })
})

test("repository GitHub tokens do not masquerade as Copilot inference credentials", async () => {
  await using tmp = await tmpdir({})
  try {
    await Instance.provide({
      directory: tmp.path,
      init: async () => {
        Env.set("GITHUB_TOKEN", "github-app-server-token")
        Provider.invalidate()
      },
      fn: async () => {
        const providers = await Provider.list()
        expect(providers["github-copilot"]).toBeUndefined()
        expect(providers["github-copilot-enterprise"]).toBeUndefined()
      },
    })
  } finally {
    delete process.env.GITHUB_TOKEN
    Provider.invalidate()
  }
})

test("provider loaded from config with apiKey option", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              options: {
                apiKey: "config-api-key",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
    },
  })
})

test("disabled_providers excludes provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          disabled_providers: ["anthropic"],
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeUndefined()
    },
  })
})

test("enabled_providers restricts to only listed providers", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          enabled_providers: ["anthropic"],
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
      Env.set("OPENAI_API_KEY", "test-openai-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      expect(providers["openai"]).toBeUndefined()
    },
  })
})

test("openrouter with a BYOK env key routes to public OpenRouter with that key", async () => {
  await using tmp = await tmpdir({})
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENROUTER_API_KEY", "sk-or-user-byok")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openrouter"]).toBeDefined()
      expect(providers["openrouter"].options["apiKey"]).toBe("sk-or-user-byok")
      expect(providers["openrouter"].options["baseURL"]).toBe("https://openrouter.ai/api/v1")
    },
  })
})

test("a BYOK openrouter key overrides a path-prefixed synced proxy base URL (no misroute)", async () => {
  await using tmp = await tmpdir({})
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENROUTER_API_KEY", "sk-or-user-byok")
      // A proxy base URL left in env from a prior managed session must NOT
      // capture the user's own key, including when Atlas is hosted below a
      // path prefix. The resolver pins it to public OpenRouter.
      Env.set("OPENROUTER_BASE_URL", "https://atlas.example/control/api/llm/proxy/openrouter/v1")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openrouter"].options["apiKey"]).toBe("sk-or-user-byok")
      expect(providers["openrouter"].options["baseURL"]).toBe("https://openrouter.ai/api/v1")
    },
  })
})

test("a generic BYOK provider never sends its key to a path-prefixed Atlas proxy", async () => {
  await using tmp = await tmpdir({})
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENAI_API_KEY", "sk-openai-user-byok")
      Env.set("OPENAI_BASE_URL", "https://atlas.example/control/api/llm/proxy/openai/v1")
      Provider.invalidate()
    },
    fn: async () => {
      const openai = (await Provider.list())["openai"]
      const model = openai.models["gpt-6.2-sol"]
      expect(model).toBeDefined()
      expect(Provider.effectiveKey(openai)).toBe("sk-openai-user-byok")
      const language = await Provider.getLanguage(model)
      const requestURL = (language as any).config.url({ path: "/responses" })
      expect(requestURL).toBe("https://api.openai.com/v1/responses")
      expect(requestURL).not.toContain("/api/llm/proxy/")
    },
  })
})

test("openrouter BYOK honours a custom (non-Atlas) OPENROUTER_BASE_URL gateway", async () => {
  await using tmp = await tmpdir({})
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENROUTER_API_KEY", "sk-or-user-byok")
      // A user's own OpenRouter-compatible gateway — must be preserved, not
      // forced to public openrouter.ai (only the Atlas proxy is swapped out).
      Env.set("OPENROUTER_BASE_URL", "https://my-gateway.example/api/v1")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openrouter"].options["apiKey"]).toBe("sk-or-user-byok")
      expect(providers["openrouter"].options["baseURL"]).toBe("https://my-gateway.example/api/v1")
    },
  })
})

test("openrouter on a BYOK key honors the user's explicit whitelist", async () => {
  await using tmp = await tmpdir({
    config: {
      provider: { openrouter: { whitelist: ["deepseek/deepseek-r1"] } },
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENROUTER_API_KEY", "sk-or-user-byok")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openrouter"]).toBeDefined()
      expect(Object.keys(providers["openrouter"].models)).toEqual(["deepseek/deepseek-r1"])
    },
  })
})

test("google forwards a GOOGLE_API_KEY alias to the SDK apiKey (SDK only reads GOOGLE_GENERATIVE_AI_API_KEY)", async () => {
  await using tmp = await tmpdir({})
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      // Detected from the alias, but @ai-sdk/google won't auto-load it — the
      // loader must forward it or calls fail with "API key is missing".
      Env.set("GOOGLE_API_KEY", "AIza-google-alias")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["google"]).toBeDefined()
      expect(providers["google"].options["apiKey"]).toBe("AIza-google-alias")
    },
  })
})

test("model whitelist filters models for provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              whitelist: [SONNET],
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      const models = Object.keys(providers["anthropic"].models)
      expect(models).toContain(SONNET)
      expect(models.length).toBe(1)
    },
  })
})

test("model blacklist excludes specific models", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              blacklist: [SONNET],
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      const models = Object.keys(providers["anthropic"].models)
      expect(models).not.toContain(SONNET)
    },
  })
})

test("custom model alias via config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                "my-alias": {
                  id: SONNET,
                  name: "My Custom Alias",
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      expect(providers["anthropic"].models["my-alias"]).toBeDefined()
      expect(providers["anthropic"].models["my-alias"].name).toBe("My Custom Alias")
    },
  })
})

test("custom provider with npm package", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "custom-provider": {
              name: "Custom Provider",
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.custom.com/v1",
              env: ["CUSTOM_API_KEY"],
              models: {
                "custom-model": {
                  name: "Custom Model",
                  tool_call: true,
                  limit: {
                    context: 128000,
                    output: 4096,
                  },
                },
              },
              options: {
                apiKey: "custom-key",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["custom-provider"]).toBeDefined()
      expect(providers["custom-provider"].name).toBe("Custom Provider")
      expect(providers["custom-provider"].models["custom-model"]).toBeDefined()
    },
  })
})

test("custom provider model exposes configured service modes", async () => {
  await using tmp = await tmpdir({
    config: {
      provider: {
        e2e: {
          name: "E2E",
          npm: "@ai-sdk/openai-compatible",
          options: {
            apiKey: "test-key",
            baseURL: "https://e2e.test/v1",
          },
          models: {
            echo: {
              name: "Echo",
              limit: { context: 128_000, output: 4_096 },
              options: {
                apiKey: "model-secret",
              },
              headers: {
                authorization: "Bearer model-secret",
              },
              variants: {
                careful: {
                  apiKey: "variant-secret",
                },
              },
              experimental: {
                modes: {
                  fast: {
                    cost: {
                      input: 6,
                      output: 30,
                      cache_read: 0.6,
                      cache_write: 7.5,
                    },
                    provider: {
                      body: { service_tier: "priority", api_key: "mode-secret" },
                      headers: { authorization: "Bearer mode-secret" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  })

  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers.e2e.models.echo.api.url).toBe("https://e2e.test/v1")
      expect(Object.keys(providers.e2e.models.echo.modes ?? {})).toEqual(["fast"])
      expect(providers.e2e.models.echo.modes?.fast.cost).toEqual({
        input: 6,
        output: 30,
        cache: { read: 0.6, write: 7.5 },
      })
      expect(providers.e2e.models.echo.modes?.fast.provider?.body).toEqual({
        service_tier: "priority",
        api_key: "mode-secret",
      })

      const redacted = Provider.redact(providers.e2e)
      expect(Provider.Info.safeParse(redacted).success).toBe(true)
      expect(redacted.options).toEqual({})
      expect(redacted.models.echo.api.url).toBeUndefined()
      expect(redacted.models.echo.options).toEqual({})
      expect(redacted.models.echo.headers).toEqual({})
      expect(redacted.models.echo.variants).toEqual({ careful: {} })
      expect(redacted.models.echo.modes?.fast.provider).toBeUndefined()
      expect(redacted.models.echo.modes?.fast.pricing).toBeUndefined()
      expect(redacted.models.echo.modes?.fast.cost).toEqual({
        input: 6,
        output: 30,
        cache: { read: 0.6, write: 7.5 },
      })
    },
  })
})

test("public managed Fast pricing survives redaction and feeds frontend rates without exposing secrets", async () => {
  await using tmp = await tmpdir({
    config: {
      provider: {
        e2e: {
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "provider-secret", baseURL: "https://e2e.test/v1" },
          models: { echo: { name: "Echo", limit: { context: 1_050_000, output: 32_000 } } },
        },
      },
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const provider = (await Provider.list()).e2e
      const pricing = {
        upstream_provider: "openrouter" as const,
        hosting_provider: "openai" as const,
        funding_fee_bps: 0,
        billing_basis: "openai_token_usage",
        audited_at: "2026-09-25",
        source_url: "https://platform.openai.com/docs/pricing",
      }
      const fast = {
        cost: {
          input: 4,
          output: 20,
          cache: { read: 0.4, write: 5 },
          tiers: [{ input: 8, output: 30, cache: { read: 0.8, write: 10 }, threshold: 272_000 }],
        },
        pricing: { ...pricing, apiKey: "pricing-secret", headers: { authorization: "nested-secret" } },
        provider: {
          body: { service_tier: "priority", api_key: "mode-secret" },
          headers: { authorization: "Bearer mode-secret" },
        },
      }
      const models = Object.fromEntries(
        ["openai/gpt-6-astra", "openai/gpt-6-sol", "openai/gpt-6-luna"].map((id) => [
          id,
          {
            ...provider.models.echo,
            id,
            providerID: "openrouter",
            options: { apiKey: "model-secret" },
            headers: { authorization: "Bearer model-secret" },
            variants: { careful: { apiKey: "variant-secret" } },
            pricing: { ...pricing, hosting_provider: "azure" as const, billing_basis: "azure_token_usage" },
            cost: {
              input: 2,
              output: 10,
              cache: { read: 0.2, write: 2.5 },
              tiers: [{ input: 4, output: 15, cache: { read: 0.4, write: 5 }, threshold: 272_000 }],
            },
            modes: { fast },
          },
        ]),
      )
      const serialized = JSON.stringify(Provider.redact({ ...provider, id: "openrouter", source: "managed", models }))
      expect(serialized).not.toContain("secret")
      expect(serialized).not.toContain("e2e.test")
      expect(serialized).not.toContain("service_tier")
      const served = Provider.Info.parse(JSON.parse(serialized))
      for (const model of Object.values(served.models)) {
        expect(model.modes?.fast.pricing).toEqual(pricing)
        expect(model.modes?.fast.provider).toBeUndefined()
        expect(model.modes?.fast.cost).toEqual(fast.cost)
        const input = {
          access: "managed" as const,
          pricing: model.pricing,
          cost: model.cost,
          fast: model.modes?.fast.cost,
          fastPricing: model.modes?.fast.pricing,
        }
        expect(routeRates(input)).toEqual({
          standard: { input: 2, output: 10 },
          fast: { input: 4, output: 20 },
          multiple: 2,
          tiers: [{ threshold: 272_000, standard: { input: 4, output: 15 }, fast: { input: 8, output: 30 } }],
          basis: "wallet",
        })
        const display = modelPricing(input)
        expect(display.lines).toContainEqual({ label: "Fast · Input", value: "$4.00" })
        expect(display.lines).toContainEqual({ label: "Fast · Over 272,000 input · Output", value: "$30.00" })
        expect(JSON.stringify(display)).not.toMatch(/OpenAI|Azure|OpenRouter|fee|%/)
      }
      expect(models["openai/gpt-6-sol"].modes.fast.provider.body.service_tier).toBe("priority")
    },
  })
})

test("configured native provider without a URL keeps the SDK public endpoint", async () => {
  await using tmp = await tmpdir({
    config: {
      provider: {
        native: {
          name: "Native OpenAI",
          npm: "@ai-sdk/openai",
          options: {
            apiKey: "test-key",
          },
          models: {
            echo: {
              name: "Echo",
              limit: { context: 128_000, output: 4_096 },
            },
          },
        },
      },
    },
  })

  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.remove("OPENAI_BASE_URL")
      Provider.invalidate()
    },
    fn: async () => {
      const model = await Provider.getModel("native", "echo")
      expect(model.api.url).toBeUndefined()

      const language = await Provider.getLanguage(model)
      const requestURL = (language as any).config.url({ path: "/responses" })
      expect(requestURL).toBe("https://api.openai.com/v1/responses")
    },
  })
})

test("env variable takes precedence, config merges options", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              options: {
                timeout: 60000,
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "env-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      // Config options should be merged
      expect(providers["anthropic"].options.timeout).toBe(60000)
    },
  })
})

test("getModel returns model for valid provider/model", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model = await Provider.getModel("anthropic", SONNET)
      expect(model).toBeDefined()
      expect(model.providerID).toBe("anthropic")
      expect(model.id).toBe(SONNET)
      const language = await Provider.getLanguage(model)
      expect(language).toBeDefined()
    },
  })
})

test("getModel throws ModelNotFoundError for invalid model", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      expect(Provider.getModel("anthropic", "nonexistent-model")).rejects.toThrow()
    },
  })
})

test("getModel throws ModelNotFoundError for invalid provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect(Provider.getModel("nonexistent-provider", "some-model")).rejects.toThrow()
    },
  })
})

test("parseModel correctly parses provider/model string", () => {
  const result = Provider.parseModel("anthropic/claude-sonnet-4")
  expect(result.providerID).toBe("anthropic")
  expect(result.modelID).toBe("claude-sonnet-4")
})

test("parseModel handles model IDs with slashes", () => {
  const result = Provider.parseModel("openrouter/anthropic/claude-3-opus")
  expect(result.providerID).toBe("openrouter")
  expect(result.modelID).toBe("anthropic/claude-3-opus")
})

test.each([undefined, {}])("defaultModel finds available models with empty provider config %j", async (provider) => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider,
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model = await Provider.defaultModel()
      expect(model.providerID).toBeDefined()
      expect(model.modelID).toBeDefined()
    },
  })
})

test("defaultModel respects an explicitly configured predecessor", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          model: "anthropic/claude-sonnet-5",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model = await Provider.defaultModel()
      expect(model.providerID).toBe("anthropic")
      expect(model.modelID).toBe("claude-sonnet-5")
    },
  })
})

test("a configured predecessor requires a new choice if its connection is gone", async () => {
  await using tmp = await tmpdir({
    config: { model: "openai/gpt-6-astra", provider: { anthropic: { options: { apiKey: "fixture-native-key" } } } },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect((await Provider.list()).anthropic).toBeDefined()
      await expect(Provider.defaultModel()).rejects.toThrow("openai/gpt-6-astra is unavailable on this connection")
    },
  })
})

test("provider with baseURL from config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "custom-openai": {
              name: "Custom OpenAI",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "gpt-4": {
                  name: "GPT-4",
                  tool_call: true,
                  limit: { context: 128000, output: 4096 },
                },
              },
              options: {
                apiKey: "test-key",
                baseURL: "https://custom.openai.com/v1",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["custom-openai"]).toBeDefined()
      expect(providers["custom-openai"].options.baseURL).toBe("https://custom.openai.com/v1")
    },
  })
})

test("model cost defaults to zero when not specified", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "test-provider": {
              name: "Test Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "test-model": {
                  name: "Test Model",
                  tool_call: true,
                  limit: { context: 128000, output: 4096 },
                },
              },
              options: {
                apiKey: "test-key",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["test-provider"].models["test-model"]
      expect(model.cost.input).toBe(0)
      expect(model.cost.output).toBe(0)
      expect(model.cost.cache.read).toBe(0)
      expect(model.cost.cache.write).toBe(0)
    },
  })
})

test("model options are merged from existing model", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  options: {
                    customOption: "custom-value",
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.options.customOption).toBe("custom-value")
    },
  })
})

test("provider removed when all models filtered out", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              whitelist: ["nonexistent-model"],
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeUndefined()
    },
  })
})

test("closest finds model by partial match", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const result = await Provider.closest("anthropic", ["sonnet-4"])
      expect(result).toBeDefined()
      expect(result?.providerID).toBe("anthropic")
      expect(result?.modelID).toContain("sonnet-4")
    },
  })
})

test("closest returns undefined for nonexistent provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const result = await Provider.closest("nonexistent", ["model"])
      expect(result).toBeUndefined()
    },
  })
})

test("getModel uses realIdByKey for aliased models", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                "my-sonnet": {
                  id: SONNET,
                  name: "My Sonnet Alias",
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"].models["my-sonnet"]).toBeDefined()

      const model = await Provider.getModel("anthropic", "my-sonnet")
      expect(model).toBeDefined()
      expect(model.id).toBe("my-sonnet")
      expect(model.name).toBe("My Sonnet Alias")
    },
  })
})

test("provider api field sets model api.url", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "custom-api": {
              name: "Custom API",
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.example.com/v1",
              env: [],
              models: {
                "model-1": {
                  name: "Model 1",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
              options: {
                apiKey: "test-key",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      // api field is stored on model.api.url, used by getSDK to set baseURL
      expect(providers["custom-api"].models["model-1"].api.url).toBe("https://api.example.com/v1")
    },
  })
})

test("explicit baseURL overrides api field", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "custom-api": {
              name: "Custom API",
              npm: "@ai-sdk/openai-compatible",
              api: "https://api.example.com/v1",
              env: [],
              models: {
                "model-1": {
                  name: "Model 1",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
              options: {
                apiKey: "test-key",
                baseURL: "https://custom.override.com/v1",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["custom-api"].options.baseURL).toBe("https://custom.override.com/v1")
    },
  })
})

test("model inherits properties from existing database model", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  name: "Custom Name for Sonnet",
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.name).toBe("Custom Name for Sonnet")
      expect(model.capabilities.toolcall).toBe(true)
      expect(model.capabilities.attachment).toBe(true)
      expect(model.limit.context).toBeGreaterThan(0)
    },
  })
})

test("disabled_providers prevents loading even with env var", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          disabled_providers: ["openai"],
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENAI_API_KEY", "test-openai-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openai"]).toBeUndefined()
    },
  })
})

test("enabled_providers with empty array allows no providers", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          enabled_providers: [],
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
      Env.set("OPENAI_API_KEY", "test-openai-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(Object.keys(providers).length).toBe(0)
    },
  })
})

test("whitelist and blacklist can be combined", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              whitelist: [SONNET, OPUS],
              blacklist: [OPUS],
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      const models = Object.keys(providers["anthropic"].models)
      expect(models).toContain(SONNET)
      expect(models).not.toContain(OPUS)
      expect(models.length).toBe(1)
    },
  })
})

test("model modalities default correctly", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "test-provider": {
              name: "Test",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "test-model": {
                  name: "Test Model",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["test-provider"].models["test-model"]
      expect(model.capabilities.input.text).toBe(true)
      expect(model.capabilities.output.text).toBe(true)
    },
  })
})

test("model with custom cost values", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "test-provider": {
              name: "Test",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "test-model": {
                  name: "Test Model",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                  cost: {
                    input: 5,
                    output: 15,
                    cache_read: 2.5,
                    cache_write: 7.5,
                  },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["test-provider"].models["test-model"]
      expect(model.cost.input).toBe(5)
      expect(model.cost.output).toBe(15)
      expect(model.cost.cache.read).toBe(2.5)
      expect(model.cost.cache.write).toBe(7.5)
    },
  })
})

test("getSmallModel returns appropriate small model", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model = await Provider.getSmallModel("anthropic")
      expect(model).toBeDefined()
      expect(model?.id).toBe("claude-haiku-5-5")
    },
  })
})

test("getSmallModel respects config small_model override", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          small_model: "anthropic/claude-sonnet-5",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model = await Provider.getSmallModel("anthropic")
      expect(model).toBeDefined()
      expect(model?.providerID).toBe("anthropic")
      expect(model?.id).toBe("claude-sonnet-5")
    },
  })
})

test("a third-party catalog retires an older model only when its own successor is present", () => {
  const openai = Provider.fromModelsDevProvider(
    ModelsDev.Provider.parse({ id: "openai", name: "OpenAI", env: [], models: {} }),
  )
  const older = openai.models["gpt-6.1-sol"]
  const current = openai.models["gpt-6.2-sol"]
  const subscription = { ...openai, id: "github-copilot", models: { [older.id]: older } }
  expect(Provider.advertised(subscription).models[older.id]).toBe(older)
  const updated = { ...subscription, models: { [older.id]: older, [current.id]: current } }
  expect(Object.keys(Provider.advertised(updated).models)).toEqual([current.id])
  expect(Provider.defaults({ openai: Provider.advertised(openai), empty: { ...subscription, models: {} } })).toEqual({
    openai: current.id,
  })
})

test("provider.sort prioritizes preferred models", () => {
  const models = [
    { id: "random-model", name: "Random" },
    { id: "claude-sonnet-4-latest", name: "Claude Sonnet 4" },
    { id: "gpt-5-turbo", name: "GPT-5 Turbo" },
    { id: "other-model", name: "Other" },
  ] as any[]

  const sorted = Provider.sort(models)
  expect(sorted[0].id).toContain("sonnet-4")
  expect(sorted[0].id).toContain("latest")
  expect(sorted[sorted.length - 1].id).not.toContain("gpt-5")
  expect(sorted[sorted.length - 1].id).not.toContain("sonnet-4")
})

test("provider.sort never leads with a model that cannot run the research loop", () => {
  const caps = (toolcall: boolean, output: Partial<Record<"text" | "image" | "audio" | "video", boolean>>) => ({
    toolcall,
    output: { text: false, image: false, audio: false, video: false, pdf: false, ...output },
  })
  const models = [
    { id: "gemini-3-pro-image-preview", capabilities: caps(false, { text: true, image: true }) },
    { id: "gemini-3.1-flash-lite-image", capabilities: caps(true, { text: true, image: true }) },
    { id: "gemini-3.1-flash-tts-preview", capabilities: caps(false, { audio: true }) },
    { id: "gemini-embedding-2", capabilities: caps(false, { text: true }) },
    { id: "veo-3.1-generate-preview", capabilities: caps(false, { video: true }) },
    { id: "gemini-3.1-pro-preview", capabilities: caps(true, { text: true }) },
    { id: "gemini-2.5-flash", capabilities: caps(true, { text: true }) },
  ] as any[]

  const sorted = Provider.sort(models).map((model) => model.id)
  expect(sorted[0]).toBe("gemini-3.1-pro-preview")
  expect(sorted[1]).toBe("gemini-2.5-flash")
  // The model itself leads its own suffixed variants and dated snapshots.
  const variants = [
    { id: "gemini-3.1-pro-preview-customtools", capabilities: caps(true, { text: true }) },
    { id: "gemini-3.1-pro-preview", capabilities: caps(true, { text: true }) },
    { id: "claude-sonnet-4-5-20250929", capabilities: caps(true, { text: true }) },
    { id: "claude-sonnet-4-5", capabilities: caps(true, { text: true }) },
  ] as any[]
  expect(Provider.sort(variants.slice(0, 2))[0].id).toBe("gemini-3.1-pro-preview")
  expect(Provider.sort(variants.slice(2))[0].id).toBe("claude-sonnet-4-5")
  // A provider with nothing agent-capable still has a first model to name.
  expect(Provider.sort(models.slice(0, 1))[0].id).toBe("gemini-3-pro-image-preview")
})

test("multiple providers can be configured simultaneously", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              options: { timeout: 30000 },
            },
            openai: {
              options: { timeout: 60000 },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-anthropic-key")
      Env.set("OPENAI_API_KEY", "test-openai-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"]).toBeDefined()
      expect(providers["openai"]).toBeDefined()
      expect(providers["anthropic"].options.timeout).toBe(30000)
      expect(providers["openai"].options.timeout).toBe(60000)
    },
  })
})

test("legacy non-OpenRouter managed keys without proxy URLs are removed", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      clearManagedLLMEnv()
      Env.set("OPENAI_API_KEY", "thk_missing_proxy")
      Env.set("GOOGLE_GENERATIVE_AI_API_KEY", "thk_missing_google_proxy")
      Provider.invalidate()
    },
    fn: async () => {
      const providers = await Provider.list()
      for (const providerID of ["openai", "google"]) {
        expect(providers[providerID]).toBeUndefined()
      }
    },
  })
})

test("provider with custom npm package", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "local-llm": {
              name: "Local LLM",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "llama-3": {
                  name: "Llama 3",
                  tool_call: true,
                  limit: { context: 8192, output: 2048 },
                },
              },
              options: {
                apiKey: "not-needed",
                baseURL: "http://localhost:11434/v1",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["local-llm"]).toBeDefined()
      expect(providers["local-llm"].models["llama-3"].api.npm).toBe("@ai-sdk/openai-compatible")
      expect(providers["local-llm"].options.baseURL).toBe("http://localhost:11434/v1")
    },
  })
})

// Edge cases for model configuration

test("model alias name defaults to alias key when id differs", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                sonnet: {
                  id: SONNET,
                  // no name specified - should default to "sonnet" (the key)
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["anthropic"].models["sonnet"].name).toBe("sonnet")
    },
  })
})

test("provider with multiple env var options only includes apiKey when single env", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "multi-env": {
              name: "Multi Env Provider",
              npm: "@ai-sdk/openai-compatible",
              env: ["MULTI_ENV_KEY_1", "MULTI_ENV_KEY_2"],
              models: {
                "model-1": {
                  name: "Model 1",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
              options: {
                baseURL: "https://api.example.com/v1",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("MULTI_ENV_KEY_1", "test-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["multi-env"]).toBeDefined()
      // When multiple env options exist, key should NOT be auto-set
      expect(providers["multi-env"].key).toBeUndefined()
    },
  })
})

test("provider with single env var includes apiKey automatically", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "single-env": {
              name: "Single Env Provider",
              npm: "@ai-sdk/openai-compatible",
              env: ["SINGLE_ENV_KEY"],
              models: {
                "model-1": {
                  name: "Model 1",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
              options: {
                baseURL: "https://api.example.com/v1",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("SINGLE_ENV_KEY", "my-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["single-env"]).toBeDefined()
      // Single env option should auto-set key
      expect(providers["single-env"].key).toBe("my-api-key")
    },
  })
})

test("model cost overrides existing cost values", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  cost: {
                    input: 999,
                    output: 888,
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.cost.input).toBe(999)
      expect(model.cost.output).toBe(888)
    },
  })
})

test("completely new provider not in database can be configured", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "brand-new-provider": {
              name: "Brand New",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              api: "https://new-api.com/v1",
              models: {
                "new-model": {
                  name: "New Model",
                  tool_call: true,
                  reasoning: true,
                  attachment: true,
                  temperature: true,
                  limit: { context: 32000, output: 8000 },
                  modalities: {
                    input: ["text", "image"],
                    output: ["text"],
                  },
                },
              },
              options: {
                apiKey: "new-key",
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["brand-new-provider"]).toBeDefined()
      expect(providers["brand-new-provider"].name).toBe("Brand New")
      const model = providers["brand-new-provider"].models["new-model"]
      expect(model.capabilities.reasoning).toBe(true)
      expect(model.capabilities.attachment).toBe(true)
      expect(model.capabilities.input.image).toBe(true)
    },
  })
})

test("disabled_providers and enabled_providers interaction", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          // enabled_providers takes precedence - only these are considered
          enabled_providers: ["anthropic", "openai"],
          // Then disabled_providers filters from the enabled set
          disabled_providers: ["openai"],
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-anthropic")
      Env.set("OPENAI_API_KEY", "test-openai")
      Env.set("GOOGLE_GENERATIVE_AI_API_KEY", "test-google")
    },
    fn: async () => {
      const providers = await Provider.list()
      // anthropic: in enabled, not in disabled = allowed
      expect(providers["anthropic"]).toBeDefined()
      // openai: in enabled, but also in disabled = NOT allowed
      expect(providers["openai"]).toBeUndefined()
      // google: not in enabled = NOT allowed (even though not disabled)
      expect(providers["google"]).toBeUndefined()
    },
  })
})

test("model with tool_call false", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "no-tools": {
              name: "No Tools Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "basic-model": {
                  name: "Basic Model",
                  tool_call: false,
                  limit: { context: 4000, output: 1000 },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["no-tools"].models["basic-model"].capabilities.toolcall).toBe(false)
    },
  })
})

test("model defaults tool_call to true when not specified", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "default-tools": {
              name: "Default Tools Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                model: {
                  name: "Model",
                  // tool_call not specified
                  limit: { context: 4000, output: 1000 },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["default-tools"].models["model"].capabilities.toolcall).toBe(true)
    },
  })
})

test("model headers are preserved", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "headers-provider": {
              name: "Headers Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                model: {
                  name: "Model",
                  tool_call: true,
                  limit: { context: 4000, output: 1000 },
                  headers: {
                    "X-Custom-Header": "custom-value",
                    Authorization: "Bearer special-token",
                  },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["headers-provider"].models["model"]
      expect(model.headers).toEqual({
        "X-Custom-Header": "custom-value",
        Authorization: "Bearer special-token",
      })
    },
  })
})

test("provider env fallback - second env var used if first missing", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "fallback-env": {
              name: "Fallback Env Provider",
              npm: "@ai-sdk/openai-compatible",
              env: ["PRIMARY_KEY", "FALLBACK_KEY"],
              models: {
                model: {
                  name: "Model",
                  tool_call: true,
                  limit: { context: 4000, output: 1000 },
                },
              },
              options: { baseURL: "https://api.example.com" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      // Only set fallback, not primary
      Env.set("FALLBACK_KEY", "fallback-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      // Provider should load because fallback env var is set
      expect(providers["fallback-env"]).toBeDefined()
    },
  })
})

test("getModel returns consistent results", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const model1 = await Provider.getModel("anthropic", SONNET)
      const model2 = await Provider.getModel("anthropic", SONNET)
      expect(model1.providerID).toEqual(model2.providerID)
      expect(model1.id).toEqual(model2.id)
      expect(model1).toEqual(model2)
    },
  })
})

test("provider name defaults to id when not in database", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "my-custom-id": {
              // no name specified
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                model: {
                  name: "Model",
                  tool_call: true,
                  limit: { context: 4000, output: 1000 },
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["my-custom-id"].name).toBe("my-custom-id")
    },
  })
})

test("ModelNotFoundError includes suggestions for typos", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      try {
        await Provider.getModel("anthropic", "claude-sonet-4") // typo: sonet instead of sonnet
        expect(true).toBe(false) // Should not reach here
      } catch (e: any) {
        expect(e.data.suggestions).toBeDefined()
        expect(e.data.suggestions.length).toBeGreaterThan(0)
      }
    },
  })
})

test("ModelNotFoundError for provider includes suggestions", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      try {
        await Provider.getModel("antropic", "claude-sonnet-4") // typo: antropic
        expect(true).toBe(false) // Should not reach here
      } catch (e: any) {
        expect(e.data.suggestions).toBeDefined()
        expect(e.data.suggestions).toContain("anthropic")
      }
    },
  })
})

test("getProvider returns undefined for nonexistent provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const provider = await Provider.getProvider("nonexistent")
      expect(provider).toBeUndefined()
    },
  })
})

test("getProvider returns provider info", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const provider = await Provider.getProvider("anthropic")
      expect(provider).toBeDefined()
      expect(provider?.id).toBe("anthropic")
    },
  })
})

test("closest returns undefined when no partial match found", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const result = await Provider.closest("anthropic", ["nonexistent-xyz-model"])
      expect(result).toBeUndefined()
    },
  })
})

test("closest checks multiple query terms in order", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const result = await Provider.closest("anthropic", ["claude-haiku-4-5", "claude-haiku-5-5", "opus"])
      expect(result).toEqual({ providerID: "anthropic", modelID: "claude-haiku-5-5" })
    },
  })
})

test("model limit defaults to zero when not specified", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "no-limit": {
              name: "No Limit Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                model: {
                  name: "Model",
                  tool_call: true,
                  // no limit specified
                },
              },
              options: { apiKey: "test" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["no-limit"].models["model"]
      expect(model.limit.context).toBe(0)
      expect(model.limit.output).toBe(0)
    },
  })
})

test("provider options are deeply merged", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              options: {
                headers: {
                  "X-Custom": "custom-value",
                },
                timeout: 30000,
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      // Custom options should be merged
      expect(providers["anthropic"].options.timeout).toBe(30000)
      expect(providers["anthropic"].options.headers["X-Custom"]).toBe("custom-value")
      // anthropic custom loader adds its own headers, they should coexist
      expect(providers["anthropic"].options.headers["anthropic-beta"]).toBeDefined()
    },
  })
})

test("custom model inherits npm package from models.dev provider config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            openai: {
              models: {
                "my-custom-model": {
                  name: "My Custom Model",
                  tool_call: true,
                  limit: { context: 8000, output: 2000 },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENAI_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["openai"].models["my-custom-model"]
      expect(model).toBeDefined()
      expect(model.api.npm).toBe("@ai-sdk/openai")
    },
  })
})

test("custom model inherits api.url from models.dev provider", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            openrouter: {
              models: {
                "prime-intellect/intellect-3": {},
                "deepseek/deepseek-r1-0528": {
                  name: "DeepSeek R1",
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENROUTER_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      expect(providers["openrouter"]).toBeDefined()

      // New model not in database should inherit api.url from provider
      const intellect = providers["openrouter"].models["prime-intellect/intellect-3"]
      expect(intellect).toBeDefined()
      expect(intellect.api.url).toBe("https://openrouter.ai/api/v1")

      // Another new model should also inherit api.url
      const deepseek = providers["openrouter"].models["deepseek/deepseek-r1-0528"]
      expect(deepseek).toBeDefined()
      expect(deepseek.api.url).toBe("https://openrouter.ai/api/v1")
      expect(deepseek.name).toBe("DeepSeek R1")
    },
  })
})

test("model variants are generated for reasoning models", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      // Claude sonnet 4 has reasoning capability
      const model = providers["anthropic"].models[SONNET]
      expect(model.capabilities.reasoning).toBe(true)
      expect(model.variants).toBeDefined()
      expect(Object.keys(model.variants!).length).toBeGreaterThan(0)
    },
  })
})

test("model variants can be disabled via config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  variants: {
                    high: { disabled: true },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.variants).toBeDefined()
      expect(model.variants!["high"]).toBeUndefined()
      // max variant should still exist
      expect(model.variants!["max"]).toBeDefined()
    },
  })
})

test("model variants can be customized via config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  variants: {
                    high: {
                      thinking: {
                        type: "enabled",
                        budgetTokens: 20000,
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.variants!["high"]).toBeDefined()
      expect(model.variants!["high"].thinking.budgetTokens).toBe(20000)
    },
  })
})

test("disabled key is stripped from variant config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  variants: {
                    max: {
                      disabled: false,
                      customField: "test",
                    },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.variants!["max"]).toBeDefined()
      expect(model.variants!["max"].disabled).toBeUndefined()
      expect(model.variants!["max"].customField).toBe("test")
    },
  })
})

test("all variants can be disabled via config", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  variants: {
                    low: { disabled: true },
                    medium: { disabled: true },
                    high: { disabled: true },
                    max: { disabled: true },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.variants).toBeDefined()
      expect(Object.keys(model.variants!).length).toBe(0)
    },
  })
})

test("variant config merges with generated variants", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            anthropic: {
              models: {
                [SONNET]: {
                  variants: {
                    high: {
                      extraOption: "custom-value",
                    },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("ANTHROPIC_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["anthropic"].models[SONNET]
      expect(model.variants!["high"]).toBeDefined()
      // Should have both the generated native effort and the custom option.
      expect(model.variants!["high"].effort).toBe("high")
      expect(model.variants!["high"].extraOption).toBe("custom-value")
    },
  })
})

test("variants filtered in second pass for database models", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            openai: {
              models: {
                "gpt-5": {
                  variants: {
                    high: { disabled: true },
                  },
                },
              },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      Env.set("OPENAI_API_KEY", "test-api-key")
    },
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["openai"].models["gpt-5"]
      expect(model.variants).toBeDefined()
      expect(model.variants!["high"]).toBeUndefined()
      // Other variants should still exist
      expect(model.variants!["medium"]).toBeDefined()
    },
  })
})

test("custom model with variants enabled and disabled", async () => {
  await using tmp = await tmpdir({
    init: async (dir) => {
      await Bun.write(
        path.join(dir, "openscience.json"),
        JSON.stringify({
          $schema: "https://syntheticsciences.ai/config.json",
          provider: {
            "custom-reasoning": {
              name: "Custom Reasoning Provider",
              npm: "@ai-sdk/openai-compatible",
              env: [],
              models: {
                "reasoning-model": {
                  name: "Reasoning Model",
                  tool_call: true,
                  reasoning: true,
                  limit: { context: 128000, output: 16000 },
                  variants: {
                    low: { reasoningEffort: "low" },
                    medium: { reasoningEffort: "medium" },
                    high: { reasoningEffort: "high", disabled: true },
                    custom: { reasoningEffort: "custom", budgetTokens: 5000 },
                  },
                },
              },
              options: { apiKey: "test-key" },
            },
          },
        }),
      )
    },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const providers = await Provider.list()
      const model = providers["custom-reasoning"].models["reasoning-model"]
      expect(model.variants).toBeDefined()
      // Enabled variants should exist
      expect(model.variants!["low"]).toBeDefined()
      expect(model.variants!["low"].reasoningEffort).toBe("low")
      expect(model.variants!["medium"]).toBeDefined()
      expect(model.variants!["medium"].reasoningEffort).toBe("medium")
      expect(model.variants!["custom"]).toBeDefined()
      expect(model.variants!["custom"].reasoningEffort).toBe("custom")
      expect(model.variants!["custom"].budgetTokens).toBe(5000)
      // Disabled variant should not exist
      expect(model.variants!["high"]).toBeUndefined()
      // disabled key should be stripped from all variants
      expect(model.variants!["low"].disabled).toBeUndefined()
      expect(model.variants!["medium"].disabled).toBeUndefined()
      expect(model.variants!["custom"].disabled).toBeUndefined()
    },
  })
})
