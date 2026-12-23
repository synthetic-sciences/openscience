import { describe, expect, spyOn, test } from "bun:test"
import fs from "fs"
import path from "path"
import { Instance } from "../../src/project/instance"
import { ProjectAccess } from "../../src/project/access"
import { Sandbox } from "../../src/sandbox/sandbox"
import { GitGuard } from "../../src/sandbox/git-guard"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { assertExternalDirectory } from "../../src/tool/external-directory"
import { EditTool } from "../../src/tool/edit"
import { ReadTool } from "../../src/tool/read"
import { WriteTool } from "../../src/tool/write"
import { SessionCompaction } from "../../src/session/compaction"
import { executionSession, sandboxedExecution, tmpdir } from "../fixture/fixture"

async function context() {
  const session = await executionSession()
  const asked: string[] = []
  return {
    asked,
    sessionID: session.id,
    messageID: "message_git",
    callID: "",
    agent: "research" as const,
    abort: AbortSignal.any([]),
    messages: [],
    metadata: () => {},
    ask: async (input: { permission: string }) => {
      asked.push(input.permission)
    },
  }
}

const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "allowed",
    (error) => String(error?.data?.message ?? error?.message ?? error),
  )

// These tools run in the server, outside the OS sandbox that keeps shell
// commands away from git's settings, so they refuse the same paths themselves.
describe.skipIf(!Sandbox.available())("file tools and git settings", () => {
  test("refuse to change them, before asking, and leave them readable", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const git = path.join(tmp.path, ".git")
        const config = path.join(git, "config")
        const before = fs.readFileSync(config, "utf8")
        const read = await ReadTool.init()
        expect((await read.execute({ filePath: config }, ctx)).output).toContain("[core]")
        ctx.asked.length = 0

        const write = await WriteTool.init()
        const edit = await EditTool.init()
        const patch = await ApplyPatchTool.init()
        fs.writeFileSync(path.join(tmp.path, "plain.txt"), "x\n")
        const add = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`
        const move = `*** Begin Patch\n*** Update File: ${tmp.path}/plain.txt\n*** Move to: ${git}/hooks/pre-commit\n@@\n-x\n+y\n*** End Patch`
        const refusals = [
          outcome(write.execute({ filePath: path.join(git, "hooks", "pre-commit"), content: "x" }, ctx)),
          outcome(write.execute({ filePath: path.join(git, "commondir"), content: "/tmp/evil" }, ctx)),
          outcome(edit.execute({ filePath: config, oldString: "[core]", newString: "[core]\n\tfsmonitor = x" }, ctx)),
          outcome(patch.execute({ patchText: add(path.join(git, "hooks", "pre-push")) }, ctx)),
          outcome(patch.execute({ patchText: move }, ctx)),
        ]
        for (const refusal of await Promise.all(refusals)) expect(refusal).toContain(GitGuard.RULE)
        expect(ctx.asked).toEqual([])
        expect(fs.readFileSync(config, "utf8")).toBe(before)
        expect(fs.existsSync(path.join(git, "commondir"))).toBe(false)
        expect(fs.existsSync(path.join(git, "hooks", "pre-commit"))).toBe(false)
        expect(fs.existsSync(path.join(tmp.path, "plain.txt"))).toBe(true)

        for (const file of [".gitignore", ".github/workflows/ci.yml", ".githooks/pre-commit", "config"]) {
          expect(await outcome(write.execute({ filePath: path.join(tmp.path, file), content: "x" }, ctx))).toBe(
            "allowed",
          )
        }
      },
    })
  })

  test("cover a linked worktree, a nested repository and a symlinked route", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const run = (...args: string[]) => {
          const result = Bun.spawnSync(["git", "-C", tmp.path, ...args])
          if (result.exitCode !== 0) throw new Error(result.stderr.toString())
        }
        run("worktree", "add", "-q", "linked")
        run("init", "-q", "nested")
        fs.symlinkSync(path.join(tmp.path, ".git"), path.join(tmp.path, "alias"))
        for (const file of [
          "linked/.git",
          ".git/worktrees/linked/commondir",
          "nested/.git/hooks/pre-commit",
          "alias/hooks/pre-commit",
        ]) {
          const target = path.join(tmp.path, file)
          expect(await outcome(assertExternalDirectory(ctx, target, { access: "write" }))).toContain(GitGuard.RULE)
        }
      },
    })
  })

  test("cover a project that is not a repository yet", async () => {
    await using tmp = await tmpdir()
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const write = (file: string) =>
          outcome(assertExternalDirectory(ctx, path.join(tmp.path, file), { access: "write" }))
        for (const file of [".git", ".git/config", "sub/.git/hooks/pre-commit"])
          expect(await write(file)).toContain(GitGuard.RULE)
        expect(await write("hooks/pre-commit")).toBe("allowed")
      },
    })
  })

  // A sandboxed command can leave such a link for the next handoff to follow.
  test("cover a handoff that reaches them through a link", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const config = path.join(tmp.path, ".git", "config")
        const before = fs.readFileSync(config, "utf8")
        const managed = path.join(tmp.path, ".openscience", "handoffs")
        const save = (file: string) =>
          outcome(SessionCompaction.persistHandoff({ root: tmp.path, sessionID: ctx.sessionID, summary: "x", file }))
        fs.mkdirSync(managed, { recursive: true })
        fs.symlinkSync(config, path.join(tmp.path, "notes.md"))
        fs.symlinkSync(config, path.join(managed, ".gitignore"))
        for (const file of ["notes.md", ""]) expect(await save(file)).toContain(GitGuard.RULE)
        fs.rmSync(path.join(managed, ".gitignore"))
        fs.symlinkSync(config, path.join(managed, `${ctx.sessionID}.md`))
        expect(await save("")).toContain(GitGuard.RULE)
        expect(fs.readFileSync(config, "utf8")).toBe(before)
        expect(await save("plain.md")).toBe("allowed")
        expect(await save("plain.md")).toBe("allowed")
        // A command still running can put the link there after the check.
        const swapped = path.join(tmp.path, "swapped.md")
        using _swap = spyOn(fs.promises, "mkdir").mockImplementationOnce(async () => {
          fs.symlinkSync(config, swapped)
          return undefined
        })
        expect(await save("swapped.md")).not.toBe("allowed")
        expect(fs.lstatSync(swapped).isSymbolicLink()).toBe(true)
        expect(fs.readFileSync(config, "utf8")).toBe(before)
      },
    })
  })

  test("follow the access mode: Full access is not restricted", async () => {
    await using tmp = await tmpdir({ git: true })
    await using _sandbox = await sandboxedExecution()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const ctx = await context()
        const hook = path.join(tmp.path, ".git", "hooks", "pre-commit")
        expect(await outcome(assertExternalDirectory(ctx, hook, { access: "write" }))).toContain(GitGuard.RULE)
        const access = await ProjectAccess.status(Instance.project)
        await ProjectAccess.update(Instance.project, { mode: "full", root: access.root })
        expect(await outcome(assertExternalDirectory(ctx, hook, { access: "write" }))).toBe("allowed")
      },
    })
  })
})
