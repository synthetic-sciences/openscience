import { test, expect } from "bun:test"

// Live check that models.dev still lists the models the suite pins. This is the
// ONLY test that talks to real models.dev, so it runs solely in the scheduled
// catalog job (gated on OPENSCIENCE_LIVE_CATALOG). PR CI uses the committed
// fixture (test/preload.ts seeds it) and never hits the network.
// To refresh test/fixture/models-catalog.json.gz, minify and gzip the catalog
// from https://models.dev/api.json after updating the shared model pins.
import { FRONTIER_MODELS, SONNET, OPUS } from "./catalog-pins"

const CATALOG_PINS = {
  ...FRONTIER_MODELS,
  anthropic: [...FRONTIER_MODELS.anthropic, SONNET, OPUS],
  meta: ["muse-spark-1.1"],
}

test.skipIf(!process.env["OPENSCIENCE_LIVE_CATALOG"])("models.dev still lists the pinned catalog models", async () => {
  const res = await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(20_000) })
  expect(res.ok).toBe(true)
  const catalog = (await res.json()) as Record<string, { models?: Record<string, unknown> }>
  for (const [provider, expected] of Object.entries(CATALOG_PINS)) {
    const models = Object.keys(catalog[provider]?.models ?? {})
    expect(models.length).toBeGreaterThan(0)
    for (const id of expected) {
      if (models.includes(id)) continue
      throw new Error(`models.dev no longer lists ${provider}/${id} — update the pins and regenerate the fixture`)
    }
  }
})
