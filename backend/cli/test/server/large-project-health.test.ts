import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { FileWatcher } from "../../src/file/watcher"
import { Server } from "../../src/server/server"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"

// This exercises real disk enumeration, instance bootstrap and the HTTP health
// endpoint together. Outside Linux CI, opt in to creating nearly 150,000 files.
test.skipIf(!(process.platform === "linux" && process.env.CI) && !process.env.OPENSCIENCE_TEST_LARGE_TREE)(
  "three concurrent oversized file searches keep answering health probes",
  async () => {
    await using fixture = await tmpdir({ git: true })
    const roots = ["alpha", "beta", "gamma"].map((name) => path.join(fixture.path, name))
    for (const root of roots) {
      for (let group = 0; group < 198; group++) {
        const folder = path.join(root, "group-" + group)
        await mkdir(folder, { recursive: true })
        await Promise.all(Array.from({ length: 250 }, (_, i) => writeFile(path.join(folder, "sample-" + i), "")))
      }
      await writeFile(path.join(root, "group-197", "unique-observation.csv"), "")
    }
    const app = Server.App()
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch })
    const health = async () => {
      const response = await fetch(new URL("/global/health", server.url))
      expect(response.ok).toBe(true)
      expect(await response.json()).toMatchObject({ healthy: true })
    }
    try {
      await health()
      const before = performance.now()
      const initialRSS = process.memoryUsage.rss()
      let maxRSS = initialRSS
      let last = before
      let worst = 0
      let samples = 0
      let done = false
      const probing = (async () => {
        while (!done) {
          await Bun.sleep(50)
          await health()
          const now = performance.now()
          worst = Math.max(worst, now - last)
          last = now
          maxRSS = Math.max(maxRSS, process.memoryUsage.rss())
          samples++
        }
      })()
      try {
        await Promise.all(
          roots.map(async (directory) => {
            const url = new URL("/find/file", server.url)
            url.search = new URLSearchParams({
              directory,
              query: "unique-observation.csv",
              type: "file",
              limit: "1",
            }).toString()
            const [response] = await Promise.all([
              fetch(url),
              Instance.provide({
                directory,
                init: InstanceBootstrap,
                fn: () => FileWatcher.watchSession("health-probe", [directory]),
              }),
            ])
            expect(response.status).toBe(200)
            expect(await response.json()).toEqual(["group-197/unique-observation.csv"])
          }),
        )
      } finally {
        done = true
        await probing
      }
      console.info({
        files: 148503,
        milliseconds: Math.round(last - before),
        probes: samples,
        longestHealthIntervalMs: Math.round(worst),
        peakSampledRSSGrowthMiB: Math.round((maxRSS - initialRSS) / 2 ** 20),
      })
      expect(samples).toBeGreaterThan(1)
      expect(worst).toBeLessThan(5_000)
    } finally {
      server.stop(true)
      await Instance.disposeAll()
    }
  },
  180_000,
)
