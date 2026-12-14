import { expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { prepareWebProfile, webPartition } from "../../../../frontend/desktop/src/visual/web-policy.mjs"
import { browserProfiles } from "../../../../frontend/desktop/src/visual/web-profiles.mjs"
import { tmpdir } from "../fixture/fixture"

const names = ["default", "personal", "work", "institution"]

test("each identity has a distinct Chromium session with or without cookie persistence", () => {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    const backend = platform === "linux" ? "gnome_libsecret" : "native"
    const stores = names.map((id) => webPartition(backend, platform, id))
    const ephemeral = names.map((id) => webPartition("unknown", platform, id))
    expect(stores.every((s) => s.persistent && s.partition.startsWith("persist:"))).toBe(true)
    expect(ephemeral.every((s) => !s.persistent && !s.partition.startsWith("persist:"))).toBe(true)
    expect(new Set([...stores, ...ephemeral].map((store) => store.partition)).size).toBe(8)
    expect(stores[0]).toEqual(webPartition(backend, platform))
  }
})

test("a change only applies after a new launch, and restoring Default preserves the original data", async () => {
  await using folder = await tmpdir()
  const legacy = prepareWebProfile(folder.path)
  const original = browserProfiles(folder.path)
  expect(original.active).toBe("default")
  expect(original.signIns).toBe(legacy.signIns)
  const dirs = [path.dirname(original.signIns)]
  fs.writeFileSync(original.signIns, "original")
  for (const id of names.slice(1)) {
    original.select(id)
    expect(original.active).toBe("default")
    expect(original.next).toBe(id)
    expect(original.signIns).toBe(legacy.signIns)
    const opened = browserProfiles(folder.path)
    expect(opened.active).toBe(id)
    expect(fs.existsSync(opened.signIns)).toBe(false)
    const dir = path.dirname(opened.signIns)
    expect(dirs).not.toContain(dir)
    expect(new Set(opened.otherDirectories())).toEqual(new Set(dirs))
    dirs.push(dir)
    fs.writeFileSync(opened.signIns, id)
  }
  original.select("default")
  expect(fs.readFileSync(browserProfiles(folder.path).signIns, "utf8")).toBe("original")
  original.select("personal")
  expect(fs.readFileSync(browserProfiles(folder.path).signIns, "utf8")).toBe("personal")
})

test("selection accepts only known IDs and fails closed on damaged preferences", async () => {
  await using folder = await tmpdir()
  prepareWebProfile(folder.path)
  const first = browserProfiles(folder.path)
  first.select("work")
  for (const invalid of ["temporary", "", "WORK", "../personal", "persist:openscience-web", { name: "work" }, null]) {
    expect(() => first.select(invalid)).toThrow("Unknown browser profile")
    if (typeof invalid === "string" && invalid !== "temporary")
      expect(() => webPartition("native", "darwin", invalid)).toThrow("Unknown browser profile")
  }
  expect(browserProfiles(folder.path).active).toBe("work")
  const file = path.join(folder.path, "web-state", "selected-profile")
  fs.writeFileSync(file, "broken")
  const recovery = browserProfiles(folder.path)
  expect(recovery.active).toBe("temporary")
  expect(recovery.next).toBeUndefined()
  expect(webPartition("native", "darwin", recovery.active).persistent).toBe(false)
  recovery.select("default")
  expect(browserProfiles(folder.path).active).toBe("default")
  fs.unlinkSync(file)
  fs.mkdirSync(file)
  expect(() => recovery.select("work")).toThrow("Could not save")
  expect(recovery.next).toBe("default")
})

test.skipIf(process.platform === "win32")("redirected stores cannot borrow another profile's state", async () => {
  await using folder = await tmpdir()
  prepareWebProfile(folder.path)
  const original = browserProfiles(folder.path)
  const link = path.join(folder.path, "web-state", "profile-work")
  fs.symlinkSync(path.dirname(original.signIns), link)
  original.select("work")
  expect(original.otherDirectories()).toEqual([])
  expect(() => browserProfiles(folder.path)).toThrow("storage is unavailable")
  fs.unlinkSync(link)
  const partition = path.join(folder.path, "Partitions", "openscience-web-work")
  fs.symlinkSync(path.join(folder.path, "Partitions", "openscience-web"), partition)
  expect(() => browserProfiles(folder.path)).toThrow("storage is unavailable")
  fs.unlinkSync(partition)
  const file = path.join(folder.path, "web-state", "selected-profile")
  fs.writeFileSync(original.signIns, "work")
  fs.unlinkSync(file)
  fs.symlinkSync(original.signIns, file)
  const recovery = browserProfiles(folder.path)
  expect(recovery.active).toBe("temporary")
  recovery.select("personal")
  expect(fs.readFileSync(original.signIns, "utf8")).toBe("work")
})
