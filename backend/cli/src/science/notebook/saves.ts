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

  async function hash(file: string) {
    const bytes = await fs.readFile(file).catch(() => undefined)
    if (!bytes) return
    return crypto.createHash("sha256").update(bytes).digest("hex")
  }

  const state = Instance.state(
    async () => {
      const written = new Map<string, string>()
      const unsubscribe = [
        Bus.subscribe(File.Event.Edited, async (evt) => {
          const { file, actor, sessionID } = evt.properties
          if (!tracked(file)) return
          const digest = await hash(file)
          if (digest) written.set(file, digest)
          // An unattributed save is never guessed at.
          if (!actor) return
          await Bus.publish(Event.Changed, { file, actor, sessionID })
        }),
        Bus.subscribe(FileWatcher.Event.Updated, async (evt) => {
          const { file, event } = evt.properties
          if (!tracked(file)) return
          if (event === "unlink") {
            written.delete(file)
            return
          }
          const digest = await hash(file)
          if (!digest || digest === written.get(file)) return
          written.set(file, digest)
          await Bus.publish(Event.Changed, { file, actor: "outside" })
        }),
      ]
      return { unsubscribe }
    },
    async (current) => {
      for (const stop of current.unsubscribe) stop()
    },
  )

  /** Starts attributing saves for the current instance. */
  export function subscribe() {
    void state()
  }

  /** Awaitable form of {@link subscribe}, for callers that must not race the first event. */
  export async function ready() {
    await state()
  }
}
