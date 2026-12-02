import { afterEach, expect, test } from "bun:test"
import fs from "fs/promises"
import { WorkerSettings } from "../../src/config/worker-settings"
import { Instance } from "../../src/project/instance"
import { Server } from "../../src/server/server"
import { tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await fs.rm(WorkerSettings.file(), { force: true })
})

test("GET /global/worker/status returns the roles", async () => {
  await using tmp = await tmpdir()
  await WorkerSettings.write({
    version: 1,
    deep: [{ providerID: "ghost", modelID: "m", route: "byok" }],
    fast: [],
  } as never)
  // No surrounding Instance: /global routes are mounted outside the project wrapper.
  const url = `http://openscience.internal/global/worker/status?directory=${encodeURIComponent(tmp.path)}`
  await (async () => {
    {
      const response = await Server.internalFetch()(url)
      expect(response.status).toBe(200)
      const body = (await response.json()) as { roles: { role: string; entries: unknown[] }[] }
      expect(body.roles.map((role) => role.role)).toEqual(["deep", "fast"])
      expect(body.roles[0].entries).toHaveLength(1)
    }
  })()
})

test("GET /global/worker/status has empty roles with no lists", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const response = await Server.internalFetch()("http://openscience.internal/global/worker/status")
      expect(response.status).toBe(200)
      expect(((await response.json()) as { roles: unknown[] }).roles).toEqual([])
    },
  })
})
