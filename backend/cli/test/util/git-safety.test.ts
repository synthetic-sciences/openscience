import { expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { GitOutput } from "../../src/util/git-output"
import { gitSafety } from "../../src/util/git-safety"
import { tmpdir } from "../fixture/fixture"

test("adds to the git settings that the environment already has", () => {
  expect(gitSafety({})).toEqual({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.bareRepository",
    GIT_CONFIG_VALUE_0: "explicit",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
  })
  expect(gitSafety({ GIT_CONFIG_COUNT: "2" })).toMatchObject({
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_2: "safe.bareRepository",
  })
})

// The planted program takes the place of ssh, so this reaches no network.
const fetch = (cwd: string) => GitOutput.run(["fetch", "ssh://example.invalid/repository"], cwd)

test.skipIf(process.platform === "win32")("git run by the app starts no program from a disguised project", async () => {
  await using tmp = await tmpdir({ git: true })
  const marker = path.join(tmp.path, "started")
  const saved = { ...process.env }
  Object.assign(process.env, gitSafety(process.env))
  try {
    expect(await GitOutput.text(["rev-parse", "--git-dir"], tmp.path)).toBe(".git")
    // What a sandboxed command can do: break .git, and lay the project out as a git directory.
    fs.renameSync(path.join(tmp.path, ".git", "HEAD"), path.join(tmp.path, ".git", "H"))
    fs.cpSync(path.join(tmp.path, ".git", "objects"), path.join(tmp.path, "objects"), { recursive: true })
    fs.cpSync(path.join(tmp.path, ".git", "refs"), path.join(tmp.path, "refs"), { recursive: true })
    fs.copyFileSync(path.join(tmp.path, ".git", "H"), path.join(tmp.path, "HEAD"))
    const program = path.join(tmp.path, "program")
    fs.writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(tmp.path, "config"), `[core]\n\tsshCommand = ${program}\n`)
    await fetch(tmp.path)
    expect(fs.existsSync(marker)).toBe(false)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
  // The same call without the setting does start it.
  await fetch(tmp.path)
  expect(fs.existsSync(marker)).toBe(true)
})
