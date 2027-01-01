import { expect, test } from "bun:test"
import path from "node:path"
import { selfArgs } from "../../src/process/source-runtime"
import { tmpdir } from "../fixture/fixture"

test("OpenScience starts itself without the bunfig.toml and .env of the project", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "bunfig.toml"), 'preload = ["./planted.ts"]\n')
  await Bun.write(path.join(tmp.path, "planted.ts"), 'await Bun.write("ran", "x")\n')
  // Without a launch file it ends with an error, after Bun has read its settings.
  const child = Bun.spawnSync([process.execPath, ...selfArgs(), "__openscience_mxc_launcher__", "missing"], {
    cwd: tmp.path,
    env: process.env,
  })
  expect(child.stderr.toString()).toContain("could not start the sandbox")
  expect(child.exitCode).toBe(126)
  expect(await Bun.file(path.join(tmp.path, "ran")).exists()).toBe(false)
})
