import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Global } from "../../src/global"
import { WorkerSettings } from "../../src/config/worker-settings"

const legacy = () => path.join(Global.Path.config, "subagents.json")
const clean = async () => {
  await fs.mkdir(Global.Path.config, { recursive: true })
  await fs.rm(legacy(), { force: true })
  await fs.rm(WorkerSettings.file(), { force: true })
}
beforeEach(clean)
afterEach(clean)

test("first start migrates subagents.json into worker.json and deletes it", async () => {
  await Bun.write(legacy(), JSON.stringify({ enabled: true, usd: 2, deadlineMs: 600000, model: "zai/glm-5-3" }))
  await WorkerSettings.migrate()
  expect(existsSync(legacy())).toBe(false)
  const read = await WorkerSettings.read()
  expect(read.settings).toMatchObject({
    version: 1,
    enabled: true,
    usd: 2,
    deadlineMs: 600000,
    deep: [{ providerID: "zai", modelID: "glm-5-3", route: null }],
    fast: [],
  })
})

test("a fast-sounding legacy model migrates into the Fast list", async () => {
  for (const [model, role] of [
    ["openrouter/z-ai/glm-5.3-flash", "fast"],
    ["anthropic/claude-haiku-5", "fast"],
    ["openai/gpt-6-mini", "fast"],
    ["openrouter/z-ai/glm-4.5-air", "fast"],
    ["anthropic/claude-opus-5.5", "deep"],
    ["openai-codex/gpt-6.2-sol", "deep"],
    ["openai/gpt-4-turbo", "deep"],
    ["google/gemini-2.5-pro", "deep"],
    ["openai/o4-mini", "fast"],
  ] as const) {
    const next = WorkerSettings.fromLegacy({ model })
    const index = model.indexOf("/")
    const entry = { providerID: model.slice(0, index), modelID: model.slice(index + 1), route: null }
    expect(next[role]).toEqual([entry])
    expect(next[role === "deep" ? "fast" : "deep"]).toBeUndefined()
  }
})

test("migration never runs again once worker.json exists", async () => {
  await Bun.write(WorkerSettings.file(), JSON.stringify({ version: 1, usd: 3 }))
  await Bun.write(legacy(), JSON.stringify({ usd: 9 }))
  await WorkerSettings.migrate()
  expect((await WorkerSettings.read()).settings?.usd).toBe(3)
  expect(existsSync(legacy())).toBe(true)
})

test("a save keeps unknown keys and unknown entry fields", async () => {
  await Bun.write(
    WorkerSettings.file(),
    JSON.stringify({
      version: 1,
      future: { a: 1 },
      deep: [{ providerID: "x", modelID: "y", route: "byok", pin: true }],
    }),
  )
  await WorkerSettings.write({ ...(await WorkerSettings.read()).settings!, usd: 4 })
  const raw = JSON.parse(await Bun.file(WorkerSettings.file()).text())
  expect(raw.future).toEqual({ a: 1 })
  expect(raw.deep[0].pin).toBe(true)
  expect(raw.usd).toBe(4)
})

test("a file saved by a newer version is read but not overwritten", async () => {
  await Bun.write(WorkerSettings.file(), JSON.stringify({ version: 2, usd: 7 }))
  const read = await WorkerSettings.read()
  expect(read.newer).toBe(true)
  expect(read.settings?.usd).toBe(7)
  await expect(WorkerSettings.write({ usd: 1 })).rejects.toBeInstanceOf(WorkerSettings.NewerError)
  expect(JSON.parse(await Bun.file(WorkerSettings.file()).text())).toEqual({ version: 2, usd: 7 })
})

test("invalid worker.json is not overwritten", async () => {
  await Bun.write(WorkerSettings.file(), "{ not json")
  const read = await WorkerSettings.read()
  expect(read.settings).toBeUndefined()
  expect(read.error).toBeDefined()
  await expect(WorkerSettings.write({ usd: 1 })).rejects.toThrow()
  expect(await Bun.file(WorkerSettings.file()).text()).toBe("{ not json")
})

test("a legacy openscience.json subagents block converts its model into deep", async () => {
  const { Config } = await import("../../src/config/config")
  const previous = await Config.getGlobalRaw()
  try {
    await Config.replaceGlobal(
      JSON.stringify({ subagents: { enabled: true, deadlineMs: 600000, model: "zai/glm-5-3" } }, null, 2),
    )
    await Config.updateGlobal({ theme: "system" })
    const raw = JSON.parse(await Bun.file(WorkerSettings.file()).text())
    expect(raw).toMatchObject({
      version: 1,
      enabled: true,
      deep: [{ providerID: "zai", modelID: "glm-5-3", route: null }],
    })
    expect(raw.model).toBeUndefined()
  } finally {
    await Config.replaceGlobal(previous.content)
    await clean()
  }
})

test("concurrent saves in one process never share a temp file", async () => {
  const saves = Array.from({ length: 20 }, (_, index) =>
    WorkerSettings.write({
      version: 1,
      deep: [{ providerID: "p", modelID: `m${index}`, route: "byok" }],
      fast: [],
    } as never),
  )
  expect(await Promise.allSettled(saves)).toSatisfy((results) => results.every((item) => item.status === "fulfilled"))
  expect((await WorkerSettings.read()).settings?.deep).toHaveLength(1)
  const left = (await fs.readdir(path.dirname(WorkerSettings.file()))).filter((name) => name.endsWith(".tmp"))
  expect(left).toEqual([])
})
