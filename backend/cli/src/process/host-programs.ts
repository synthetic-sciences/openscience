import { existsSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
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
  const windows = process.platform === "win32"
  /** With this variable, cmd.exe does not look for a program in the current folder. */
  const NO_CURRENT_FOLDER = "NoDefaultCurrentDirectoryInExePath"
  const strict = process.env[NO_CURRENT_FOLDER] !== undefined

  const attempt = <T>(read: () => T) => {
    try {
      return read()
    } catch {
      return undefined
    }
  }
  const real = (value: string) => attempt(() => realpathSync.native(value)) ?? path.resolve(value)
  /** Whether commands can write at `value`, by its name or by where it really is. */
  const open = (value: string) =>
    [...new Set([value, real(value)])].some((at) => [...state.roots].some((root) => Filesystem.contains(root, at)))
  /** The answers of `open` during one check of PATH, whose folders share the folders above them. */
  let known: Map<string, boolean> | undefined

  /** Whether a command can change where `value` leads: it, a folder above it or
   * any link on the way is in a folder that commands can write in. The real
   * spelling counts as well: on macOS, `/Users/Me` and `/users/me` are one folder. */
  export function writable(value: string) {
    if (!path.isAbsolute(value)) return true
    const within = (at: string) => {
      const found = known?.get(at) ?? open(at)
      known?.set(at, found)
      return found
    }
    // Without the root: on Windows that is a part such as `C:`.
    const split = (at: string) =>
      at
        .slice(path.parse(at).root.length)
        .split(windows ? /[\\/]/ : path.sep)
        .filter((part) => part && part !== ".")
    const step = (at: string, rest: string[], links: number): boolean => {
      if (within(at) || links > 40) return true
      const [next, ...after] = rest
      if (next === undefined) return false
      if (next === "..") return step(path.dirname(at), after, links)
      const entry = path.join(at, next)
      const target = attempt(() => readlinkSync(entry))
      if (target === undefined) return step(entry, after, links)
      return step(
        path.isAbsolute(target) ? path.parse(path.resolve(at, target)).root : at,
        [...split(target), ...after],
        links + 1,
      )
    }
    return step(path.parse(value).root, split(value), 0)
  }

  /** Programs that this process starts by name, and those that their scripts need. */
  const NAMES =
    "git gh python3 node npm pnpm yarn bun env bash sh less tar unzip curl chmod ps realpath go gem dotnet mix open xdg-open".split(
      " ",
    )

  const EXTENSIONS = windows ? [".exe", ".cmd", ".bat"] : [""]

  /** A safe folder can hold a link into the project, also one that leads to
   * nothing yet. A start by name would follow it, so the folder goes as well. */
  function leading(directory: string) {
    // Windows is slow to answer for a file that does not exist, so ask once what is there.
    const listed = windows ? attempt(() => readdirSync(directory)) : undefined
    const present = listed && new Set(listed.map((name) => name.toLowerCase()))
    return NAMES.some((name) => {
      // Not path.join: it removes `..` as text, and the system follows links first.
      const entries = EXTENSIONS.filter((extension) => !present || present.has(name + extension)).map(
        (extension) => directory + path.sep + name + extension,
      )
      return entries.some((entry) => attempt(() => readlinkSync(entry)) !== undefined && writable(entry))
    })
  }

  /** Commands may write in these folders from now on. */
  export function exclude(...folders: string[]) {
    const home = real(os.homedir())
    // A shortcut can start OpenScience in System32, where no command can write.
    const system = windows ? real(process.env.SystemRoot ?? "C:\\Windows") : undefined
    const added = folders
      .flatMap((folder) => [path.resolve(folder), real(folder)])
      // With the home folder as the project, commands can change the user's shell
      // settings too. Taking every tool installed there away would protect nothing.
      .filter((folder) => !Filesystem.contains(folder, home) && !state.roots.has(folder))
      .filter((folder) => !system || !Filesystem.contains(system, folder))
    const current = process.env.PATH ?? ""
    if (!added.length && current === state.clean) return
    added.forEach((folder) => state.roots.add(folder))
    if (current !== state.clean) state.original = current
    known = new Map()
    try {
      state.clean = state.original
        .split(path.delimiter)
        .filter((directory) => !writable(directory) && !leading(directory))
        .join(path.delimiter)
    } finally {
      known = undefined
    }
    process.env.PATH = state.clean
  }

  /** The folder this process starts in, and the checkout around it. Before any
   * project is open: storage and account setup can already run git. */
  export function start(directory = process.cwd()) {
    if (windows) process.env[NO_CURRENT_FOLDER] = "1"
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
    // A copy of the environment has the name as Windows gives it, often `Path`.
    const name = windows ? Object.keys(env).find((key) => key.toUpperCase() === "PATH") : "PATH"
    if (!name || state.clean === undefined || env[name] !== state.clean) return env
    const result = { ...env, [name]: state.original }
    if (windows && !strict) delete result[NO_CURRENT_FOLDER]
    return result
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

  /** The folders of these PATHs that no command can change, for a sandboxed
   * command that carries a login. */
  export function fixedPath(...paths: (string | undefined)[]) {
    const folders = paths.flatMap((value) => value?.split(path.delimiter) ?? []).filter(Boolean)
    return [...new Set(folders)].filter((folder) => !writable(folder) && !leading(folder)).join(path.delimiter)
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
