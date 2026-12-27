import { FileIdentity } from "./identity"
import { constants as FS } from "node:fs"
import fs, { type FileHandle } from "node:fs/promises"
import path from "node:path"
import { SafeDirectoryIO } from "./safe-directory-io"
import { Lock } from "@/util/lock"

/** Final-component symlink-safe file I/O for host broker operations. */
export namespace SafeFileIO {
  type TestHooks = {
    afterReadStat?: (target: string) => void | Promise<void>
    afterDirectoryVerify?: (target: string) => void | Promise<void>
    afterRenameVerify?: (source: string, target: string) => void | Promise<void>
    afterRenameMutation?: (source: string, target: string) => void | Promise<void>
    afterReplaceMutation?: (target: string, staged: string) => void | Promise<void>
  }

  const hooks = { value: undefined as TestHooks | undefined }

  /** Deterministic race barrier for the real handle-relative write path. */
  export function testing(input: TestHooks) {
    if (!process.env.OPENSCIENCE_TEST_HOME) throw new Error("SafeFileIO test hooks are disabled outside tests")
    const prior = hooks.value
    hooks.value = input
    return {
      [Symbol.dispose]() {
        if (hooks.value === input) hooks.value = prior
      },
    }
  }

  export class LimitError extends Error {
    constructor(
      readonly maxBytes: number,
      readonly size: number,
    ) {
      super(`File exceeds the ${maxBytes}-byte read limit`)
    }
  }

  export type Snapshot = {
    bytes: Buffer
    size: number
    dev: FileIdentity.Value
    ino: FileIdentity.Value
    mode: number
    mtimeMs: number
  }

  export type Entry = SafeDirectoryIO.Entry

  export type Range = {
    start: number
    end: number
  }

  export type Source = Omit<Snapshot, "bytes"> & {
    stream(range?: Range): ReadableStream<Uint8Array>
    close(): Promise<void>
  }

  type Options = {
    maxBytes?: number
    prefixBytes?: number
  }

  type OpenOptions = {
    maxBytes?: number
    during?: <T>(action: () => Promise<T>) => Promise<T>
    onClose?: () => void
  }

  async function bounded(handle: FileHandle, size: number, position = 0) {
    const bytes = Buffer.allocUnsafe(size)
    const read = { offset: 0 }
    while (read.offset < size) {
      const result = await handle.read(bytes, read.offset, size - read.offset, position + read.offset)
      if (!result.bytesRead) break
      read.offset += result.bytesRead
    }
    return bytes.subarray(0, read.offset)
  }

  async function opened(filepath: string, options?: Options) {
    const expected = path.resolve(filepath)
    const canonical = await fs.realpath(filepath)
    if (canonical !== expected) throw new Error(`Refusing to follow an indirect symbolic link: ${filepath}`)
    const requested = await FileIdentity.lstat(filepath)
    if (requested.isSymbolicLink()) throw new Error(`Refusing to follow a symbolic link: ${filepath}`)
    if (!requested.isFile()) throw new Error(`Only regular files can be accessed: ${filepath}`)
    await hooks.value?.afterReadStat?.(filepath)
    // A pipe can replace a regular file after lstat. Nonblocking open lets the
    // handle identity/type checks reject it without waiting for a writer.
    const handle = await fs.open(filepath, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK)
    try {
      const before = await FileIdentity.stat(handle)
      const current = await FileIdentity.lstat(filepath)
      const confirmed = await fs.realpath(filepath)
      if (!before.isFile()) throw new Error(`Only regular files can be accessed: ${filepath}`)
      if (
        !FileIdentity.same(requested, before) ||
        current.isSymbolicLink() ||
        !FileIdentity.same(current, before) ||
        confirmed !== expected
      ) {
        throw new Error(`Refusing to access ${filepath}: the file identity changed during access`)
      }
      await SafeDirectoryIO.confirm(expected, before)
      if (options?.maxBytes !== undefined && before.size > options.maxBytes) {
        throw new LimitError(options.maxBytes, before.size)
      }
      return { handle, before }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  async function stable(filepath: string, handle: FileHandle, before: FileIdentity.Stat) {
    const [after, current, canonical] = await Promise.all([
      FileIdentity.stat(handle),
      FileIdentity.lstat(filepath),
      fs.realpath(filepath),
    ])
    if (
      !FileIdentity.same(before, after) ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      current.isSymbolicLink() ||
      !FileIdentity.same(current, after) ||
      canonical !== path.resolve(filepath)
    ) {
      throw new Error(`Refusing to read ${filepath}: the file changed during access`)
    }
    return after
  }

  export async function read(filepath: string, options?: Options): Promise<Snapshot> {
    const file = await opened(filepath, options)
    try {
      const length = Math.min(file.before.size, options?.prefixBytes ?? file.before.size)
      const bytes = await bounded(file.handle, length)
      const after = await stable(filepath, file.handle, file.before)
      if (bytes.byteLength !== length) {
        throw new Error(`Refusing to read ${filepath}: the file changed during access`)
      }
      return {
        bytes,
        size: after.size,
        dev: after.dev,
        ino: after.ino,
        mode: after.mode & 0o777,
        mtimeMs: after.mtimeMs,
      }
    } finally {
      await file.handle.close()
    }
  }

  export async function open(filepath: string, options?: OpenOptions): Promise<Source> {
    const file = await opened(filepath, options)
    const state = { started: false, closed: false }
    const close = async () => {
      if (state.closed) return
      state.closed = true
      try {
        await file.handle.close()
      } finally {
        options?.onClose?.()
      }
    }
    return {
      size: file.before.size,
      dev: file.before.dev,
      ino: file.before.ino,
      mode: file.before.mode & 0o777,
      mtimeMs: file.before.mtimeMs,
      close,
      stream(input) {
        if (state.started) throw new Error(`A safe file stream can only be consumed once: ${filepath}`)
        if (state.closed) throw new Error(`The safe file stream is already closed: ${filepath}`)
        const range = input ?? { start: 0, end: Math.max(0, file.before.size - 1) }
        if (
          !Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < 0 ||
          range.end < range.start ||
          (file.before.size > 0 && range.end >= file.before.size) ||
          (file.before.size === 0 && (range.start !== 0 || range.end !== 0))
        ) {
          throw new RangeError(`Invalid byte range ${range.start}-${range.end} for ${file.before.size}-byte file`)
        }
        state.started = true
        const cursor = { offset: range.start }
        const finish = async () => {
          try {
            await stable(filepath, file.handle, file.before)
          } finally {
            await close()
          }
        }
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const read = async () => {
                if (file.before.size === 0 || cursor.offset > range.end) {
                  await finish()
                  controller.close()
                  return
                }
                const length = Math.min(64 * 1024, range.end - cursor.offset + 1)
                const chunk = Buffer.allocUnsafe(length)
                const result = await file.handle.read(chunk, 0, length, cursor.offset)
                if (!result.bytesRead) throw new Error(`Refusing to read ${filepath}: the file changed during access`)
                cursor.offset += result.bytesRead
                controller.enqueue(chunk.subarray(0, result.bytesRead))
                if (cursor.offset <= range.end) return
                await finish()
                controller.close()
              }
              if (options?.during) await options.during(read)
              else await read()
            } catch (error) {
              await close().catch(() => undefined)
              controller.error(error)
            }
          },
          async cancel() {
            await finish()
          },
        })
      },
    }
  }

  export async function optional(filepath: string, options?: Options) {
    return read(filepath, options).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
  }

  export async function absent(filepath: string) {
    const exists = await FileIdentity.lstat(filepath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false
        throw error
      },
    )
    if (exists) throw new Error(`Refusing to overwrite an unapproved file: ${filepath}`)
  }

  export async function assert(filepath: string, approved: Snapshot) {
    const current = await read(filepath, { maxBytes: approved.bytes.byteLength }).catch((error: unknown) => {
      if (error instanceof LimitError) throw new Error(`Refusing to write ${filepath}: the file changed after approval`)
      throw error
    })
    if (!FileIdentity.same(current, approved)) {
      throw new Error(`Refusing to write ${filepath}: the file identity changed after approval`)
    }
    if (!current.bytes.equals(approved.bytes)) {
      throw new Error(`Refusing to write ${filepath}: the file changed after approval`)
    }
  }

  export async function write(filepath: string, content: string | Uint8Array, approved?: Snapshot) {
    if (!approved) {
      await absent(filepath)
      await SafeDirectoryIO.write(filepath, content, {
        mode: 0o644,
        afterVerify: hooks.value?.afterDirectoryVerify,
      })
      return
    }

    await assert(filepath, approved)
    await SafeDirectoryIO.write(filepath, content, {
      mode: approved.mode,
      approved,
      afterVerify: hooks.value?.afterDirectoryVerify,
      afterReplaceMutation: hooks.value?.afterReplaceMutation,
    })
  }

  /** Write a file whole, whether or not it exists. Unlike `write`, this does
   * not compare what it replaces with an approved version. */
  export function replace(
    filepath: string,
    content: string | Uint8Array | AsyncIterable<Uint8Array>,
    options: { mode?: number } = {},
  ) {
    return SafeDirectoryIO.put(filepath, content, { ...options, afterVerify: hooks.value?.afterDirectoryVerify })
  }

  /** Write a file that the app owns, whatever it held before. A link anywhere on
   * the path is refused. Writers in this process take turns; against another
   * process, try again. The last one wins. */
  export async function put(filepath: string, content: string | Uint8Array): Promise<void> {
    using _ = await Lock.write(`safe-put:${path.resolve(filepath)}`)
    const bytes = typeof content === "string" ? Buffer.from(content) : content
    const once = async () => {
      const approved = await optional(filepath)
      if (!approved?.bytes.equals(bytes)) await write(filepath, content, approved)
    }
    const attempt = (left: number): Promise<void> =>
      once().catch(async (error) => {
        if (left <= 1) throw error
        await Bun.sleep(Math.random() * 5)
        return attempt(left - 1)
      })
    await attempt(5)
  }

  export function ensureDirectory(target: string) {
    return SafeDirectoryIO.ensureDirectory(target)
  }

  export function inspect(filepath: string) {
    return SafeDirectoryIO.inspect(filepath)
  }

  export function rename(source: string, target: string, expected: Entry) {
    return SafeDirectoryIO.moveNoReplace(source, target, expected, {
      afterVerify: hooks.value?.afterRenameVerify,
      afterMutation: hooks.value?.afterRenameMutation,
    })
  }
}
