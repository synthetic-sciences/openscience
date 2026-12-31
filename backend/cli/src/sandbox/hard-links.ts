import fs from "node:fs"
import path from "node:path"
import { dlopen, FFIType } from "bun:ffi"

/**
 * The other names of hidden files on Windows.
 *
 * NTFS can give one file several names (hard links), and MXC closes a name, not
 * the file. So each other name of a hidden file must be hidden too. A sandboxed
 * command cannot make such a name; this finds those that were there before.
 */
export namespace HardLinks {
  /** How many entries of the hidden folders are looked at for one command. */
  export const LIMIT = 2_000

  const native = () =>
    dlopen("kernel32.dll", {
      FindFirstFileNameW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i64_fast,
      },
      FindNextFileNameW: { args: [FFIType.i64_fast, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      FindClose: { args: [FFIType.i64_fast], returns: FFIType.i32 },
    }).symbols
  const state: { library?: ReturnType<typeof native> } = {}

  /** All names of a file, its own included. */
  function names(file: string): string[] {
    const library = (state.library ??= native())
    const text = Buffer.alloc(65_536)
    const length = Buffer.alloc(4)
    const read = () => text.toString("utf16le").split("\0", 1)[0]!
    const reset = () => length.writeUInt32LE(text.length / 2)
    reset()
    const target = Buffer.from(`${path.toNamespacedPath(file)}\0`, "utf16le")
    const handle = library.FindFirstFileNameW(target, 0, length, text)
    if (Number(handle) === -1) {
      if (!fs.existsSync(file)) return []
      throw new Error(`cannot find the other names of the hidden file ${file}`)
    }
    // Windows gives the names without their drive.
    const root = path.parse(file).root
    const result: string[] = []
    try {
      do {
        result.push(path.join(root, read()))
        reset()
      } while (library.FindNextFileNameW(handle, length, text))
    } finally {
      library.FindClose(handle)
    }
    return result
  }

  /** Undefined when nothing is there, or when the user cannot look at it: a
   * command has no more rights than the user. */
  function look(file: string) {
    try {
      return fs.lstatSync(file)
    } catch {
      return
    }
  }

  export const folder = (file: string) => look(file)?.isDirectory() === true

  /** The other names of these files, and of the files in these folders. */
  export function others(hidden: string[]): string[] {
    const found = new Set<string>()
    const queue = [...hidden]
    for (let index = 0; index < queue.length && index < hidden.length + LIMIT; index++) {
      const file = queue[index]!
      const info = look(file)
      if (info?.isDirectory()) {
        try {
          for (const name of fs.readdirSync(file)) queue.push(path.join(file, name))
        } catch {
          // The user cannot read this folder, so a command cannot either.
        }
        continue
      }
      if (!info?.isFile() || info.nlink < 2) continue
      for (const name of names(file)) if (name.toLowerCase() !== file.toLowerCase()) found.add(name)
    }
    return [...found]
  }
}
