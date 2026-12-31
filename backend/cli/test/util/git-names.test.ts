import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { File } from "../../src/file"
import { Instance } from "../../src/project/instance"
import { Worktree } from "../../src/worktree"
import { tmpdir } from "../fixture/fixture"

test.skipIf(process.platform === "win32")("opening a file never has git write to the path in its name", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  const kept = path.join(other.path, "kept")
  fs.writeFileSync(kept, "keep")
  const file = path.join(tmp.path, `--output=${kept}`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "x")
  await Instance.provide({ directory: tmp.path, fn: () => File.read(file) })
  expect(fs.readFileSync(kept, "utf8")).toBe("keep")
})

// The test puts the temporary path in a ref name, and git refuses a part of a
// ref name that starts with a dot.
const unnameable = process.platform === "win32" || os.tmpdir().includes("/.")
test.skipIf(unnameable)("resetting a worktree never reads a branch name as an option", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  const mark = path.join(other.path, "mark")
  const program = path.join(other.path, "program")
  const worktree = path.join(other.path, "worktree")
  fs.writeFileSync(program, `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 })
  await $`git remote add origin ${other.path} && git worktree add -q -b other ${worktree}`.cwd(tmp.path).quiet()
  const head = path.join(tmp.path, ".git", "refs", "remotes", "origin", "HEAD")
  fs.mkdirSync(path.dirname(head), { recursive: true })
  fs.writeFileSync(head, `ref: refs/remotes/origin/--upload-pack=${program}\n`)
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const error = await Worktree.reset({ directory: worktree }).catch((error) => error)
      expect(error.data.message).toContain("Could not read from remote")
    },
  })
  expect(fs.existsSync(mark)).toBe(false)
})
