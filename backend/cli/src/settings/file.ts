import path from "path"
import fs from "fs/promises"
import { randomUUID } from "node:crypto"
import { Lock } from "../util/lock"
import { DataRootBarrier } from "@/global/data-root-barrier"
import { FileLease } from "@/util/file-lease"

// Durable, serialized writes for a versioned settings file that is an
// enforcement input (Network, Browser). One place for the lock ordering and the
// atomic publication, so a fix to either lands for every store.
export namespace SettingsFile {
  export interface Spec {
    /** The JSON file, inside the relocatable data root. */
    file: string
    /** Process-local lock name. */
    lock: string
    /** Cross-process lease path. Keep it outside the relocatable data root:
     * holding an in-root FileLease operation and then entering the barrier
     * again to publish can deadlock with a relocation intent that lands
     * between those two steps. */
    lease: string
    /** Written as the file's top-level `version`. */
    version: number
  }

  export function define(spec: Spec) {
    return {
      /** Run a read-modify-write under the data-root barrier, then the
       * process-local lock, then the cross-process lease, in that order. */
      async mutation<T>(action: () => Promise<T>): Promise<T> {
        return DataRootBarrier.during(spec.file, async () => {
          using _ = await Lock.write(spec.lock)
          await using lease = await FileLease.acquire(spec.lease)
          return await lease.during(action)
        })
      },

      /** Publish `{ version, ...state }` atomically with mode 0o600: readers
       * see the complete old or new file, never a partial write. */
      async persist<T extends object>(state: T): Promise<T> {
        await using operation = await DataRootBarrier.enter(spec.file)
        await fs.mkdir(path.dirname(spec.file), { recursive: true })
        const temporary = `${spec.file}.${process.pid}.${randomUUID()}.tmp`
        try {
          const handle = await fs.open(temporary, "wx", 0o600)
          await handle
            .writeFile(JSON.stringify({ version: spec.version, ...state }, null, 2), "utf8")
            .then(() => handle.sync())
            .finally(() => handle.close())
          await fs.rename(temporary, spec.file)
          // The file sync makes its contents durable; syncing the parent also
          // makes the rename durable where the platform supports directory fsync.
          const directory = await fs.open(path.dirname(spec.file), "r").catch(() => undefined)
          await directory?.sync().catch(() => undefined)
          await directory?.close().catch(() => undefined)
          return state
        } catch (error) {
          await fs.rm(temporary, { force: true }).catch(() => undefined)
          throw error
        }
      },
    }
  }
}
