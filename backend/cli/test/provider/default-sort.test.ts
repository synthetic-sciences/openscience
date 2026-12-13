import { expect, test } from "bun:test"
import { sortBy } from "remeda"
import { ModelsDev } from "../../src/provider/models"
import { Provider } from "../../src/provider/provider"
import { snapshot } from "../../src/provider/models-snapshot"

type Model = Provider.Model

/**
 * The model order as first written: every key recomputed on every comparison,
 * and the variant key scanning the whole list each time. It is the definition
 * the fast `Provider.sort` and `Provider.defaults` must keep to exactly.
 */
function reference(models: Model[]) {
  return sortBy(
    models,
    [(model) => (Provider.agentic(model) ? 0 : 1), "asc"],
    [
      (model) => {
        const idx = Provider.defaultPriority.findIndex((filter) => model.id.includes(filter))
        return idx >= 0 ? Provider.defaultPriority.length - idx : -1
      },
      "desc",
    ],
    [(model) => (model.id.includes("latest") ? 0 : 1), "asc"],
    [(model) => (models.some((other) => model.id.startsWith(`${other.id}-`)) ? 1 : 0), "asc"],
    [(model) => model.id, "desc"],
  )
}

const ids = (models: Model[]) => models.map((model) => model.id)

/** The bundled catalog as GET /provider builds it: raw entries, as ModelsDev.get() hands them over. */
function catalog() {
  return Object.values(snapshot).map((raw) => Provider.fromModelsDevProvider(raw as unknown as ModelsDev.Provider))
}

test("sort keeps the reference order for every provider in the bundled catalog", () => {
  const providers = catalog()
  expect(providers.length).toBeGreaterThan(100)
  for (const provider of providers) {
    const models = Object.values(provider.models)
    expect(ids(Provider.sort(models))).toEqual(ids(reference(models)))
  }
})

test("defaults picks the reference's first model for every provider in the bundled catalog", () => {
  const providers = Object.fromEntries(catalog().map((provider) => [provider.id, provider]))
  const expected = Object.fromEntries(
    Object.entries(providers).flatMap(([id, provider]) => {
      const first = reference(Object.values(provider.models))[0]
      return first ? [[id, first.id]] : []
    }),
  )
  expect(Provider.defaults(providers)).toEqual(expected)
})

/** Small seeded generator so a failure reproduces. */
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

test("sort keeps the reference order on generated ids full of variant and priority overlaps", () => {
  // Short dash-separated ids from a tiny alphabet make most ids prefixes of
  // others; priority fragments, "latest", empty segments and a leading dash
  // cover the edges of the variant rule (`other.id + "-"` must prefix the id).
  const words = ["a", "b", "gpt-5", "claude-sonnet-4", "latest", "", "x1", "gemini-3-pro"]
  const caps = (agentic: boolean) => ({
    toolcall: agentic,
    output: { text: true, image: !agentic && Math.random() < 0.5, audio: false, video: false, pdf: false },
  })
  for (let seed = 1; seed <= 300; seed++) {
    const next = random(seed)
    const count = 1 + Math.floor(next() * 30)
    const seen = new Set<string>()
    const models: Model[] = []
    for (let index = 0; index < count; index++) {
      const parts = Array.from({ length: 1 + Math.floor(next() * 4) }, () => words[Math.floor(next() * words.length)])
      const id = (next() < 0.05 ? "-" : "") + parts.join("-")
      if (seen.has(id)) continue
      seen.add(id)
      const described = next() < 0.8
      models.push({ id, name: id, ...(described ? { capabilities: caps(next() < 0.7) } : {}) } as unknown as Model)
    }
    expect({ seed, order: ids(Provider.sort(models)) }).toEqual({ seed, order: ids(reference(models)) })
  }
})

test("defaults for the whole bundled catalog stays well under the time that made /provider slow", () => {
  const providers = Object.fromEntries(catalog().map((provider) => [provider.id, provider]))
  Provider.defaults(providers)
  const started = performance.now()
  Provider.defaults(providers)
  // It took about 780 ms before; the fast path takes a few milliseconds. The
  // budget leaves room for slow CI machines while still catching a return to
  // a quadratic sort.
  expect(performance.now() - started).toBeLessThan(150)
})
