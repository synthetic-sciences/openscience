import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "@/project/instance"
import { ExecutionHistory } from "../execution/history"
import { NotebookEvents } from "../execution/events"
import { parseCodeCells, type CodeCell } from "./cells"
import { buildNote } from "./note"
import { NotebookSeen } from "./seen"

/**
 * What the loop should tell the agent about notebook changes before its next
 * model request. The loop appends `text` (when there is one) as a harness
 * message, then calls `told` so the same entries are never told twice.
 */
export namespace NotebookDelivery {
  export const LABEL = "Notebook changes"

  export type Pending = {
    /** Undefined when nothing new is reportable; `told` must still run to advance the marker. */
    text?: string
    /** Journal entries the note reports. */
    count: number
    told: () => Promise<unknown>
  }

  /** Undefined when the journal has nothing past the told marker (the common, cheap case). */
  export async function pending(sessionID: string, midTurn: boolean): Promise<Pending | undefined> {
    const projectID = Instance.project.id
    const state = await NotebookSeen.read(sessionID)
    const after = state.toldSequence
    if ((await ExecutionHistory.lastSequence(projectID, sessionID)) <= after) return
    const [runs, events] = await Promise.all([
      ExecutionHistory.list({ projectID, directory: Instance.directory }, sessionID).then((records) =>
        records.filter((record) => record.sequence > after),
      ),
      NotebookEvents.list(projectID, sessionID, after),
    ])
    const known = new Set(state.known)
    const note = buildNote({ runs, events, known, seen: state.seen, midTurn })
    // Only an in-progress person run is pending: wait for it to finish.
    if (note.lastSequence <= after) return

    const upTo = note.lastSequence
    const reported = [
      ...runs.filter(
        (run) => run.sequence <= upTo && run.actor === "person" && !run.kernelName?.startsWith("notebook:"),
      ),
      ...events.filter((event) => event.sequence <= upTo && event.actor !== "agent"),
    ]
    // The agent now knows the told notebooks as they stand, so a later edit of
    // one compares against this version.
    const notebooks = [
      ...new Set(reported.flatMap((entry) => (entry.notebook && known.has(entry.notebook) ? [entry.notebook] : []))),
    ]
    const cells: Record<string, CodeCell[]> = {}
    if (note.text)
      for (const notebook of notebooks) {
        const file = path.resolve(Instance.worktree, notebook)
        const text = await fs.readFile(file, "utf8").catch(() => undefined)
        if (text !== undefined) cells[notebook] = parseCodeCells(file, text)
      }
    return {
      text: note.text,
      count: reported.length,
      told: () => NotebookSeen.markTold(sessionID, upTo, cells),
    }
  }
}
