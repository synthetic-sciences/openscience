import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import z from "zod"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { File } from "@/file"
import { FileWatcher } from "@/file/watcher"
import { Instance } from "@/project/instance"

/**
 * Attributes saves of notebook-like files to the person, the agent, or something
 * outside OpenScience. Every save, ours included, also reaches the file watcher,
 * so the hash of what OpenScience last wrote tells the two apart.
 */
export namespace NotebookSaves {
  const EXTENSIONS = new Set([".ipynb", ".qmd", ".rmd"])

  export const Event = {
    Changed: BusEvent.define(
      "notebook.saved",
      z.object({
        file: z.string(),
        actor: z.enum(["person", "agent", "outside"]),
        sessionID: z.string().optional(),
      }),
    ),
  }

  export function tracked(file: string) {
    return EXTENSIONS.has(path.extname(file).toLowerCase())
  }

  function digest(bytes: Uint8Array | string) {
    return crypto.createHash("sha256").update(bytes).digest("hex")
  }

  async function hash(file: string) {
    const bytes = await fs.readFile(file).catch(() => undefined)
    return bytes ? digest(bytes) : undefined
  }

  /**
   * The key for a path: the real directory plus the file name, so a symlinked
   * folder, or a watcher that reports real paths, still matches. The file itself
   * may not exist yet, so the nearest existing ancestor is resolved.
   */
  export async function normalize(file: string) {
    const full = path.resolve(file)
    const rest: string[] = [path.basename(full)]
    let dir = path.dirname(full)
    for (;;) {
      const real = await fs.realpath(dir).catch(() => undefined)
      if (real) return path.join(real, ...rest)
      const parent = path.dirname(dir)
      if (parent === dir) return full
      rest.unshift(path.basename(dir))
      dir = parent
    }
  }

  const state = Instance.state(
    async () => {
      // Key -> hash of the content OpenScience last wrote (or is about to).
      const written = new Map<string, string>()
      const unsubscribe = [
        Bus.subscribe(File.Event.Edited, async (evt) => {
          const { file, actor, sessionID } = evt.properties
          if (!tracked(file) || !actor) return
          await Bus.publish(Event.Changed, { file, actor, sessionID })
        }),
        Bus.subscribe(FileWatcher.Event.Updated, async (evt) => {
          const { file, event } = evt.properties
          if (!tracked(file)) return
          const key = await normalize(file)
          if (event === "unlink") {
            written.delete(key)
            return
          }
          const current = await hash(file)
          if (!current || current === written.get(key)) return
          written.set(key, current)
          await Bus.publish(Event.Changed, { file, actor: "outside" })
        }),
      ]
      return { written, unsubscribe }
    },
    async (current) => {
      for (const stop of current.unsubscribe) stop()
    },
  )

  /**
   * Records the exact bytes OpenScience is about to write, before the write. The
   * watcher's event for our own save can arrive before our save is announced, and
   * nothing here re-reads the disk afterwards.
   */
  export async function expect(file: string, content: Uint8Array | string) {
    if (!tracked(file)) return
    const current = await state()
    current.written.set(await normalize(file), digest(content))
  }

  /** Carries the stored hash to a renamed file, taking the file's own bytes if none was stored. */
  export async function moved(from: string, to: string) {
    if (!tracked(from) && !tracked(to)) return
    const current = await state()
    const source = await normalize(from)
    const stored = current.written.get(source) ?? (await hash(from))
    current.written.delete(source)
    if (stored && tracked(to)) current.written.set(await normalize(to), stored)
  }

  /** Starts attributing saves for the current instance. */
  export function subscribe() {
    void state()
  }

  /** Awaitable form of {@link subscribe}. */
  export async function ready() {
    await state()
  }
}
