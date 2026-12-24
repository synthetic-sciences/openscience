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

  test("does not make a project of another folder", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const victim = path.join(root, "victim")
    const plain = path.join(root, "plain")
    repository(victim)
    fs.mkdirSync(plain)
    const roots = (directory: string) =>
      Instance.provide({ directory, fn: () => [Instance.worktree, Instance.project.worktree] })

    for (const target of [victim, plain]) {
      const project = path.join(root, `settings-${path.basename(target)}`)
      repository(project)
      git(project, "config", "core.worktree", target)
      expect(await roots(project)).toEqual([project, project])
    }

    const pointer = path.join(root, "pointer")
    fs.mkdirSync(pointer)
    fs.writeFileSync(path.join(pointer, ".git"), `gitdir: ${victim}/.git\n`)
    expect(await roots(pointer)).toEqual([pointer, pointer])

    // The checkout is its own git folder, whose parent would be the project.
    const self = path.join(root, "self")
    fs.mkdirSync(self)
    git(self, "init", "-q", "--bare", ".")
    git(self, "config", "core.bare", "false")
    git(self, "config", "core.worktree", ".")
    fs.writeFileSync(path.join(self, ".git"), "gitdir: .\n")
    expect(await roots(self)).toEqual([self, self])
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

    const linked = await Instance.provide({
      directory: path.join(root, "linked"),
      fn: () => [Instance.worktree, Instance.project.worktree],
    })
    expect(linked).toEqual([path.join(root, "linked"), main])

    // This moves the setting that names the checkout to another file.
    await Instance.disposeAll()
    git(path.join(main, "sub"), "sparse-checkout", "set", "docs")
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
