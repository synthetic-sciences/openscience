import { $ } from "@/process/host-shell"
import fs from "fs/promises"
import { constants } from "fs"
import os from "os"
import path from "path"

/**
 * The app's own changes to a repository's config, such as its remote.
 *
 * Git saves config by renaming a new file over the old one. On Linux that takes
 * the read-only mount off the file in every sandbox that is already running, so
 * a notebook kernel could then write it (see GitGuard). Here git edits a copy
 * outside the repository, and the result goes into the existing file.
 */
export namespace GitConfig {
  /** Set each key of the config at `file`, a canonical path. Like `git config`,
   * this fails for a key that has several values. */
  export async function set(file: string, values: Record<string, string>) {
    // Git's own lock, so a `git config` running now is not overwritten.
    const lock = `${file}.lock`
    const held = await fs.open(lock, "wx").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error(`Git config is locked by another process: ${lock}`)
      throw error
    })
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-git-config-")).catch(async (error) => {
      await held.close()
      await fs.rm(lock, { force: true })
      throw error
    })
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile()) throw new Error(`Git config is not a regular file: ${file}`)
      // Git replaces a read-only config, so its mode does not refuse a change.
      const locked = !(stat.mode & 0o200)
      if (locked) await fs.chmod(file, stat.mode | 0o200)
      await using handle = await fs
        .open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0))
        .finally(() => (locked ? fs.chmod(file, stat.mode) : undefined))
      const copy = path.join(temporary, "config")
      await fs.writeFile(copy, await handle.readFile(), { mode: 0o600 })
      for (const [key, value] of Object.entries(values))
        await $`git config --file ${copy} ${key} ${value}`
          .cwd(temporary)
          .quiet()
          .catch((error) => {
            throw new Error(error.stderr?.toString().trim() || `Git could not set ${key}`)
          })
      const bytes = await fs.readFile(copy)
      await handle.write(bytes, 0, bytes.length, 0)
      await handle.truncate(bytes.length)
      await handle.sync()
    } finally {
      await held.close()
      await fs.rm(lock, { force: true })
      await fs.rm(temporary, { recursive: true, force: true })
    }
  }
}
