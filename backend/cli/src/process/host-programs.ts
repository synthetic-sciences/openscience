import { existsSync, realpathSync } from "node:fs"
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

  const real = (value: string) => {
    try {
      return realpathSync.native(value)
    } catch {
      return path.resolve(value)
    }
  }

  function writable(directory: string) {
    if (!path.isAbsolute(directory)) return true
    const spellings = [directory, real(directory)]
    return [...state.roots].some((root) => spellings.some((value) => Filesystem.contains(root, value)))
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
    state.clean = state.original
      .split(path.delimiter)
      .filter((directory) => !writable(directory))
      .join(path.delimiter)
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
    return !writable(path.dirname(file)) && !writable(path.dirname(real(file)))
  }

  /** Tests only. */
  export function reset() {
    process.env.PATH = userPath()
    state.clean = undefined
    state.roots.clear()
  }
}
