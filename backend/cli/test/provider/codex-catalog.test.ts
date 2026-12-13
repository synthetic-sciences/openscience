import { afterEach, expect, mock, test } from "bun:test"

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
import { CodexModels } from "../../src/provider/codex-models"
import { Auth } from "../../src/auth"

const original = CodexModels.current
afterEach(() => {
  CodexModels.current = original
  Provider.invalidate()
})

/** The providers as built when Codex lists `entries` (or has no list). */
async function withList(
  list: CodexModels.List,
  fn: (providers: Awaited<ReturnType<typeof Provider.list>>) => void | Promise<void>,
) {
  CodexModels.current = async () => list
  const previous = await Auth.get("openai-codex")
  await using tmp = await tmpdir({
    config: {
      provider: {
        openai: { options: { apiKey: "openai-test" } },
        "openai-codex": { options: { apiKey: "codex-test" } },
      },
    },
  })
  try {
    await Auth.set("openai-codex", { type: "oauth", refresh: "r", access: "a", expires: Date.now() + 60_000 })
    Provider.invalidate()
    await Instance.provide({ directory: tmp.path, fn: async () => await fn(await Provider.list()) })
  } finally {
    if (previous) await Auth.set("openai-codex", previous)
    else await Auth.remove("openai-codex")
  }
}

test("a model Codex lists but the catalog doesn't know is offered, with Codex's context and the family's efforts", async () => {
  await withList(
    {
      source: "live",
      entries: [
        { id: "gpt-6.2-sol", context: 500_000, maxContext: 872_000, fast: true, efforts: ["low", "medium", "high"] },
        { id: "gpt-6.9-astra", name: "GPT-6.9-Astra", context: 300_000, maxContext: 900_000, images: true },
      ],
    },
    (providers) => {
      const codex = providers["openai-codex"].models
      expect(Object.keys(codex).sort()).toEqual(["gpt-6.2-sol", "gpt-6.9-astra"])
      const next = codex["gpt-6.9-astra"]
      expect(next.api.id).toBe("gpt-6.9-astra")
      expect(next.name).toBe("GPT-6.9-Astra")
      expect(next.cost).toEqual({ input: 0, output: 0, cache: { read: 0, write: 0 } })
      expect(next.contextDefault).toBe(300_000)
      expect(next.limit.context).toBe(900_000)
      expect(Object.keys(next.variants ?? {})).toEqual(["low", "medium", "high", "xhigh", "max"])
      // Codex's own effort list wins over the family's when it gives one.
      expect(Object.keys(codex["gpt-6.2-sol"].variants ?? {})).toEqual(["low", "medium", "high"])
      expect(Object.keys(codex["gpt-6.2-sol"].modes ?? {})).toEqual(["fast"])
    },
  )
})

test("a model Codex no longer lists is not offered on ChatGPT sign-in, and stays on the API route", async () => {
  await withList({ source: "live", entries: [{ id: "gpt-6.2-sol" }] }, (providers) => {
    expect(providers["openai-codex"].models["gpt-5.6-sol"]).toBeUndefined()
    expect(providers["openai"].models["gpt-6.2-sol"]).toBeDefined()
    expect(Object.keys(providers["openai-codex"].models)).toEqual(["gpt-6.2-sol"])
  })
})

test("Codex's dotted id and the catalog's dashed spelling are one model", async () => {
  // The catalog lists gpt-5.6-luna; Codex (in an older client) could send gpt-5-6-luna.
  await withList({ source: "live", entries: [{ id: "gpt-5-6-luna" }, { id: "gpt-6.2-sol" }] }, async () => {
    const luna = await Provider.getModel("openai-codex", "gpt-5-6-luna")
    expect(luna.api.id).toBe("gpt-5-6-luna")
    // Built from the catalog's gpt-5.6-luna, not from a family template.
    expect(luna.name).toBe((await Provider.getModel("openai", "gpt-5.6-luna")).name)
  })
})

test("a saved id in the other spelling still resolves to the model Codex lists", async () => {
  await withList({ source: "live", entries: [{ id: "gpt-5.6-sol" }, { id: "gpt-6.2-sol" }] }, async () => {
    const model = await Provider.getModel("openai-codex", "gpt-5-6-sol")
    expect(model.id).toBe("gpt-5.6-sol")
    expect(model.api.id).toBe("gpt-5.6-sol")
  })
})

test("a subscription keeps the latest Astra it can actually use during rollout", async () => {
  const old = { id: "gpt-6.2-astra" }
  const current = { id: "gpt-6.3-astra", images: false, efforts: ["low", "high"], defaultEffort: "high" }
  await withList({ source: "cache", entries: [old] }, (providers) => {
    expect(Object.keys(providers["openai-codex"].models)).toEqual([old.id])
    expect(providers.openai.models[current.id]).toBeDefined()
  })
  await withList({ source: "live", entries: [old, current] }, async (providers) => {
    const models = providers["openai-codex"].models
    expect(Object.keys(models)).toEqual([current.id])
    expect(models[current.id].capabilities.input).toMatchObject({ image: false, pdf: false })
    expect(Object.keys(models[current.id].variants ?? {})).toEqual(["low", "high"])
    expect((await Provider.getModel("openai-codex", old.id)).api.id).toBe(old.id)
  })
})
