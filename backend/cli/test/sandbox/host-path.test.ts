import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { renameSync, symlinkSync, unlinkSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { SafeFileIO } from "../../src/file/safe-io"
import { HostPath } from "../../src/sandbox/host-path"
import { RunPaths } from "../../src/sandbox/run-paths"
import { tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const content = async (target: string) => {
  const source = await HostPath.open(target)
  return new Response(source.stream()).text()
}

/** `work/file` is allowed; `kept` holds a file with the same name. */
async function setup(root: string, rule: "read" | "hide") {
  await Bun.write(path.join(root, "work", "file"), "allowed")
  await Bun.write(path.join(root, "kept", "file"), "protected")
  RunPaths.set({ [rule]: ["kept"] }, root)
  return { work: path.join(root, "work"), file: path.join(root, "work", "file"), kept: path.join(root, "kept") }
}

function swap(root: string) {
  renameSync(path.join(root, "work"), path.join(root, "parked"))
  symlinkSync(path.join(root, "kept"), path.join(root, "work"))
}

function restore(root: string) {
  unlinkSync(path.join(root, "work"))
  renameSync(path.join(root, "parked"), path.join(root, "work"))
}

/** Show the real folder to each lookup of the real path, and a link to the
 * protected folder to every call between them. No check by name sees it. */
function flicker(root: string, target: string) {
  const real = fs.realpath
  const state = { swapped: false, count: 0 }
  const spy = spyOn(fs, "realpath").mockImplementation((async (value: string) => {
    if (value !== target) return real(value)
    // Let the other lookups of the same check finish first.
    await Bun.sleep(20)
    if (state.swapped) restore(root)
    const found = await real(value)
    swap(root)
    state.swapped = true
    state.count++
    return found
  }) as typeof fs.realpath)
  return {
    state,
    [Symbol.dispose]() {
      spy.mockRestore()
      if (state.swapped) restore(root)
    },
  }
}

describe("HostPath with the paths of one run", () => {
  test("reads through a link to an allowed file, not to a hidden one", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "hide")
    await fs.symlink(at.file, path.join(tmp.path, "good"))
    await fs.symlink(path.join(at.kept, "file"), path.join(tmp.path, "bad"))
    for (const read of [HostPath.text, content]) {
      expect(await read(path.join(tmp.path, "good"))).toBe("allowed")
      await expect(read(path.join(tmp.path, "bad"))).rejects.toThrow(RunPaths.RefusedError)
    }
  })

  for (const [name, read] of [
    ["read", HostPath.text],
    ["open", content],
  ] as const) {
    test(`${name} gives no hidden bytes when the file is swapped after the check`, async () => {
      await using tmp = await tmpdir()
      const at = await setup(tmp.path, "hide")
      using _barrier = SafeFileIO.testing({
        afterReadStat: async () => {
          await fs.rm(at.file)
          await fs.symlink(path.join(at.kept, "file"), at.file)
        },
      })
      await expect(read(at.file)).rejects.toThrow()
    })

    test(`${name} gives no hidden bytes when a folder is a link only between two checks`, async () => {
      await using tmp = await tmpdir()
      const at = await setup(tmp.path, "hide")
      using race = flicker(tmp.path, at.file)
      await expect(read(at.file)).rejects.toThrow()
      expect(race.state.count).toBeGreaterThan(1)
    })
  }

  test("writes over a file or a link, keeps the mode, and leaves nothing else", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "read")
    await fs.chmod(at.file, 0o600)
    await HostPath.write(at.file, "new")
    expect(await fs.readFile(at.file, "utf8")).toBe("new")
    // Windows has no such mode.
    if (process.platform !== "win32") expect((await fs.stat(at.file)).mode & 0o777).toBe(0o600)
    await HostPath.write(path.join(at.work, "deep", "er", "file"), "deep")
    expect(await fs.readFile(path.join(at.work, "deep", "er", "file"), "utf8")).toBe("deep")
    // A command can put a link at the name after the check. It is not followed.
    using _barrier = SafeFileIO.testing({
      afterDirectoryVerify: async () => {
        await fs.rm(at.file)
        await fs.symlink(path.join(tmp.path, "nowhere"), at.file)
      },
    })
    await expect(HostPath.write(at.file, "again")).rejects.toThrow()
    expect((await fs.readdir(at.work)).toSorted()).toEqual(["deep", "file"])
    expect((await fs.readdir(tmp.path)).toSorted()).toEqual(["kept", "work"])
  })

  test("keeps a read and a write inside the folder that the caller names", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "read")
    await Bun.write(path.join(tmp.path, "outside", "file"), "outside")
    await fs.symlink(path.join(tmp.path, "outside"), path.join(at.work, "link"))
    const file = path.join(at.work, "link", "file")
    const within = at.work
    await expect(HostPath.open(file, { within })).rejects.toThrow("outside")
    await expect(HostPath.copyIn(at.file, file, { within })).rejects.toThrow("outside")
    // The named folder itself can be the one that was swapped.
    await expect(HostPath.open(file, { within: path.join(at.work, "link") })).rejects.toThrow("outside")
    expect(await fs.readFile(file, "utf8")).toBe("outside")
    await HostPath.copyIn(at.file, path.join(at.work, "copy"), { within })
    expect(await fs.readFile(path.join(at.work, "copy"), "utf8")).toBe("allowed")
  })

  test("does not replace a file that the person made read-only", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "read")
    await fs.chmod(at.file, 0o444)
    await expect(HostPath.write(at.file, "new")).rejects.toMatchObject({ code: "EACCES" })
    expect(await fs.readFile(at.file, "utf8")).toBe("allowed")
  })

  test("writes to the checked folder when it is swapped for a link afterwards", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "read")
    using _barrier = SafeFileIO.testing({ afterDirectoryVerify: () => swap(tmp.path) })
    // Windows does not let anyone rename a folder that is held open.
    if (process.platform === "win32") {
      await expect(HostPath.write(at.file, "new")).rejects.toMatchObject({ code: "EBUSY" })
      expect((await fs.readdir(tmp.path)).toSorted()).toEqual(["kept", "work"])
      return
    }
    await HostPath.write(at.file, "new")
    expect(await fs.readFile(path.join(at.kept, "file"), "utf8")).toBe("protected")
    expect(await fs.readFile(path.join(tmp.path, "parked", "file"), "utf8")).toBe("new")
  })

  for (const [name, change] of [
    ["write", (target: string) => HostPath.write(target, "new")],
    ["copyIn", (target: string) => HostPath.copyIn(import.meta.path, target)],
    ["remove", (target: string) => HostPath.remove(target)],
  ] as const) {
    test(`${name} changes nothing when the folder is a link only between two checks`, async () => {
      await using tmp = await tmpdir()
      const at = await setup(tmp.path, "read")
      {
        await Bun.write(path.join(at.work, "sub", "file"), "allowed")
        await Bun.write(path.join(at.kept, "sub", "file"), "protected")
        using race = flicker(tmp.path, path.join(at.work, "sub"))
        await expect(change(path.join(at.work, "sub", "file"))).rejects.toThrow()
        expect(race.state.count).toBeGreaterThan(1)
      }
      expect(await fs.readdir(path.join(at.kept, "sub"))).toEqual(["file"])
      expect(await fs.readFile(path.join(at.kept, "sub", "file"), "utf8")).toBe("protected")
      expect(await fs.readFile(path.join(at.work, "sub", "file"), "utf8")).toBe("allowed")
    })
  }

  test("a failed copy leaves the old file and no staging file", async () => {
    await using tmp = await tmpdir()
    const at = await setup(tmp.path, "read")
    await expect(HostPath.copyIn(path.join(tmp.path, "missing"), at.file)).rejects.toThrow()
    expect(await fs.readdir(at.work)).toEqual(["file"])
    expect(await fs.readFile(at.file, "utf8")).toBe("allowed")
  })
})

test("without such paths a link is followed, as plain file calls do", async () => {
  await using tmp = await tmpdir()
  const [target, link] = [path.join(tmp.path, "target"), path.join(tmp.path, "link")]
  await fs.writeFile(target, "old")
  await fs.symlink(target, link)
  expect(await content(link)).toBe("old")
  await HostPath.write(link, "new")
  expect(await fs.readFile(target, "utf8")).toBe("new")
  await HostPath.copyIn(target, path.join(tmp.path, "a", "copy"))
  await HostPath.copyOut(link, path.join(tmp.path, "out"))
  expect(await HostPath.text(path.join(tmp.path, "out"))).toBe("new")
  await HostPath.remove(link)
  expect(await fs.readFile(target, "utf8")).toBe("new")
})
