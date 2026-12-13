import { expect, mock, test } from "bun:test"

// Same hermetic setup as provider.test.ts: no installs, no auth plugins.
mock.module("../../src/bun/index", () => ({
  BunProc: {
    install: async (pkg: string) => {
      const at = pkg.lastIndexOf("@")
      return at > 0 ? pkg.substring(0, at) : pkg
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
import { SystemPrompt } from "../../src/session/system"
import { Auth } from "../../src/auth"

// The settings each model sends today, recorded before the family table moves
// the name rules (model-freshness plan, Task 1). A change here is a behaviour
// change for a model people already use: it must be deliberate.
const PROVIDERS = ["openai", "openai-codex", "anthropic", "openrouter", "google"]

// Ids the catalog may not carry, checked for the header family only.
const IDS = [
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-6.2-sol",
  "gpt-5.6-sol",
  "gpt-5-6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5",
  "gpt-5-pro",
  "gpt-5.1-codex-max",
  "gpt-4o",
  "o3",
  "claude-fable-5.2",
  "claude-sonnet-4.6",
  "claude-haiku-4.5",
  "gemini-3-pro",
  "gemini-3.7-flash",
  "gemini-2.5-pro",
  "kimi-k2-thinking",
  "kimi-k2.5",
  "kimi-k3.1-pro",
  "glm-4.6",
  "glm-5.4",
  "minimax-m2.1",
  "qwen4-max",
  "deepseek-v4.1-flash",
  "grok-4.7",
  "grok-3-mini",
  "mistral-large",
]

test("golden: today's per-model settings are unchanged", async () => {
  const previous = await Auth.get("openai-codex")
  await using tmp = await tmpdir({
    config: {
      provider: Object.fromEntries(PROVIDERS.map((id) => [id, { options: { apiKey: `${id}-test` } }])),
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
        const record: Record<string, unknown> = {
          headers: Object.fromEntries(IDS.map((id) => [id, SystemPrompt.family(id)])),
        }
        for (const providerID of PROVIDERS) {
          const provider = providers[providerID]
          expect(provider).toBeDefined()
          record[providerID] = Object.fromEntries(
            Object.keys(provider.models)
              .sort()
              .map((id) => {
                const model = provider.models[id]
                return [
                  id,
                  {
                    header: SystemPrompt.family(model.api.id),
                    temperature: ProviderTransform.temperature(model) ?? null,
                    topP: ProviderTransform.topP(model) ?? null,
                    topK: ProviderTransform.topK(model) ?? null,
                    variants: Object.keys(model.variants ?? {}),
                    ...(providerID === "openai-codex"
                      ? {
                          limit: model.limit,
                          contextDefault: model.contextDefault ?? null,
                          contextOptions: model.contextOptions ?? null,
                          reasoningOptions: model.reasoningOptions ?? null,
                          modes: Object.keys(model.modes ?? {}),
                        }
                      : {}),
                  },
                ]
              }),
          )
        }
        expect(record).toMatchSnapshot()
      },
    })
  } finally {
    if (previous) await Auth.set("openai-codex", previous)
    else await Auth.remove("openai-codex")
    Provider.invalidate()
  }
})
