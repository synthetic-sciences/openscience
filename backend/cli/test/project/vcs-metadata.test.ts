import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import fs from "fs"
import path from "path"
import { Instance } from "../../src/project/instance"
import { Vcs } from "../../src/project/vcs"
import { tmpdir } from "../fixture/fixture"

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
    { cwd, encoding: "utf8" },
  )
  if (result.status !== 0) throw new Error(result.stderr)
}

const repository = (folder: string) => {
  fs.mkdirSync(folder, { recursive: true })
  git(folder, "init", "-q")
  git(folder, "commit", "-q", "--allow-empty", "-m", "first")
}

const metadata = (directory: string) => Instance.provide({ directory, fn: () => Vcs.metadataRoot() })

afterEach(() => Instance.disposeAll())

// Commands may write in this folder, and they can write what `.git` says in a
// project that has none yet.
describe("the git folder of a project", () => {
  test("is never one that belongs to another checkout", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const victim = path.join(root, "victim")
    repository(victim)
    git(victim, "worktree", "add", "-q", "../linked")
    const common = path.join(victim, ".git")
    const project = (name: string) => {
      const folder = path.join(root, name)
      fs.mkdirSync(folder)
      return folder
    }

    const pointer = project("pointer")
    fs.writeFileSync(path.join(pointer, ".git"), `gitdir: ${common}\n`)

    const worktree = project("worktree")
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${common}/worktrees/linked\n`)

    const link = project("link")
    fs.symlinkSync(common, path.join(link, ".git"))

    const folder = project("folder")
    git(folder, "init", "-q")
    fs.writeFileSync(path.join(folder, ".git", "commondir"), common)

    // A git folder of its own that names this checkout, with the shared files elsewhere.
    const made = project("made")
    git(made, "init", "-q", "--bare", "own")
    fs.writeFileSync(path.join(made, "own", "gitdir"), path.join(made, ".git"))
    fs.writeFileSync(path.join(made, "own", "commondir"), common)
    fs.writeFileSync(path.join(made, ".git"), "gitdir: own\n")

    for (const directory of [pointer, worktree, link, folder, made]) {
      const found = await metadata(directory)
      expect([path.basename(directory), found?.startsWith(victim) ?? false]).toEqual([path.basename(directory), false])
    }

    // Here the project's own place on disk looks like that of a linked worktree.
    const bare = project("bare")
    git(bare, "init", "-q", "--bare")
    const named = project("bare/worktrees")
    git(named, "init", "-q")
    fs.writeFileSync(path.join(named, ".git", "commondir"), "../..")
    fs.writeFileSync(path.join(named, ".git", "gitdir"), path.join(named, ".git"))
    expect(await metadata(named)).toBeUndefined()
  })

  test("is found for a repository, a linked worktree and a submodule", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    const other = path.join(root, "other")
    repository(main)
    repository(other)
    git(main, "worktree", "add", "-q", "../linked")
    git(main, "submodule", "add", "-q", other, "sub")

    expect(await metadata(main)).toBe(path.join(main, ".git"))
    expect(await metadata(path.join(root, "linked"))).toBe(path.join(main, ".git"))
    expect(await metadata(path.join(main, "sub"))).toBe(path.join(main, ".git", "modules", "sub"))
  })

  test("is found for a worktree with relative links", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    repository(main)
    git(main, "worktree", "add", "-q", "../linked")
    fs.writeFileSync(path.join(main, ".git", "worktrees", "linked", "gitdir"), "../../../../linked/.git\n")
    fs.writeFileSync(path.join(root, "linked", ".git"), "gitdir: ../main/.git/worktrees/linked\n")
    expect(await metadata(path.join(root, "linked"))).toBe(path.join(main, ".git"))
  })
})
