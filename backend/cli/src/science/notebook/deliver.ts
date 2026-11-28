import fs from "node:fs/promises"
import path from "node:path"
import { HarnessState } from "@/harness/state"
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
    /** Must not be wrapped in a catch: a marker that silently fails to move re-enqueues the same note every step. */
    told: () => Promise<unknown>
  }

  /**
   * Undefined when there is nothing to tell or advance. The common case costs
   * two small reads: the told marker and the session's sequence counter. While a
   * person run is in progress, or a handed-out sequence never got its record,
   * the full journal read happens once and later steps check only that.
   */
  export async function pending(sessionID: string, midTurn: boolean): Promise<Pending | undefined> {
    const projectID = Instance.project.id
    const state = await NotebookSeen.read(sessionID)
    const after = state.toldSequence
    const counter = await ExecutionHistory.lastSequence(projectID, sessionID)
    if (counter <= after) return
    const harness = HarnessState.get(sessionID)
    const idle = harness.notebookIdle
    if (idle?.told === after) {
      if (idle.blocking !== undefined) {
        // Entries after an in-progress run are held back with it, so only its status matters.
        if (await ExecutionHistory.inProgress(projectID, sessionID, idle.blocking)) return
      } else if (idle.counter === counter) {
        if (!idle.hole) return
        // Still missing a whole step later: the record never landed (or no longer parses). Step past it.
        harness.notebookIdle = undefined
        return { count: 0, told: () => NotebookSeen.markTold(sessionID, counter, {}) }
      }
    }
    harness.notebookIdle = undefined

    const [runs, events] = await Promise.all([
      ExecutionHistory.list({ projectID, directory: Instance.directory }, sessionID).then((records) =>
        records.filter((record) => record.sequence > after),
      ),
      NotebookEvents.list(projectID, sessionID, after),
    ])
    const known = new Set(state.known)
    const note = buildNote({ runs, events, known, seen: state.seen, midTurn })
    const upTo = Math.max(after, note.lastSequence)
    const blocking = runs
      .filter((run) => run.actor === "person" && (run.status === "queued" || run.status === "running"))
      .reduce<number | undefined>(
        (min, run) => (min === undefined || run.sequence < min ? run.sequence : min),
        undefined,
      )
    if (blocking !== undefined) harness.notebookIdle = { counter, told: upTo, blocking }
    // Short of the counter with nothing in progress: a record not written yet, or never. Look again next step.
    else if (upTo < counter) harness.notebookIdle = { counter, told: upTo, hole: true }
    if (upTo <= after) return

    const reported = [
      ...runs.filter(
        (run) => run.sequence <= upTo && run.actor === "person" && !run.kernelName?.startsWith("notebook:"),
      ),
      ...events.filter((event) => event.sequence <= upTo && event.actor !== "agent"),
    ]
    // The agent now knows the notebooks the note showed whole, as they stand,
    // so a later edit of one compares against this version. One cut by the
    // line cap keeps its old baseline.
    const cells: Record<string, CodeCell[]> = {}
    for (const notebook of note.rendered ?? []) {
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
