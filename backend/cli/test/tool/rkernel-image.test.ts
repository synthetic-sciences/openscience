import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { RunPaths } from "../../src/sandbox/run-paths"
import { frameToResult } from "../../src/tool/rkernel"
import { tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const frame = (imgPath: string) => ({ ok: true, stdout: "", messages: "", imgPath })

test("an image path that the R code printed itself reaches no hidden or read-only file", async () => {
  await using tmp = await tmpdir()
  const at = (name: string) => path.join(tmp.path, name)
  for (const name of ["hidden.txt", "data.txt", "plot.png"]) await Bun.write(at(name), name)
  await fs.symlink(at("hidden.txt"), at("link.png"))
  RunPaths.set({ hide: ["hidden.txt"], read: ["data.txt"] }, tmp.path)

  for (const name of ["hidden.txt", "link.png"]) expect((await frameToResult(frame(at(name)))).outputs).toEqual([])
  // The commands of the run may read this one, but nothing may remove it.
  await frameToResult(frame(at("data.txt")))
  expect((await frameToResult(frame(at("plot.png")))).outputs).toEqual([
    { type: "display", data: { "image/png": Buffer.from("plot.png").toString("base64") } },
  ])
  expect((await fs.readdir(tmp.path)).toSorted()).toEqual(["data.txt", "hidden.txt", "link.png"])
})
