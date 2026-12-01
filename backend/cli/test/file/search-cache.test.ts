import { describe, expect, test } from "bun:test"
import { createSearchCache } from "../../src/file/search-cache"

describe("createSearchCache", () => {
  test("shares the initial scan across concurrent reads", async () => {
    let scans = 0
    let finish!: (value: string[]) => void
    const cache = createSearchCache({
      scan: () => {
        scans++
        return new Promise<string[]>((resolve) => {
          finish = resolve
        })
      },
      maxAgeMs: 5_000,
    })

    cache.prime()
    const first = cache.read()
    const second = cache.read()
    expect(scans).toBe(1)

    finish(["atlas.ts"])
    expect(await first).toEqual(["atlas.ts"])
    expect(await second).toEqual(["atlas.ts"])
  })

  test("does not rescan for every search inside the freshness window", async () => {
    let scans = 0
    let now = 1
    const cache = createSearchCache({
      scan: async () => [`scan-${++scans}`],
      maxAgeMs: 5_000,
      now: () => now,
    })

    expect(await cache.read()).toEqual(["scan-1"])
    for (let i = 0; i < 100; i++) {
      expect(await cache.read()).toEqual(["scan-1"])
    }
    expect(scans).toBe(1)

    now += 5_000
    expect(await cache.read()).toEqual(["scan-1"])
    expect(scans).toBe(2)
  })

  test("invalidations trigger one background refresh and keep cached reads responsive", async () => {
    let scans = 0
    const cache = createSearchCache({
      scan: async () => [`scan-${++scans}`],
      maxAgeMs: 5_000,
    })

    expect(await cache.read()).toEqual(["scan-1"])

    cache.invalidate()
    const next = cache.read()
    const concurrent = cache.read()
    expect(await next).toEqual(["scan-1"])
    expect(await concurrent).toEqual(["scan-1"])
    expect(scans).toBe(2)
  })
})

test("an abandoned initial scan stops only after its last reader leaves", async () => {
  const started: AbortSignal[] = []
  const result = Promise.withResolvers<string[]>()
  const cache = createSearchCache({
    scan: (signal) => {
      started.push(signal)
      return result.promise
    },
    maxAgeMs: 5000,
  })
  const a = new AbortController()
  const b = new AbortController()
  const first = cache.read(a.signal)
  const second = cache.read(b.signal)
  a.abort()
  await expect(first).rejects.toThrow()
  expect(started[0]!.aborted).toBe(false)
  b.abort()
  await expect(second).rejects.toThrow()
  expect(started[0]!.aborted).toBe(true)
  const third = cache.read()
  expect(started).toHaveLength(2)
  result.resolve(["paper.md"])
  expect(await third).toEqual(["paper.md"])
})

test("a failed first listing propagates instead of advertising an empty index", async () => {
  const cache = createSearchCache({
    scan: async () => {
      throw Error("listing incomplete")
    },
    maxAgeMs: 5000,
  })
  await expect(cache.read()).rejects.toThrow("listing incomplete")
})
