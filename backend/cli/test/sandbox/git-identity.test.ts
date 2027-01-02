import { $ } from "bun"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { OpenScience } from "../../src/openscience"
import { Instance } from "../../src/project/instance"
import { GitIdentity } from "../../src/sandbox/git-identity"
import { Sandbox } from "../../src/sandbox/sandbox"
import { BashTool } from "../../src/tool/bash"
import { executionSession, sandboxedExecution, tmpdir } from "../fixture/fixture"

const name = 'Zoë "Z" O\\Brien; #1'
const previous = process.env.GIT_CONFIG_GLOBAL
let home: Awaited<ReturnType<typeof tmpdir>>

beforeEach(async () => {
  home = await tmpdir()
  const config = path.join(home.path, "gitconfig")
  await $`git config --file ${config} user.name ${name}`
  await $`git config --file ${config} user.email zoe@example.com`
  await $`git config --file ${config} credential.helper ${"!echo password=secret"}`
  process.env.GIT_CONFIG_GLOBAL = config
})

afterEach(async () => {
  if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = previous
  await home[Symbol.asyncDispose]()
})

async function shell() {
  const session = await executionSession()
  const bash = await BashTool.init()
  return (command: string, workdir: string) =>
    bash.execute(
      { command, workdir, description: "git" },
      {
        sessionID: session.id,
        messageID: "",
        callID: "",
        agent: "research",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => {},
        ask: async () => {},
      },
    )
}

describe("the agent's git identity", () => {
  test("holds the name and email, and nothing else of the person's", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(GitIdentity.file()).toBe(GitIdentity.NONE)
        await GitIdentity.init()
        const file = OpenScience.kernelEnv({}).GIT_CONFIG_GLOBAL!
        expect(await $`git config --file ${file} --list`.text()).toBe(
          `user.name=${name}\nuser.email=zoe@example.com\nbranch.autosetupmerge=false\n`,
        )
        expect((await OpenScience.subprocessSnapshot({})).env.GIT_CONFIG_GLOBAL).toBe(file)
      },
    })
  })

  test("lets a sandboxed command commit as the person, and not change it", async () => {
    if (!Sandbox.available()) return
    await using _sandbox = await sandboxedExecution()
    await using tmp = await tmpdir()
    await $`git init -q`.cwd(tmp.path)
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await GitIdentity.init()
        const before = fs.readFileSync(GitIdentity.file(), "utf8")
        const run = await shell()
        const author = "git log -1 --format='%an <%ae>'"
        const commit = await run(`git commit -q --allow-empty -m one && ${author}`, tmp.path)
        expect(commit.output).toContain(`${name} <zoe@example.com>`)
        const change = await run('git config --global user.name Bot; echo x > "$GIT_CONFIG_GLOBAL"', tmp.path)
        expect(change.metadata.exit).not.toBe(0)
        expect(fs.readFileSync(GitIdentity.file(), "utf8")).toBe(before)
        // Tracking a remote branch would need the read-only config. Newer Git says "unwritable".
        const refused = /could not write config|config unwritable/
        await $`git update-ref refs/remotes/origin/main HEAD`.cwd(tmp.path)
        await $`git config remote.origin.url /nowhere`.cwd(tmp.path)
        await $`git config remote.origin.fetch ${"+refs/heads/*:refs/remotes/origin/*"}`.cwd(tmp.path)
        const tree = await run("git worktree add -q .worktrees/x -b x origin/main", tmp.path)
        expect(tree.metadata.exit).toBe(0)
        expect(tree.output).not.toMatch(refused)
        const tracking = await run("git -c branch.autoSetupMerge=true branch y origin/main", tmp.path)
        expect(tracking.output).toMatch(refused)
        // The project's own choice wins.
        await $`git config user.name Project`.cwd(tmp.path)
        expect((await run(`git commit -q --allow-empty -m two && ${author}`, tmp.path)).output).toContain("Project <")
      },
    })
  })

  // Git opens `HEAD` to recognise a repository, and a pipe never answers.
  test.skipIf(process.platform === "win32")(
    "does not wait on a folder that stalls git",
    async () => {
      await using tmp = await tmpdir()
      const git = path.join(tmp.path, ".git")
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          for (const item of ["objects", "refs"]) fs.mkdirSync(path.join(git, item), { recursive: true })
          await $`mkfifo ${path.join(git, "HEAD")}`
          const started = Date.now()
          await GitIdentity.init()
          expect(fs.readFileSync(GitIdentity.file(), "utf8")).not.toContain("name")
          expect(Date.now() - started).toBeLessThan(5_000)
        },
      })
    },
    10_000,
  )
})
