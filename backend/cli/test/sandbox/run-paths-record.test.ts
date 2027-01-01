import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { HostPrograms } from "../../src/process/host-programs"
import { RunPaths } from "../../src/sandbox/run-paths"
import { tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

/** A path that leads through a link which only the system can change. */
const system =
  process.getuid?.() === 0
    ? undefined
    : ["/bin/env", "/etc/hosts"].find((file) => fs.existsSync(file) && fs.realpathSync(file) !== file)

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

  test("hosts alone limit the network, and switch no path rule on", () => {
    RunPaths.set({ hosts: ["pypi.org", "*.example.org:8443"] })
    expect(RunPaths.hosts()?.map((entry) => entry.typed)).toEqual(["pypi.org", "*.example.org:8443"])
    expect(RunPaths.flagged()).toBe(true)
    expect(RunPaths.active()).toBe(false)
    expect(() => RunPaths.set({ hosts: ["pypi.org"] })).toThrow("already set")
  })

  test("paths alone leave the network as it is", async () => {
    await using t = await tree()
    RunPaths.set({ read: ["data"] }, t.root)
    expect(RunPaths.hosts()).toBeUndefined()
    expect(RunPaths.flagged()).toBe(true)
  })

  test("a host that cannot be used names the flag and the reason", () => {
    expect(() => RunPaths.set({ hosts: ["pypi.org", "10.0.0.1"] })).toThrow(
      "--sandbox-allow-host 10.0.0.1: IP addresses are not allowed.",
    )
    expect(() => RunPaths.set({ hosts: ["*"] })).toThrow(RunPaths.InvalidError)
    expect(RunPaths.flagged()).toBe(false)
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

  test("no program is started from a writable folder, which an earlier run may have filled", async () => {
    await using t = await tree()
    const tool = t.at(`run/bin/run-paths-tool${process.platform === "win32" ? ".cmd" : ""}`)
    fs.mkdirSync(path.dirname(tool))
    fs.writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 })
    const original = process.env.PATH
    process.env.PATH = [path.dirname(tool), original].join(path.delimiter)
    try {
      expect(HostPrograms.which("run-paths-tool")).toBe(tool)
      RunPaths.set({ "read-write": ["run"] }, t.root)
      expect(HostPrograms.which("run-paths-tool")).toBeNull()
      expect(process.env.PATH).not.toContain(path.dirname(tool))
      // The agent's own commands still find it.
      expect(HostPrograms.userPath()).toContain(path.dirname(tool))
    } finally {
      HostPrograms.reset()
      process.env.PATH = original
    }
  })

  test("resolves a path typed through a symlink and keeps both spellings", async () => {
    await using t = await tree()
    fs.symlinkSync(t.at("data"), t.at("link"))
    RunPaths.set({ "read-write": ["link/out"] }, t.root)
    expect(RunPaths.entries("read-write")).toEqual([
      { rule: "read-write", path: t.at("data/out"), typed: t.at("link/out") },
    ])
  })

  test.skipIf(!system)("a read or hide path may go through a link that this user cannot change", () => {
    const real = fs.realpathSync(system!)
    for (const rule of ["read", "hide"] as const) {
      RunPaths.reset()
      RunPaths.set({ [rule]: [system!] })
      expect(RunPaths.entries(rule)).toEqual([{ rule, path: real, typed: system! }])
      expect(RunPaths.refuses(real, "write")).toBe(rule)
      expect(RunPaths.refuses(system!, "write")).toBe(rule)
    }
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

  test("rejects a read or hide path typed through a link that this user could change", async () => {
    // The real path is shorter or longer than the folder with the link.
    for (const real of ["r", "a/much/longer/name/for/the/real/folder"]) {
      await using t = await tree()
      fs.mkdirSync(t.at(real), { recursive: true })
      fs.writeFileSync(path.join(t.at(real), "note"), "")
      fs.symlinkSync(t.at(real), t.at("run/link"))
      fs.symlinkSync(path.join(t.at(real), "note"), t.at("run/file"))
      fs.symlinkSync("run/link", t.at("chain"))
      for (const rule of ["read", "hide"] as const) {
        for (const [typed, target] of [
          ["run/link", real],
          ["run/file", `${real}/note`],
          ["run/link/note", `${real}/note`],
          ["chain/note", `${real}/note`],
          ["chain", real],
        ]) {
          for (const input of [{ [rule]: [typed] }, { [rule]: [typed], "read-write": ["run"] }]) {
            const attempt = () => RunPaths.set(input, t.root)
            expect(attempt).toThrow(RunPaths.InvalidError)
            expect(attempt).toThrow(`Use the real path instead: ${t.at(target)}`)
          }
        }
        RunPaths.set({ [rule]: [`${real}/note`], "read-write": ["run/link"] }, t.root)
        RunPaths.reset()
      }
    }
  })

  test("a link counts as changeable when its owner could make its folder writable", async () => {
    await using t = await tree()
    fs.mkdirSync(t.at("closed/deep"), { recursive: true })
    fs.symlinkSync(t.at("data"), t.at("closed/deep/link"))
    fs.chmodSync(t.at("closed/deep"), 0o555)
    try {
      expect(() => RunPaths.set({ read: ["closed/deep/link/out"] }, t.root)).toThrow(t.at("data/out"))
    } finally {
      fs.chmodSync(t.at("closed/deep"), 0o755)
    }
  })

  test.skipIf(!system)("checks every link of a chain, not only the last", async () => {
    await using t = await tree()
    fs.symlinkSync(system!, t.at("first"))
    expect(() => RunPaths.set({ hide: ["first"] }, t.root)).toThrow(fs.realpathSync(system!))
  })
})
