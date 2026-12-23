import { $ } from "bun"
import { expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { GitIdentity } from "../../src/sandbox/git-identity"
import { tmpdir } from "../fixture/fixture"

// Git opens `HEAD` to recognise a repository, and a pipe never answers.
test.skipIf(process.platform === "win32")(
  "a folder that stalls git does not stall the command",
  async () => {
    await using tmp = await tmpdir()
    const git = path.join(tmp.path, ".git")
    for (const name of ["objects", "refs"]) fs.mkdirSync(path.join(git, name), { recursive: true })
    await $`mkfifo ${path.join(git, "HEAD")}`
    const started = Date.now()
    expect(await GitIdentity.read(tmp.path)).toEqual({})
    expect(Date.now() - started).toBeLessThan(5_000)
  },
  10_000,
)
