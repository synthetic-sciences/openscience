import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Global } from "../../src/global"
import { SettingsFile } from "../../src/settings/file"

const created: string[] = []

function spec() {
  const id = randomUUID()
  const file = path.join(Global.Path.data, "settings", `file-test-${id}.json`)
  const lease = path.join(Global.Path.config, `file-test-${id}.lock`)
  created.push(file, lease)
  return { file, lock: `settings:file-test-${id}`, lease, version: 7 }
}

afterEach(async () => {
  for (const entry of created.splice(0)) await fs.rm(entry, { force: true })
})

test("persist publishes the versioned state readable only by the owner and leaves no temporary", async () => {
  const options = spec()
  const store = SettingsFile.define(options)
  const state = { on: true, items: ["a"] }

  expect(await store.persist(state)).toBe(state)
  expect(await Bun.file(options.file).json()).toEqual({ version: 7, on: true, items: ["a"] })
  if (process.platform !== "win32") expect((await fs.stat(options.file)).mode & 0o777).toBe(0o600)
  const name = path.basename(options.file)
  expect((await fs.readdir(path.dirname(options.file))).filter((entry) => entry.startsWith(`${name}.`))).toEqual([])
})

test("a failed publication keeps the old file and removes its temporary", async () => {
  const options = spec()
  const store = SettingsFile.define(options)
  await store.persist({ value: "old" })

  const rename = spyOn(fs, "rename").mockImplementation(async () => {
    throw Object.assign(new Error("mock rename failure"), { code: "EIO" })
  })
  try {
    await expect(store.persist({ value: "new" })).rejects.toThrow("mock rename failure")
  } finally {
    rename.mockRestore()
  }
  expect(await Bun.file(options.file).json()).toEqual({ version: 7, value: "old" })
  const name = path.basename(options.file)
  expect((await fs.readdir(path.dirname(options.file))).filter((entry) => entry.startsWith(`${name}.`))).toEqual([])
})

test("mutations are serialized so concurrent read-modify-writes lose nothing", async () => {
  const options = spec()
  const store = SettingsFile.define(options)
  await store.persist({ items: [] as number[] })

  await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      store.mutation(async () => {
        const current = (await Bun.file(options.file).json()) as { items: number[] }
        await Bun.sleep(1)
        return store.persist({ items: [...current.items, index] })
      }),
    ),
  )
  expect(((await Bun.file(options.file).json()) as { items: number[] }).items.sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
})
