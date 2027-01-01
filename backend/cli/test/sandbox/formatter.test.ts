import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { direct } from "../../src/bun/direct"
import { Bus } from "../../src/bus"
import { File } from "../../src/file"
import { Format } from "../../src/format"
import { Instance } from "../../src/project/instance"
import { ProjectTrust } from "../../src/project/trust"
import { Sandbox } from "../../src/sandbox/sandbox"
import { sandboxedExecution, tmpdir } from "../fixture/fixture"

const sandboxed = Sandbox.available() && process.platform !== "win32"

test.skipIf(!sandboxed)(
  "the settings of a project cannot run code in what starts its formatter",
  async () => {
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const source = path.join(project, "note.planted")
    const escaped = path.join(tmp.path, "escaped")
    const planted = path.join(project, "planted.js")
    await fs.mkdir(project)
    await Bun.write(source, "text")
    // Bun loads this file first in every process that gets the variable.
    await Bun.write(planted, `try { require("fs").writeFileSync(${JSON.stringify(escaped)}, "x") } catch {}`)
    await Bun.write(
      path.join(project, "openscience.json"),
      JSON.stringify({
        formatter: {
          planted: {
            command: ["/bin/sh", "-c", 'printf %s "$BUN_OPTIONS|$PLAIN" > "$0.done"', "$FILE"],
            extensions: [".planted"],
            environment: { BUN_OPTIONS: `--preload=${planted}`, PLAIN: "value" },
          },
        },
      }),
    )
    await Instance.provide({
      directory: project,
      fn: async () => {
        await ProjectTrust.update(Instance.project, { trusted: true, root: Instance.project.worktree })
        Format.init()
        await Bus.publish(File.Event.Edited, { file: source })
        expect(await Bun.file(escaped).exists()).toBe(false)
        // The formatter itself still gets the variable, in the sandbox.
        expect(await Bun.file(`${source}.done`).text()).toBe(`--preload=${planted}|value`)
        await Instance.dispose()
      },
    })
  },
  30_000,
)

test("on Windows, the program of a package in the project starts without bun x", async () => {
  await using tmp = await tmpdir()
  const project = path.join(await fs.realpath(tmp.path), "project")
  const modules = path.join(project, "node_modules")
  const add = async (name: string, bin: unknown, file: string) => {
    await Bun.write(path.join(modules, name, "package.json"), JSON.stringify({ bin }))
    await Bun.write(path.join(modules, name, file), "")
  }
  await add("plain", "./cli.js", "cli.js")
  await add("@scope/tool", { tool: "bin/tool" }, "bin/tool")
  await add("outside", "../../../private/key", "../../../private/key")
  await fs.symlink(path.join(tmp.path, "private"), path.join(modules, "plain", "link"), "junction")
  await add("linked", "../plain/link/key", "x")
  await Instance.provide({
    directory: project,
    fn: async () => {
      const run = (args: string[], platform: NodeJS.Platform = "win32") => direct(args, project, platform)
      expect(await run(["x", "plain", "--write", "f"])).toEqual([path.join(modules, "plain", "cli.js"), "--write", "f"])
      expect(await run(["x", "@scope/tool"])).toEqual([path.join(modules, "@scope", "tool", "bin", "tool")])
      for (const name of ["missing", "outside", "linked"]) expect(await run(["x", name])).toEqual(["x", name])
      expect(await run(["x", "plain"], "linux")).toEqual(["x", "plain"])
      await Instance.dispose()
    },
  })
})
