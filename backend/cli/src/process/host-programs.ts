import { existsSync, readlinkSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Filesystem } from "@/util/filesystem"

/**
 * Which programs OpenScience may start itself, outside the sandbox.
 *
 * A sandboxed command can write in the project. When the user starts
 * OpenScience with the project's `.venv` active, `.venv/bin` is first on PATH,
 * so a planted `git` there would run with all of the user's rights. PATH of this
 * process therefore loses the folders that commands can write in; what runs for
 * the user or the agent gets the original one back through `environment`.
 *
 * `Bun.which(name)` and `Bun.spawn` without `env` keep the PATH this process
 * started with. For a program that runs here, use `which` below and pass `env`.
 */
export namespace HostPrograms {
  const state = { original: process.env.PATH ?? "", clean: undefined as string | undefined, roots: new Set<string>() }

  const attempt = <T>(read: () => T) => {
    try {
      return read()
    } catch {
      return undefined
    }
  }
  const real = (value: string) => attempt(() => realpathSync.native(value)) ?? path.resolve(value)

  /** Whether a command can change where `value` leads: it, a folder above it or
   * any link on the way is in a folder that commands can write in. The real
   * spelling counts as well: on macOS, `/Users/Me` and `/users/me` are one folder. */
  function writable(value: string) {
    if (!path.isAbsolute(value)) return true
    const within = (at: string) => [...state.roots].some((root) => Filesystem.contains(root, at))
    const split = (at: string) => at.split(path.sep).filter((part) => part && part !== ".")
    const step = (at: string, rest: string[], links: number): boolean => {
      if (within(at) || within(real(at)) || links > 40) return true
      const [next, ...after] = rest
      if (next === undefined) return false
      if (next === "..") return step(path.dirname(at), after, links)
      const entry = path.join(at, next)
      const target = attempt(() => readlinkSync(entry))
      if (target === undefined) return step(entry, after, links)
      return step(path.isAbsolute(target) ? path.parse(target).root : at, [...split(target), ...after], links + 1)
    }
    return step(path.parse(value).root, split(value), 0)
  }

  /** Programs that this process starts by name. */
  const NAMES = [
    "git",
    "gh",
    "python3",
    "tar",
    "unzip",
    "curl",
    "bash",
    "sh",
    "less",
    "npm",
    "go",
    "gem",
    "dotnet",
    "mix",
  ]

  /** A safe folder can hold a link into the project. A start by name follows it,
   * so the folder that would answer for such a name goes as well. */
  function answering(directories: string[]): string[] {
    const bad = NAMES.map((name) => Bun.which(name, { PATH: directories.join(path.delimiter) }))
      .filter((file): file is string => !!file && writable(file))
      .map((file) => path.dirname(file))
    if (!bad.length) return directories
    const kept = directories.filter((directory) => !bad.includes(path.resolve(directory)))
    return kept.length === directories.length ? [] : answering(kept)
  }

  /** Commands may write in these folders from now on. */
  export function exclude(...folders: string[]) {
    // Windows has no sandbox to leave.
    if (process.platform === "win32") return
    const home = real(os.homedir())
    const added = folders
      .flatMap((folder) => [path.resolve(folder), real(folder)])
      // With the home folder as the project, commands can change the user's shell
      // settings too. Taking every tool installed there away would protect nothing.
      .filter((folder) => !Filesystem.contains(folder, home) && !state.roots.has(folder))
    const current = process.env.PATH ?? ""
    if (!added.length && current === state.clean) return
    added.forEach((folder) => state.roots.add(folder))
    if (current !== state.clean) state.original = current
    const safe = state.original.split(path.delimiter).filter((directory) => !writable(directory))
    state.clean = answering(safe).join(path.delimiter)
    process.env.PATH = state.clean
  }

  /** The folder this process starts in, and the checkout around it. Before any
   * project is open: storage and account setup can already run git. */
  export function start(directory = process.cwd()) {
    const parents = [directory]
    while (path.dirname(parents.at(-1)!) !== parents.at(-1)) parents.push(path.dirname(parents.at(-1)!))
    const checkout = parents.find((parent) => existsSync(path.join(parent, ".git")))
    exclude(directory, ...(checkout ? [checkout] : []))
  }

  /** The PATH the user gave this process. */
  export function userPath() {
    return process.env.PATH === state.clean ? state.original : (process.env.PATH ?? "")
  }

  /** `env` for a process that runs for the user or the agent. */
  export function environment<T extends NodeJS.ProcessEnv>(env: T): T {
    return state.clean !== undefined && env.PATH === state.clean ? { ...env, PATH: state.original } : env
  }

  /** The program to start outside the sandbox: never one that commands can
   * replace, also when a safe folder holds a link to it. `extra` folders come last. */
  export function which(name: string, extra: string[] = []) {
    for (const directory of [...(process.env.PATH ?? "").split(path.delimiter), ...extra]) {
      const file = directory ? Bun.which(name, { PATH: directory }) : null
      if (file && trusted(file)) return file
    }
    return null
  }

  /** Whether the program at `file` may run outside the sandbox. */
  export function trusted(file: string) {
    return !writable(file)
  }

  /** Tests only. */
  export function reset() {
    process.env.PATH = userPath()
    state.clean = undefined
    state.roots.clear()
  }
}
