import { $ } from "@/process/host-shell"
import path from "path"
import fs from "fs/promises"
import { Log } from "../util/log"
import { Global } from "../global"
import z from "zod"
import { Config } from "../config/config"
import { Instance } from "../project/instance"
import { Scheduler } from "../scheduler"
import { FileLease } from "../util/file-lease"
import { GitOutput } from "../util/git-output"
import { Filesystem } from "../util/filesystem"
import { RunPaths } from "../sandbox/run-paths"
import { SnapshotSafeIO } from "./safe-io"

export namespace Snapshot {
  const log = Log.create({ service: "snapshot" })
  const hour = 60 * 60 * 1000
  const prune = "7.days"

  type TestHooks = {
    afterMutationParentVerify?: (operation: "remove" | "restore", target: string) => void | Promise<void>
    writeChunkLimit?: (offset: number, remaining: number) => number
    mountIdentity?: (target: string, actual: string) => string | Promise<string>
  }

  const hooks = { value: undefined as TestHooks | undefined }

  /** Deterministic parent-swap barrier for the real snapshot mutation path. */
  export function testing(input: TestHooks) {
    if (!process.env.OPENSCIENCE_TEST_HOME) throw new Error("Snapshot test hooks are disabled outside tests")
    const prior = hooks.value
    hooks.value = input
    return {
      [Symbol.dispose]() {
        if (hooks.value === input) hooks.value = prior
      },
    }
  }

  export function init() {
    Scheduler.register({
      id: "snapshot.cleanup",
      interval: hour,
      run: cleanup,
      scope: "instance",
    })
  }

  export async function cleanup() {
    if (Instance.project.vcs !== "git") return
    const cfg = await Config.get()
    if (cfg.snapshot === false) return
    const git = gitdir()
    if (!(await ready(git))) return
    const result = await GitOutput.all(
      ["--git-dir", git, "--work-tree", Instance.worktree, "gc", `--prune=${prune}`],
      Instance.directory,
    )
    if (result.exitCode !== 0) {
      log.warn("cleanup failed", {
        exitCode: result.exitCode,
        stderr: result.stderr.toString(),
        stdout: result.stdout.toString(),
      })
      return
    }
    log.info("cleanup", { prune })
  }

  // A failed `git add` must never be swallowed: write-tree would then snapshot a
  // stale (or empty) index, and a later revert() against that tree deletes every
  // file the tree is missing. Retry once for transient failures (index.lock
  // contention), then report the failure to the caller.
  async function privatePaths() {
    const worktrees = [path.resolve(Instance.worktree), await Filesystem.canonical(Instance.worktree)].filter(
      (value): value is string => !!value,
    )
    const owned = [
      { path: Global.Path.data, projects: true },
      { path: Global.Path.config },
      { path: Global.Path.cache },
      { path: Global.Path.state },
      ...(Global.LegacyData ? [{ path: Global.LegacyData, projects: true }] : []),
      ...Global.LegacyConflicts.map((entry) => ({ path: entry.legacy })),
    ]
    const roots = await Promise.all(
      owned.map(async (entry) => ({ ...entry, canonical: await Filesystem.canonical(entry.path) })),
    )
    const paths = new Set<string>()
    for (const root of roots) {
      for (const target of [path.resolve(root.path), root.canonical]) {
        if (!target) continue
        for (const worktree of worktrees) {
          if (Filesystem.contains(worktree, target)) {
            paths.add(path.relative(worktree, target).split(path.sep).join("/"))
            continue
          }
          if (!Filesystem.contains(target, worktree)) continue
          // Managed project folders are user work, despite living below data/.
          const projects = path.join(target, "projects")
          if (root.projects && worktree !== projects && Filesystem.contains(projects, worktree)) continue
          paths.add("")
        }
      }
    }
    // Git follows no symlink in the worktree, so it needs the real path.
    for (const entry of RunPaths.entries("hide")) {
      for (const worktree of worktrees) {
        if (!Filesystem.contains(worktree, entry.path)) continue
        paths.add(path.relative(worktree, entry.path).split(path.sep).join("/"))
      }
    }
    return [...paths]
  }

  async function exclusions() {
    return (await privatePaths()).map((value) => (value ? `:(top,exclude,literal)${value}` : ":(top,exclude)**"))
  }

  /** Hold this from staging until the index has been read. Staging takes nested
   * repositories out of the index for a moment, and another snapshot would then
   * miss them, or put them back before `git add` runs. */
  function stage(git: string) {
    return FileLease.acquire(path.join(git, "openscience-stage.lock"))
  }

  async function stageAll(git: string) {
    const paths = await privatePaths()
    const excluded = paths.map((value) => (value ? `:(top,exclude,literal)${value}` : ":(top,exclude)**"))
    if (paths.length) {
      // Only prune our private undo index, never the project's real index or
      // working files. Existing historical objects are left untouched.
      const tracked = paths.map((value) => (value ? `:(top,literal)${value}` : ":(top)**"))
      const removed = await GitOutput.all(
        [
          "--git-dir",
          git,
          "--work-tree",
          Instance.worktree,
          "rm",
          "-r",
          "-f",
          "--cached",
          "--ignore-unmatch",
          "--",
          ...tracked,
        ],
        Instance.directory,
      )
      if (removed.exitCode !== 0) return false
    }
    // Git runs `git status` inside a repository in the index, which starts what
    // its config names, and a sandboxed command can put one there. Take those out
    // of our private index first: git adds them again without looking inside.
    // As bytes, since a name need not be valid UTF-8.
    const listed = await GitOutput.all(
      ["--git-dir", git, "--work-tree", Instance.worktree, "ls-files", "--stage", "-z"],
      Instance.worktree,
    )
    const nested = listed.stdout
      .toString("latin1")
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => `0 ${"0".repeat(40)}${entry.slice(entry.indexOf("\t"))}\0`)
    if (nested.length) {
      const input = Buffer.from(nested.join(""), "latin1")
      const removed =
        await $`git --git-dir ${git} --work-tree ${Instance.worktree} update-index -z --index-info < ${input}`
          .quiet()
          .cwd(Instance.worktree)
          .nothrow()
      if (removed.exitCode !== 0) return false
    }
    if (listed.exitCode !== 0) return false
    let result = await GitOutput.all(
      ["--git-dir", git, "--work-tree", Instance.worktree, "add", "-A", "--", ".", ...excluded],
      Instance.directory,
    )
    if (result.exitCode !== 0) {
      log.warn("add failed, retrying", { exitCode: result.exitCode, stderr: result.stderr.toString() })
      result = await GitOutput.all(
        ["--git-dir", git, "--work-tree", Instance.worktree, "add", "-A", "--", ".", ...excluded],
        Instance.directory,
      )
    }
    if (result.exitCode !== 0) {
      log.error("add failed", { exitCode: result.exitCode, stderr: result.stderr.toString() })
      return false
    }
    return true
  }

  export async function track() {
    if (Instance.project.vcs !== "git") return
    const cfg = await Config.get()
    if (cfg.snapshot === false) return
    const git = await repository()
    if (!git) return
    const hash = await writeTree(git).catch((error) => {
      log.error("write-tree failed", { error })
      return undefined
    })
    if (!hash) return
    log.info("tracking", { hash, cwd: Instance.directory, git })
    return hash
  }

  /** Capture transaction rollback state even if snapshots were disabled after an undo began. */
  export async function capture() {
    if (Instance.project.vcs !== "git") return
    const git = await repository()
    if (!git) return
    return writeTree(git).catch((error) => {
      log.error("capture failed", { error })
      return undefined
    })
  }

  export async function availability() {
    if (Instance.project.vcs !== "git") return { available: false as const, reason: "Undo requires a Git project." }
    const cfg = await Config.get()
    if (cfg.snapshot === false) {
      return { available: false as const, reason: "Undo is unavailable because project snapshots are disabled." }
    }
    const git = await repository()
    if (!git) return { available: false as const, reason: "Undo could not initialize project snapshots." }
    return { available: true as const, git }
  }

  export const Patch = z.object({
    hash: z.string(),
    files: z.string().array(),
  })
  export type Patch = z.infer<typeof Patch>

  export const RevertIssue = z.object({
    file: z.string(),
    message: z.string(),
  })
  export type RevertIssue = z.infer<typeof RevertIssue>

  export const RevertResult = z.object({
    status: z.enum(["applied", "noop", "partial"]),
    restored: z.string().array(),
    removed: z.string().array(),
    skipped: z.string().array(),
    errors: RevertIssue.array(),
  })
  export type RevertResult = z.infer<typeof RevertResult>

  export async function patch(hash: string): Promise<Patch> {
    const git = gitdir()
    await using _ = await stage(git)
    if (!(await stageAll(git))) throw new Error("Could not stage the project before computing its snapshot patch.")
    const excluded = await exclusions()
    const result = await GitOutput.all(
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.quotepath=false",
        "--git-dir",
        git,
        "--work-tree",
        Instance.worktree,
        "diff",
        "--ignore-submodules=dirty",
        "--no-ext-diff",
        "--no-renames",
        "--name-only",
        "-z",
        hash,
        "--",
        ".",
        ...excluded,
      ],
      Instance.directory,
    )

    // If git diff fails, return empty patch
    if (result.exitCode !== 0) {
      log.warn("failed to get diff", { hash, exitCode: result.exitCode })
      return { hash, files: [] }
    }

    return {
      hash,
      files: result.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((x) => path.join(Instance.worktree, x)),
    }
  }

  type TreeEntry = {
    mode: string
    type: string
    sha: string
  }

  type PlannedEntry = TreeEntry & {
    content: Uint8Array
  }

  function treePath(file: string) {
    const root = path.resolve(Instance.worktree)
    const target = path.resolve(file)
    const relative = path.relative(root, target)
    if (!relative || !Filesystem.contains(root, target)) return
    return relative.split(path.sep).join("/")
  }

  function worktreePath(file: string) {
    return path.join(Instance.worktree, ...file.split("/"))
  }

  async function listTree(git: string, hash: string) {
    const listing = await GitOutput.all(
      ["--git-dir", git, "--work-tree", Instance.worktree, "ls-tree", "-r", "-z", hash],
      Instance.worktree,
    )
    if (listing.exitCode !== 0) {
      throw new Error(`Could not read snapshot ${hash}: ${listing.stderr.toString().trim() || "unknown Git error"}`)
    }
    const entries = new Map<string, TreeEntry>()
    for (const line of listing.stdout.toString().split("\0")) {
      const tab = line.indexOf("\t")
      if (tab < 0) continue
      const [mode, type, sha] = line.slice(0, tab).split(" ")
      if (!mode || !sha || !type) continue
      entries.set(line.slice(tab + 1), { mode, type, sha })
    }
    return entries
  }

  async function changedFiles(git: string, from: string, to: string) {
    const excluded = await exclusions()
    const result = await GitOutput.all(
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.quotepath=false",
        "--git-dir",
        git,
        "--work-tree",
        Instance.worktree,
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--name-only",
        "-z",
        from,
        to,
        "--",
        ".",
        ...excluded,
      ],
      Instance.directory,
    )
    if (result.exitCode !== 0) {
      throw new Error(`Could not compare project snapshots: ${result.stderr.toString().trim() || "unknown Git error"}`)
    }
    return result.stdout.toString().split("\0").filter(Boolean).map(worktreePath)
  }

  async function writeTree(git: string) {
    await using _ = await stage(git)
    if (!(await stageAll(git))) throw new Error("Could not stage the project before capturing its snapshot.")
    const result = await GitOutput.all(
      ["--git-dir", git, "--work-tree", Instance.worktree, "write-tree"],
      Instance.directory,
    )
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not capture the current project state: ${result.stderr.toString().trim() || "unknown Git error"}`,
      )
    }
    return result.stdout.toString().trim()
  }

  /** Why this run does not let a restore touch a path. A folder that holds a
   * hidden or read-only path counts: a file restored in its place removes it. */
  function refusal(target: string) {
    const rule = RunPaths.refuses(target, "write")
    if (rule) return new RunPaths.RefusedError(target, rule)
    for (const rule of ["hide", "read"] as const) {
      const held = RunPaths.entries(rule).find((entry) => Filesystem.contains(target, entry.path))
      if (held) return new RunPaths.RefusedError(held.path, rule)
    }
  }

  async function applyTree(hash: string, files: string[]): Promise<RevertResult> {
    if (files.length === 0) return { status: "noop", restored: [], removed: [], skipped: [], errors: [] }
    const git = gitdir()
    const root = path.resolve(Instance.worktree)
    const restored: string[] = []
    const removed: string[] = []
    const skipped: string[] = []
    const errors: RevertIssue[] = []

    let entries: Map<string, TreeEntry>
    try {
      entries = await listTree(git, hash)
    } catch (error) {
      return {
        status: "partial",
        restored,
        removed,
        skipped: files,
        errors: [{ file: Instance.worktree, message: error instanceof Error ? error.message : String(error) }],
      }
    }

    const privateRoots = await privatePaths()
    const top = (await Filesystem.canonical(root)) ?? root
    const plans = new Map<string, PlannedEntry | undefined>()
    for (const file of files) {
      const relative = treePath(file)
      if (!relative) {
        skipped.push(file)
        errors.push({ file, message: "Path is outside the project worktree." })
        continue
      }
      const refused = refusal(path.join(top, relative))
      if (refused) {
        skipped.push(relative)
        errors.push({ file: relative, message: refused.message })
        continue
      }
      if (privateRoots.some((value) => !value || relative === value || relative.startsWith(`${value}/`))) {
        skipped.push(relative)
        errors.push({ file: relative, message: "OpenScience private state is excluded from project snapshots." })
        continue
      }
      if (plans.has(relative)) continue
      const entry = entries.get(relative)
      if (!entry) {
        plans.set(relative, undefined)
        continue
      }
      if (entry.mode === "160000" || entry.type !== "blob") {
        skipped.push(relative)
        errors.push({ file: relative, message: "Submodule entries cannot be restored automatically." })
        continue
      }
      const blob = await GitOutput.all(["--git-dir", git, "cat-file", "blob", entry.sha], Instance.worktree)
      if (blob.exitCode !== 0) {
        skipped.push(relative)
        errors.push({
          file: relative,
          message: `Could not read snapshot content: ${blob.stderr.toString().trim() || "unknown Git error"}`,
        })
        continue
      }
      plans.set(relative, { ...entry, content: blob.stdout })
    }

    // Remove paths that should not exist before writing restored entries. Deep
    // paths go first so rename and file/directory transitions settle cleanly.
    const deletions = [...plans.entries()]
      .filter(([, entry]) => !entry)
      .toSorted(([a], [b]) => b.split("/").length - a.split("/").length)
    for (const [relative] of deletions) {
      try {
        const changed = await SnapshotSafeIO.remove(root, relative, {
          afterParentVerify: hooks.value?.afterMutationParentVerify,
          mountIdentity: hooks.value?.mountIdentity,
        })
        if (changed) removed.push(relative)
      } catch (error) {
        errors.push({ file: relative, message: error instanceof Error ? error.message : String(error) })
      }
    }

    // Parents first. A restored directory can therefore replace a current
    // symlink without any write ever traversing that symlink's destination.
    const writes = [...plans.entries()]
      .filter((item): item is [string, PlannedEntry] => Boolean(item[1]))
      .toSorted(([a], [b]) => a.split("/").length - b.split("/").length)
    for (const [relative, entry] of writes) {
      try {
        if (entry.mode === "120000") {
          await SnapshotSafeIO.restore(
            root,
            relative,
            { kind: "symlink", target: new TextDecoder().decode(entry.content) },
            {
              afterParentVerify: hooks.value?.afterMutationParentVerify,
              writeChunkLimit: hooks.value?.writeChunkLimit,
              mountIdentity: hooks.value?.mountIdentity,
            },
          )
        } else {
          await SnapshotSafeIO.restore(
            root,
            relative,
            { kind: "file", content: entry.content, mode: entry.mode === "100755" ? 0o755 : 0o644 },
            {
              afterParentVerify: hooks.value?.afterMutationParentVerify,
              writeChunkLimit: hooks.value?.writeChunkLimit,
              mountIdentity: hooks.value?.mountIdentity,
            },
          )
        }
        restored.push(relative)
      } catch (error) {
        errors.push({ file: relative, message: error instanceof Error ? error.message : String(error) })
      }
    }

    const status =
      errors.length > 0 || skipped.length > 0
        ? "partial"
        : restored.length > 0 || removed.length > 0
          ? "applied"
          : "noop"
    return { status, restored, removed, skipped, errors }
  }

  export async function restore(snapshot: string, scopedFiles?: string[]): Promise<RevertResult> {
    log.info("restore", { commit: snapshot, scoped: scopedFiles?.length })
    const git = gitdir()
    if (!(await ready(git))) {
      return {
        status: "partial",
        restored: [],
        removed: [],
        skipped: [],
        errors: [{ file: Instance.worktree, message: "The project snapshot repository is unavailable." }],
      }
    }
    try {
      const files = scopedFiles
        ? scopedFiles.map((file) => (path.isAbsolute(file) ? file : worktreePath(file)))
        : await changedFiles(git, snapshot, await writeTree(git))
      return applyTree(snapshot, files)
    } catch (error) {
      return {
        status: "partial",
        restored: [],
        removed: [],
        skipped: [],
        errors: [{ file: Instance.worktree, message: error instanceof Error ? error.message : String(error) }],
      }
    }
  }

  export async function revert(patches: Patch[]): Promise<RevertResult> {
    const first = patches[0]
    const files = [...new Set(patches.flatMap((item) => item.files))]
    if (!first || files.length === 0) return { status: "noop", restored: [], removed: [], skipped: [], errors: [] }
    return applyTree(first.hash, files)
  }

  export async function diff(hash: string) {
    const git = gitdir()
    await using _ = await stage(git)
    if (!(await stageAll(git))) throw new Error("Could not stage the project before computing its snapshot diff.")
    const excluded = await exclusions()
    const result = await GitOutput.all(
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.quotepath=false",
        "--git-dir",
        git,
        "--work-tree",
        Instance.worktree,
        "diff",
        "--ignore-submodules=dirty",
        "--submodule=short",
        "--no-ext-diff",
        hash,
        "--",
        ".",
        ...excluded,
      ],
      Instance.worktree,
    )

    if (result.exitCode !== 0) {
      log.warn("failed to get diff", {
        hash,
        exitCode: result.exitCode,
        stderr: result.stderr.toString(),
        stdout: result.stdout.toString(),
      })
      return ""
    }

    return result.stdout.toString().trim()
  }

  export const FileDiff = z
    .object({
      file: z.string(),
      before: z.string(),
      after: z.string(),
      additions: z.number(),
      deletions: z.number(),
    })
    .meta({
      ref: "FileDiff",
    })
  export type FileDiff = z.infer<typeof FileDiff>
  export async function diffFull(from: string, to: string): Promise<FileDiff[]> {
    const git = gitdir()
    const result: FileDiff[] = []
    const excluded = await exclusions()
    const listed = await GitOutput.all(
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.quotepath=false",
        "--git-dir",
        git,
        "--work-tree",
        Instance.worktree,
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--numstat",
        from,
        to,
        "--",
        ".",
        ...excluded,
      ],
      Instance.directory,
    )
    for (const line of listed.stdout.toString().split("\n")) {
      if (!line) continue
      const [additions, deletions, file] = line.split("\t")
      const isBinaryFile = additions === "-" && deletions === "-"
      const before = isBinaryFile
        ? ""
        : (
            await GitOutput.all(
              [
                "-c",
                "core.autocrlf=false",
                "--git-dir",
                git,
                "--work-tree",
                Instance.worktree,
                "show",
                `${from}:${file}`,
              ],
              Instance.worktree,
            )
          ).stdout.toString()
      const after = isBinaryFile
        ? ""
        : (
            await GitOutput.all(
              [
                "-c",
                "core.autocrlf=false",
                "--git-dir",
                git,
                "--work-tree",
                Instance.worktree,
                "show",
                `${to}:${file}`,
              ],
              Instance.worktree,
            )
          ).stdout.toString()
      const added = isBinaryFile ? 0 : parseInt(additions)
      const deleted = isBinaryFile ? 0 : parseInt(deletions)
      result.push({
        file,
        before,
        after,
        additions: Number.isFinite(added) ? added : 0,
        deletions: Number.isFinite(deleted) ? deleted : 0,
      })
    }
    return result
  }

  function gitdir() {
    const project = Instance.project
    return path.join(Global.Path.data, "snapshot", project.id)
  }

  async function ready(git: string) {
    const [head, objects, refs] = await Promise.all([
      fs.stat(path.join(git, "HEAD")).catch(() => undefined),
      fs.stat(path.join(git, "objects")).catch(() => undefined),
      fs.stat(path.join(git, "refs")).catch(() => undefined),
    ])
    return head?.isFile() === true && objects?.isDirectory() === true && refs?.isDirectory() === true
  }

  async function repository() {
    const git = gitdir()
    if (await ready(git)) return git
    await fs.mkdir(git, { recursive: true })
    const result = await $`git init`
      .env({
        ...process.env,
        GIT_DIR: git,
        GIT_WORK_TREE: Instance.worktree,
      })
      .quiet()
      .cwd(Instance.directory)
      .nothrow()
    if (result.exitCode !== 0) {
      log.error("initialization failed", { exitCode: result.exitCode, stderr: result.stderr.toString() })
      return
    }
    await GitOutput.all(["--git-dir", git, "config", "core.autocrlf", "false"], Instance.worktree)
    log.info("initialized")
    return git
  }
}
