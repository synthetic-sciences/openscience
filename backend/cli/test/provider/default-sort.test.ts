import { expect, test } from "bun:test"
import { sortBy } from "remeda"
import { ModelsDev } from "../../src/provider/models"
import { Provider } from "../../src/provider/provider"
import { loopModels, preferredModels, variantModels } from "../fixture/default-sort-models"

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

/** The catalog the test preload seeds from its fixture, as ModelsDev.get() hands it over. */
async function catalog() {
  const data = await ModelsDev.get()
  return Object.values(data).map((raw) => Provider.fromModelsDevProvider(raw))
}

const isVariantPair = (models: Model[]) => models.some((a) => models.some((b) => a.id.startsWith(`${b.id}-`)))

test("the seeded catalog is large enough to exercise the variant rule", async () => {
  const providers = await catalog()
  expect(providers.length).toBeGreaterThan(50)
  expect(providers.some((provider) => isVariantPair(Object.values(provider.models)))).toBe(true)
})

test("sort keeps the reference order for every provider in the seeded catalog", async () => {
  for (const provider of await catalog()) {
    const models = Object.values(provider.models)
    expect(ids(Provider.sort(models))).toEqual(ids(reference(models)))
  }
})

test("defaults picks the reference's first model for every provider in the seeded catalog", async () => {
  const providers = Object.fromEntries((await catalog()).map((provider) => [provider.id, provider]))
  const expected = Object.fromEntries(
    Object.entries(providers).flatMap(([id, provider]) => {
      const first = reference(Object.values(provider.models))[0]
      return first ? [[id, first.id]] : []
    }),
  )
  expect(Provider.defaults(providers)).toEqual(expected)
})

test("sort keeps the reference order on the hand-built model lists", () => {
  for (const models of [
    preferredModels,
    loopModels,
    variantModels,
    variantModels.slice(0, 2),
    variantModels.slice(2),
  ]) {
    expect(ids(Provider.sort(models))).toEqual(ids(reference(models)))
  }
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
  for (let seed = 1; seed <= 300; seed++) {
    const next = random(seed)
    const caps = (agentic: boolean) => ({
      toolcall: agentic,
      output: { text: true, image: !agentic && next() < 0.5, audio: false, video: false, pdf: false },
    })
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

/** Models whose `id` reads are counted: every comparison and every variant check reads ids. */
function counted(size: number) {
  const reads = { count: 0 }
  const models = Array.from({ length: size }, (_, index) => {
    // Every third model is a variant of the one before it.
    const base = `m${Math.floor(index / 3)}`
    const id = index % 3 === 0 ? base : `${base}-v${index % 3}`
    return Object.defineProperty({ name: id }, "id", {
      enumerable: true,
      get() {
        reads.count++
        return id
      },
    }) as unknown as Model
  })
  return { models, reads }
}

test("sort does no more work than n log n, with no scan of the list per comparison", () => {
  const work = (size: number) => {
    const { models, reads } = counted(size)
    Provider.sort(models)
    return reads.count
  }
  const n = 1500
  const growth = work(4 * n) / work(n)
  // 4x the models costs 4x * log(4n)/log(n) for n log n work; a scan inside
  // each comparison would cost 16x or more.
  const bound = 4 * (Math.log(4 * n) / Math.log(n)) * 1.5
  expect(growth).toBeLessThan(bound)
})
