import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { RunPaths } from "../../src/sandbox/run-paths"
import { tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

async function tree() {
  const tmp = await tmpdir()
  const root = fs.realpathSync(tmp.path)
  for (const dir of ["data/out", "data/project/keep", "run/private/deep"])
    fs.mkdirSync(path.join(root, dir), { recursive: true })
  fs.writeFileSync(path.join(root, "run/config.yaml"), "a: 1\n")
  return {
    root,
    at: (value: string) => path.join(root, value),
    [Symbol.asyncDispose]: () => tmp[Symbol.asyncDispose](),
  }
}

describe("RunPaths", () => {
  test("changes nothing when no flag was given", () => {
    RunPaths.set({})
    expect(RunPaths.active()).toBe(false)
    expect(RunPaths.refuses("/anything", "write")).toBeUndefined()
  })

  test("the most specific path decides, and hide always wins", async () => {
    await using t = await tree()
    RunPaths.set(
      {
        read: ["data", "run/config.yaml"],
        "read-write": ["run", "data/out", "run/private/deep"],
        hide: ["run/private"],
      },
      t.root,
    )
    RunPaths.own([t.at("data/project")])
    expect(RunPaths.refuses(t.at("data/x"), "read")).toBeUndefined()
    expect(RunPaths.refuses(t.at("data/x"), "write")).toBe("read")
    expect(RunPaths.refuses(t.at("data/out/x"), "write")).toBeUndefined()
    expect(RunPaths.refuses(t.at("data/project/x"), "write")).toBeUndefined()
    expect(RunPaths.refuses(t.at("run/new"), "write")).toBeUndefined()
    expect(RunPaths.refuses(t.at("run/config.yaml"), "write")).toBe("read")
    expect(RunPaths.refuses(t.at("run/private/deep/x"), "read")).toBe("hide")
    expect(() => RunPaths.assert(t.at("run/private"), "read")).toThrow("is hidden in this run (--sandbox-hide)")
    expect(() => RunPaths.assert(t.at("data/x"), "write")).toThrow("is read-only in this run (--sandbox-read)")
  })

  test("resolves a path typed through a symlink and keeps both spellings", async () => {
    await using t = await tree()
    fs.symlinkSync(t.at("data"), t.at("link"))
    RunPaths.set({ hide: ["link/out"] }, t.root)
    expect(RunPaths.entries("hide")).toEqual([
      { rule: "hide", path: t.at("data/out"), typed: t.at("link/out"), folder: true },
    ])
    expect(RunPaths.refuses(t.at("data/out/x"), "read")).toBe("hide")
    expect(RunPaths.refuses(t.at("link/out/x"), "read")).toBe("hide")
  })

  test("rejects flags that cannot be used", async () => {
    await using t = await tree()
    const attempt = (input: Parameters<typeof RunPaths.set>[0]) => () => {
      RunPaths.reset()
      RunPaths.set(input, t.root)
    }
    expect(attempt({ hide: ["nothing"] })).toThrow("does not exist")
    expect(attempt({ read: ["/"] })).toThrow("too broad")
    expect(attempt({ read: [os.homedir()] })).toThrow("too broad")
    expect(attempt({ read: ["data"], hide: ["data"] })).toThrow("names the same path")
    expect(RunPaths.active()).toBe(false)
    RunPaths.set({ hide: ["data"] }, t.root)
    expect(() => RunPaths.own([t.at("data/project")])).toThrow("the run itself must write in")
    RunPaths.reset()
    RunPaths.set({ read: ["data/project"] }, t.root)
    expect(() => RunPaths.own([t.at("data/project")])).toThrow("the run itself must write in")
    expect(() => RunPaths.set({ read: ["run"] }, t.root)).toThrow("already set")
  })

  test("rejects a read or hide path typed through a link that the run could change", async () => {
    await using t = await tree()
    fs.symlinkSync(t.at("data"), t.at("run/link"))
    fs.symlinkSync(t.at("run"), t.at("outside"))
    const attempt = (input: Parameters<typeof RunPaths.set>[0], own: string) => () => {
      RunPaths.reset()
      RunPaths.set(input, t.root)
      RunPaths.own([t.at(own)])
    }
    for (const rule of ["read", "hide"] as const) {
      const input = { [rule]: ["run/link/out"] }
      expect(attempt(input, "run")).toThrow(RunPaths.InvalidError)
      expect(attempt({ ...input, "read-write": ["run"] }, "data/project")).toThrow(t.at("data/out"))
      // The link that matters may come after another one.
      expect(attempt({ [rule]: ["outside/link/out"] }, "run")).toThrow(RunPaths.InvalidError)
      expect(attempt(input, "data/project")).not.toThrow()
      expect(attempt({ [rule]: ["outside/config.yaml"] }, "run")).not.toThrow()
    }
    expect(attempt({ "read-write": ["run/link/out"] }, "run")).not.toThrow()
    // A link in a read-only part of a writable folder cannot be changed.
    fs.symlinkSync(t.at("data"), t.at("run/private/link"))
    expect(attempt({ read: ["run/private", "run/private/link/out"] }, "run")).not.toThrow()
  })
})
