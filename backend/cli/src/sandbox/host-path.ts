import { constants as FS } from "node:fs"
import fs from "node:fs/promises"
import { Filesystem } from "../util/filesystem"
import { RunPaths } from "./run-paths"

/**
 * The rules of `RunPaths` for a file that OpenScience reads or writes itself,
 * at a path the agent can choose or replace with a symlink. Without such rules
 * every function here leaves the path as it is.
 */
export namespace HostPath {
  /** The real path behind `target`, when this run allows `access` to it. Use
   * the returned path, so a symlink changed after the check is not followed. */
  export async function allow(target: string, access: "read" | "write") {
    if (!RunPaths.active()) return target
    const resolved = await Filesystem.canonical(target)
    // Its rule is unknown, and a write would create the file it points to.
    if (!resolved) throw new Error(`${target} cannot be used: it leads through a broken symbolic link.`)
    RunPaths.assert(resolved, access)
    return resolved
  }

  /** Whether `target` is, or leads to, a path that this run hides. */
  export async function hidden(target: string) {
    if (!RunPaths.active()) return false
    const resolved = await Filesystem.canonical(target)
    return resolved !== undefined && RunPaths.refuses(resolved, "read") !== undefined
  }

  export async function write(target: string, content: string) {
    if (!RunPaths.active()) return fs.writeFile(target, content)
    const flag = FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | (FS.O_NOFOLLOW ?? 0)
    return fs.writeFile(await allow(target, "write"), content, { flag })
  }
}
