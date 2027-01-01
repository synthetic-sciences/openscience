import fs from "fs"
import path from "path"
import { Filesystem } from "@/util/filesystem"
import { Log } from "@/util/log"

/**
 * Files that make git run a program or read its settings from somewhere else.
 *
 * A sandboxed command can write the project, so without this it could leave a
 * hook, a `core.fsmonitor` or a filter in `.git` that runs the next time anyone
 * uses git outside the sandbox. Commits, branches and stashes need none of them.
 *
 * Out of reach here: a `.git`, hooks folder or config that is a symlink and can
 * be replaced (Linux), and hooks a project keeps in its own tree (husky). For
 * sandboxed commands also: repositories and linked worktrees nested below a
 * writable root, and a repository that the command itself creates. That includes
 * the project folder: git uses it as a git directory when a command damages
 * `.git` and puts `HEAD`, `objects` and `refs` beside it. A nested repository
 * that is added to the index makes `git status` in the project start what its
 * config names; the app's own git does not look inside (see gitSafety). Another
 * sandbox of the project could also swap a folder between the choice of the
 * mounts and bubblewrap making them. On Linux, a program outside the sandbox
 * that replaces `config` (as `git config` does) also uncovers it in the sandboxes
 * already running; the app's own changes go through GitConfig.
 */
export namespace GitGuard {
  const log = Log.create({ service: "sandbox.git" })
  const POINTER_BYTES = 64 * 1024
  /** A `commondir` naming its own directory: git behaves as if it were absent. */
  const SELF = ".\n"
  /** Longer than a sandbox needs between choosing its mounts and making them.
   * On a busy computer a compute job takes more than a second. */
  const SETTLE_MS = 30_000
  /** The names in a git directory to keep unwritable, each with the neutral
   * form that stands in for a missing one. */
  const SETTINGS: Record<string, (file: string) => void> = {
    hooks: (file) => fs.mkdirSync(file),
    config: (file) => fs.writeFileSync(file, "", { flag: "wx" }),
    "config.worktree": (file) => fs.writeFileSync(file, "", { flag: "wx" }),
    commondir: (file) => {
      fs.writeFileSync(file, SELF, { flag: "wx" })
      hold(file)
    },
  }
  /** The `commondir` files this process relies on, with the time it last marked each. */
  const placeholders = new Map<string, number>()

  /** What the agent is told, before it tries and again when a command is refused. */
  export const RULE =
    "The sandbox protects .git: hooks and config are read-only, for commands and file tools alike, and .git cannot be renamed. Commits, new branches, stashes and `git push origin <branch>` are unaffected. `git config`, `git remote add` and `git submodule update --init` fail. `git push -u`, `git branch -m` and `git branch -d` do their work, but report that they could not save the config. Create worktrees inside the project; `git worktree add` and `git worktree remove` work there. A branch started from a remote branch does not track it. Commits already carry the user's name and email when git has them. For one command, pass a setting with `git -c key=value`. When a permanent change is needed, ask the user to make it in the Terminal tab; do not work around it."

  /** Whether command output shows a write to git's settings being refused.
   * `context` is the command and its folder: after `cd .git/hooks`, the error
   * names only the file. */
  export function refused(output: string, context: string, platform = process.platform) {
    const git = /(^|[^\w.-])\.git(?![\w.-])/
    return output
      .split("\n")
      .filter(
        (line) =>
          /Read-only file system|Device or resource busy|Operation not permitted/.test(line) ||
          (platform === "win32" && line.includes("Permission denied")),
      )
      .some((line) => {
        if (git.test(line)) return true
        const absolute = /(^|[\s'"])\//.test(line.replace(/^\S+: line \d+: /, ""))
        return !absolute && git.test(context)
      })
  }

  /** Settings that make a command print system messages in English, the only
   * language {@link refused} reads. `LC_ALL` outranks `LC_MESSAGES`, so its
   * value moves to the other categories it covers. */
  export function messages(env: NodeJS.ProcessEnv): Record<string, string> {
    const all = env.LC_ALL
    if (!all) return { LC_MESSAGES: "C" }
    const others = ["LANG", "LC_CTYPE", "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]
    return { ...Object.fromEntries(others.map((name) => [name, all])), LC_ALL: "", LC_MESSAGES: "C" }
  }

  const kind = (file: string) => {
    try {
      const stat = fs.lstatSync(file)
      if (stat.isDirectory()) return "directory"
      return stat.isFile() ? "file" : "other"
    } catch (error) {
      // ENOTDIR: a writable root may itself be a single file.
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EACCES") assertNotClosed(file)
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "other"
    }
  }

  /** Stop when a folder this user owns has lost its permissions. One command can
   * take them away and the next can give them back, so what lies below would be
   * open to it without protection. No command can reopen another user's folder. */
  function assertNotClosed(file: string) {
    for (let at = path.dirname(file); ; at = path.dirname(at)) {
      const stat = fs.lstatSync(at, { throwIfNoEntry: false })
      if (stat && !stat.isSymbolicLink()) {
        if (stat.uid !== process.getuid?.() || stat.mode & 0o100) return
        throw new Error(
          `The sandbox did not start: it cannot read ${at} to protect the git settings below it. Restore its permissions, for example with: chmod u+rwx ${JSON.stringify(at)}`,
        )
      }
      if (at === path.dirname(at)) return
    }
  }

  function read(file: string) {
    try {
      const stat = fs.statSync(file)
      return stat.isFile() && stat.size <= POINTER_BYTES ? fs.readFileSync(file, "utf8") : undefined
    } catch {
      return undefined
    }
  }

  function resolve(base: string, value: string | undefined) {
    if (!value) return
    try {
      return fs.realpathSync.native(path.resolve(base, value))
    } catch {
      return undefined
    }
  }

  /** Whether no folder above `file`, or `file` itself, is a link. A path that
   * leads elsewhere must never be created or mounted: this process and
   * bubblewrap would follow it out of the project. */
  const canonical = (file: string) => resolve(file, ".") === file

  /** Whether a directory looks like a git directory. A sandboxed command can
   * change these entries, so nothing found another way may depend on this. */
  const isMetadata = (directory: string) =>
    kind(path.join(directory, "HEAD")) === "file" && kind(path.join(directory, "objects")) === "directory"

  /** The shared git directories the writable roots expose, and pointer files to them. */
  function repositories(roots: string[], strict: boolean) {
    const pointers: string[] = []
    const shared = new Set<string>()
    for (const root of roots) {
      // Git writes `core.bare` into every config, and a protected config stays.
      if (isMetadata(root) || /^\s*bare\s*=/im.test(read(path.join(root, "config")) ?? "")) shared.add(root)
      const marker = path.join(root, ".git")
      const type = kind(marker)
      const linked = type === "other" ? resolve(marker, ".") : undefined
      if (type === "directory" || linked) shared.add(linked ?? marker)
      if (type === "file" || linked) pointers.push(marker)
      if (type !== "file") continue
      const git = resolve(root, read(marker)?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1])
      if (git) shared.add(resolve(git, read(path.join(git, "commondir"))?.trim()) ?? git)
    }
    for (const git of [...shared]) {
      for (const module of submodules(git)) {
        shared.add(module)
        const checkout = resolve(module, read(path.join(module, "config"))?.match(/^\s*worktree\s*=\s*(.+?)\s*$/m)?.[1])
        if (checkout) pointers.push(...pointer(checkout))
      }
    }
    for (const git of shared) {
      for (const entry of directories(path.join(git, "worktrees"))) {
        const checkout = resolve(entry, read(path.join(entry, "gitdir"))?.trim())
        if (checkout && (strict || !removable(entry, roots))) pointers.push(...pointer(path.dirname(checkout)))
      }
    }
    const writable = (file: string) => roots.some((root) => Filesystem.contains(root, file))
    return { pointers: [...new Set(pointers)].filter(writable), shared: [...shared].filter(writable) }
  }

  /** Whether a git directory's entry for a linked worktree belongs to one inside
   * the project. A command may remove those, and `git worktree remove` cannot
   * delete what is protected. It can redirect one too, but it could as well
   * create a repository there. A worktree that is, or holds, a root stays guarded. */
  function removable(entry: string, roots: string[]) {
    const gitdir = read(path.join(entry, "gitdir"))?.trim()
    if (!gitdir) return false
    const checkout = path.dirname(path.resolve(entry, gitdir))
    // It may be gone already, with only the entry left to prune.
    const real = resolve(checkout, ".") ?? checkout
    return (
      roots.some((root) => Filesystem.contains(root, real)) && !roots.some((root) => Filesystem.contains(real, root))
    )
  }

  const pointer = (checkout: string) => {
    const file = path.join(checkout, ".git")
    return kind(file) === "file" ? [file] : []
  }

  const directories = (parent: string) =>
    kind(parent) === "directory"
      ? fs
          .readdirSync(parent, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(parent, entry.name))
      : []

  /** Submodule git directories, with their own submodules. The config names
   * them and is itself protected; the folders are searched for any it omits. */
  function submodules(git: string): string[] {
    const parent = path.join(git, "modules")
    const search = (directory: string): string[] =>
      directories(directory).flatMap((entry) => (isMetadata(entry) ? [entry] : search(entry)))
    const named = [...(read(path.join(git, "config")) ?? "").matchAll(/^\s*\[submodule\s+"((?:[^"\\]|\\.)+)"\]/gim)]
      .map((match) => path.resolve(parent, match[1].replace(/\\(.)/g, "$1")))
      .filter((entry) => entry !== parent && Filesystem.contains(parent, entry) && kind(entry) === "directory")
      .filter(canonical)
    return [...new Set([...named, ...search(parent)])].flatMap((entry) => [entry, ...submodules(entry)])
  }

  /** Every path to keep unwritable below canonical writable `roots`. Some may
   * not exist yet. With `strict`, that includes every linked worktree. */
  export function paths(roots: string[], strict = false): string[] {
    const found = repositories(roots, strict)
    return [
      ...found.pointers,
      ...found.shared.flatMap((shared) => [
        ...Object.keys(SETTINGS).map((name) => path.join(shared, name)),
        ...directories(path.join(shared, "worktrees"))
          .filter((entry) => strict || !removable(entry, roots))
          .flatMap((entry) => ["commondir", "gitdir", "config.worktree"].map((name) => path.join(entry, name))),
      ]),
    ]
  }

  /**
   * Whether writing `file`, a canonical path, would change one of those paths.
   * For the tools that write from this process, outside the sandbox. Any
   * repository above the file counts, a nested one included, and so does a
   * `.git` that does not exist yet.
   */
  export function protects(file: string) {
    const ancestors: string[] = []
    for (let at = path.dirname(file); ; at = path.dirname(at)) {
      ancestors.push(at)
      if (at === path.dirname(at)) break
    }
    // macOS and Windows open `.git/HOOKS` as `.git/hooks`.
    const fold = (value: string) => (process.platform === "linux" ? value : value.toLowerCase())
    const absent = [file, ...ancestors].filter(
      (item) => fold(path.basename(item)) === ".git" && kind(item) === "missing",
    )
    return [
      // Every ancestor counts as a root here, so none tells which worktree is the project's.
      ...paths(ancestors, true),
      ...absent.filter((item) => item === file),
      ...absent.flatMap((item) => Object.keys(SETTINGS).map((name) => path.join(item, name))),
    ].some((item) => Filesystem.contains(fold(item), fold(file)))
  }

  /**
   * Make the paths ready to be mounted over, and return those that can be. A
   * mount needs something to cover, so this creates each missing one in its
   * neutral form ({@link SETTINGS}). A symlink cannot be mounted over.
   *
   * {@link sweep} takes `commondir` away again: while it exists, `git rev-parse
   * --git-common-dir` prints an absolute path, which some tools read as "this
   * is a linked worktree". One left by a killed process goes with the next
   * sandbox in that repository. The other forms change nothing and stay.
   */
  export function prepare(files: string[]): string[] {
    // Every shared git directory has its hooks listed, and a worktree's entry
    // does not. Asking the list, not the disk, leaves a command no say in it.
    const shared = new Set(files.filter((file) => path.basename(file) === "hooks").map((file) => path.dirname(file)))
    return files.filter((file) => {
      const type = kind(file)
      if (!canonical(path.dirname(file))) throw new Error(`A git folder changed while a sandbox was starting: ${file}`)
      if (type === "other") {
        log.warn("cannot protect a git path that is a symlink or cannot be read", { path: file })
        return false
      }
      if (type === "missing") return create(file, shared)
      if (path.basename(file) !== "commondir" || read(file) !== SELF) return true
      try {
        hold(file)
        return true
      } catch (error) {
        // Another process swept it just now, or owns it.
        log.info("git placeholder changed owner", { path: file, error })
        return kind(file) !== "missing" || create(file, shared)
      }
    })
  }

  function create(file: string, shared: Set<string>) {
    const directory = path.dirname(file)
    const name = path.basename(file)
    if (name === "config.worktree") {
      // Git reads this one only where the shared config turns it on.
      const main = shared.has(directory) ? directory : path.dirname(path.dirname(directory))
      if (!/worktreeconfig/i.test(read(path.join(main, "config")) ?? "")) return false
    } else if (!shared.has(directory)) return false
    try {
      SETTINGS[name](file)
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ""
      if (code === "EEXIST") return true
      // Where this user cannot create it, a sandboxed command cannot either.
      // Any other failure would start the command without the protection.
      if (!["EACCES", "EPERM", "EROFS"].includes(code)) throw error
      log.warn("cannot protect a missing git path", { path: file, error })
      return false
    }
  }

  /** Restart the settle time, so another process does not remove it under a starting sandbox. */
  function hold(file: string) {
    const now = new Date()
    fs.utimesSync(file, now, now)
    placeholders.set(file, fs.statSync(file).mtimeMs)
  }

  /** Whether any sandbox, of this process or another, still has `file` mounted. */
  function mounted(file: string) {
    // mountinfo writes space, tab, newline and backslash as octal.
    const name = file.replace(/[ \t\n\\]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`)
    return fs.readdirSync("/proc").some((pid) => {
      if (!/^\d+$/.test(pid)) return false
      try {
        return fs.readFileSync(`/proc/${pid}/mountinfo`, "utf8").includes(` ${name} `)
      } catch {
        return false
      }
    })
  }

  /** Remove the `commondir` placeholders that no sandbox uses any more. When
   * this process is `exiting` it starts no more sandboxes, so it need not wait
   * for a file that no other process has marked since. */
  export function sweep(exiting = false) {
    for (const [file, marked] of [...placeholders]) {
      try {
        const stat = fs.statSync(file, { throwIfNoEntry: false })
        const settled = stat && (Date.now() - stat.mtimeMs >= SETTLE_MS || (exiting && stat.mtimeMs === marked))
        if (stat && !settled) continue
        if (stat && read(file) === SELF) {
          if (mounted(file)) continue
          fs.unlinkSync(file)
        }
        placeholders.delete(file)
      } catch (error) {
        log.warn("could not remove a git placeholder", { path: file, error })
        placeholders.delete(file)
      }
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  /** Sweep once the sandboxes that are starting or stopping now have settled. */
  export function release() {
    if (!placeholders.size) return
    clearTimeout(timer)
    timer = setTimeout(() => sweep(), SETTLE_MS + 200)
    timer.unref?.()
  }
}
