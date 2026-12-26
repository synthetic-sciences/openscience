import fs from "node:fs/promises"
import path from "node:path"
import { SafeDirectoryIO } from "../file/safe-directory-io"
import { SafeFileIO } from "../file/safe-io"
import { Filesystem } from "../util/filesystem"
import { RunPaths } from "./run-paths"

/**
 * The rules of `RunPaths` for a file that OpenScience reads or writes itself,
 * at a path the agent can choose or replace with a symlink.
 *
 * A command that still runs can swap a folder for a link after any check of
 * its name. So these functions do not check a path and let the caller open it:
 * they resolve it, apply the rules, and then reach the file without following
 * a link. Without such rules they do what the plain file calls do.
 */
export namespace HostPath {
  export interface Source {
    size: number
    /** The MIME type of the file name. */
    type: string
    mtimeMs: number
    /** Call this once. The file is closed at the end of the stream. */
    stream(): ReadableStream<Uint8Array>
    close(): Promise<void>
  }

  /** The real path behind `target`, when this run allows `access` to it. For a
   * refusal before work starts; to read or write, use the functions below. */
  export async function allow(target: string, access: "read" | "write") {
    if (!RunPaths.active()) return target
    const resolved = await Filesystem.canonical(target)
    // Its rule is unknown, and a write would create the file it points to.
    if (!resolved) throw new Error(`${target} cannot be used: it leads through a broken symbolic link.`)
    RunPaths.assert(resolved, access)
    return resolved
  }

  /** `allow`, for a path that must also stay in the folder `within`. That is a
   * real path the caller recorded, not looked up again: a command can swap
   * that folder too, and a place outside the project may have no rule. */
  async function resolve(target: string, access: "read" | "write", within?: string) {
    const resolved = await allow(target, access)
    if (within !== undefined && !Filesystem.contains(within, resolved)) {
      throw new Error(`${target} cannot be used: it now leads outside ${within}.`)
    }
    return resolved
  }

  /** Whether `target` is, or leads to, a path that this run hides. */
  export async function hidden(target: string) {
    if (!RunPaths.active()) return false
    const resolved = await Filesystem.canonical(target)
    return resolved !== undefined && RunPaths.refuses(resolved, "read") !== undefined
  }

  /** Whether this run may read the file at `target`. One that cannot be
   * resolved, for example below a folder that a command closed, may not. */
  export async function visible(target: string) {
    if (!RunPaths.active()) return true
    const resolved = await fs.realpath(target).catch(() => undefined)
    return resolved !== undefined && !RunPaths.refuses(resolved, "read")
  }

  /** Open a file of any size to read it once. With rules, `within` is the real
   * folder it must be in. */
  export async function open(target: string, options: { within?: string } = {}): Promise<Source> {
    const file = Bun.file(target)
    if (!RunPaths.active()) {
      const info = await fs.stat(target)
      return {
        size: info.size,
        type: file.type,
        mtimeMs: info.mtimeMs,
        stream: () => file.stream(),
        close: async () => {},
      }
    }
    const source = await SafeFileIO.open(await resolve(target, "read", options.within))
    return {
      size: source.size,
      type: file.type,
      mtimeMs: source.mtimeMs,
      stream: () => source.stream(),
      close: source.close,
    }
  }

  export async function read(target: string, options: { maxBytes?: number } = {}): Promise<Buffer> {
    if (!RunPaths.active()) return fs.readFile(target)
    return (await SafeFileIO.read(await allow(target, "read"), options)).bytes
  }

  export async function text(target: string, options: { maxBytes?: number } = {}) {
    if (!RunPaths.active()) return Bun.file(target).text()
    return new TextDecoder().decode(await read(target, options))
  }

  /** With rules, the file appears whole and its missing folders are made. */
  export async function write(target: string, content: string | Uint8Array, options: { mode?: number } = {}) {
    if (!RunPaths.active()) return fs.writeFile(target, content, options)
    await SafeFileIO.replace(await allow(target, "write"), content, options)
  }

  export async function directory(target: string, options: { mode?: number } = {}) {
    if (RunPaths.active()) return SafeDirectoryIO.ensureDirectory(await allow(target, "write"), options.mode)
    await fs.mkdir(target, { recursive: true, ...options })
  }

  /** Write a file that OpenScience owns, at a path that has no links. The rules
   * are checked first. A link put there since then is refused, rules or not. */
  export async function put(target: string, content: string | Uint8Array) {
    await allow(target, "write")
    await SafeFileIO.put(target, content)
  }

  /** The folder for such files. */
  export async function ensure(target: string) {
    await allow(target, "write")
    await SafeFileIO.ensureDirectory(target)
  }

  export async function remove(target: string) {
    if (!RunPaths.active()) return fs.unlink(target)
    await SafeDirectoryIO.unlinkFile(await allow(target, "write"))
  }

  /** Copy a file the agent can swap to a folder only OpenScience uses. */
  export async function copyOut(source: string, destination: string) {
    if (!RunPaths.active()) return fs.copyFile(source, destination)
    await fs.writeFile(destination, (await open(source)).stream())
  }

  /** Copy a file to a place the agent can swap. With rules, `within` is the
   * real folder it must land in. */
  export async function copyIn(source: string, target: string, options: { within?: string } = {}) {
    if (!RunPaths.active()) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      return fs.copyFile(source, target)
    }
    const resolved = await resolve(target, "write", options.within)
    await SafeFileIO.replace(resolved, Bun.file(source).stream())
  }
}
