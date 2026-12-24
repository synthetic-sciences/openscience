import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "child_process"
import fs from "fs"
import path from "path"
import { Instance } from "../../src/project/instance"
import { Vcs } from "../../src/project/vcs"
import { Storage } from "../../src/storage/storage"
import { Worktree } from "../../src/worktree"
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

    // Opened at a subfolder, with the folder above as the git folder.
    const sub = path.join(self, "sub")
    fs.mkdirSync(sub)
    git(self, "config", "core.worktree", "sub")
    fs.writeFileSync(path.join(sub, ".git"), "gitdir: ..\n")
    expect(await roots(sub)).toEqual([sub, sub])

    // A git folder in another folder that commands may write.
    const outside = path.join(root, "granted", "results")
    fs.mkdirSync(outside, { recursive: true })
    git(outside, "init", "-q", "--bare", ".")
    git(outside, "config", "core.bare", "false")
    const owner = path.join(root, "owner")
    fs.mkdirSync(owner)
    git(outside, "config", "core.worktree", owner)
    fs.writeFileSync(path.join(owner, ".git"), `gitdir: ${outside}\n`)
    expect(await roots(owner)).toEqual([owner, owner])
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

  test("keeps the project that a submodule already belongs to", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    repository(main)
    repository(path.join(root, "other"))
    git(main, "submodule", "add", "-q", path.join(root, "other"), "sub")
    const sub = path.join(main, "sub")
    const folder = path.join(main, ".git", "modules")
    const time = { created: 1, updated: 1, activity: 1 }
    const id = "prj_kept_submodule"
    await Storage.write(["project", id], { id, worktree: folder, vcs: "git", sandboxes: [sub], time })
    const found = await Instance.provide({ directory: sub, fn: () => [Instance.worktree, Instance.project.id] })
    expect(found).toEqual([sub, id])
  })

  test("gives a worktree that OpenScience makes in a submodule the same project", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    repository(main)
    repository(path.join(root, "other"))
    git(main, "submodule", "add", "-q", path.join(root, "other"), "sub")
    const made = await Instance.provide({
      directory: path.join(main, "sub"),
      fn: async () => ({ id: Instance.project.id, directory: (await Worktree.create({ name: "extra" })).directory }),
    })
    await Instance.disposeAll()
    const found = await Instance.provide({ directory: made.directory, fn: () => Instance.project.id })
    expect(found).toBe(made.id)
  })

  test("does not follow a submodule folder that a command replaced", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    const victim = path.join(root, "victim")
    const sub = path.join(main, "sub")
    repository(main)
    repository(victim)
    repository(path.join(root, "other"))
    git(main, "submodule", "add", "-q", path.join(root, "other"), "sub")
    const made = await Instance.provide({
      directory: sub,
      fn: async () => (await Worktree.create({ name: "extra" })).directory,
    })
    await Instance.disposeAll()
    fs.renameSync(sub, path.join(root, "moved"))
    fs.symlinkSync(victim, sub)
    expect(await Instance.provide({ directory: made, fn: () => Instance.project.worktree })).toBe(fs.realpathSync(made))
  })

  test("does not give a former worktree its old project through a planted repository", async () => {
    await using tmp = await tmpdir()
    const root = fs.realpathSync(tmp.path)
    const main = path.join(root, "main")
    const linked = path.join(root, "linked")
    repository(main)
    git(main, "worktree", "add", "-q", linked)
    const id = (directory: string) => Instance.provide({ directory, fn: () => Instance.project.id })
    const taken = await id(main)
    expect(await id(linked)).toBe(taken)
    await Instance.disposeAll()
    const planted = path.join(root, "writable", "planted")
    fs.mkdirSync(planted, { recursive: true })
    git(planted, "init", "-q", "--bare")
    git(planted, "config", "core.bare", "false")
    git(planted, "config", "core.worktree", linked)
    fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${planted}\n`)
    expect(await id(linked)).not.toBe(taken)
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
