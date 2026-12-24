import path from "node:path"
import { HarnessState } from "@/harness/state"
import { Instance } from "@/project/instance"
import { HostPath } from "@/sandbox/host-path"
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
  /** How long a handed-out sequence may stay without its record before the marker steps past it. */
  export const HOLE_GRACE_MS = 30_000
  /** Whether the record for this one sequence (a run or an event) has landed. */
  async function landed(projectID: string, sessionID: string, sequence: number) {
    if (await ExecutionHistory.recorded(projectID, sessionID, sequence)) return true
    return NotebookEvents.recorded(projectID, sessionID, sequence)
  }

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
   * person run is in progress, or a handed-out sequence has no record yet, the
   * new entries are read once and later steps re-read only that record. The
   * marker never passes a sequence whose record is missing until the grace ends.
   */
  export async function pending(sessionID: string, midTurn: boolean): Promise<Pending | undefined> {
    const projectID = Instance.project.id
    const state = await NotebookSeen.read(sessionID)
    let after = state.toldSequence
    const counter = await ExecutionHistory.lastSequence(projectID, sessionID)
    if (counter <= after) return
    const harness = HarnessState.get(sessionID)
    const idle = harness.notebookIdle
    let skipped = false
    if (idle?.told === after) {
      if (idle.blocking !== undefined) {
        // Entries after an in-progress run are held back with it, so only its status matters.
        if (await ExecutionHistory.inProgress(projectID, sessionID, idle.blocking)) return
      } else if (idle.counter === counter) {
        if (idle.holeSince === undefined) return
        // The marker sits just before the hole: read only its record, so a write that lands late is told, not skipped.
        if (!(await landed(projectID, sessionID, after + 1))) {
          if (HarnessState.clock.now() - idle.holeSince < HOLE_GRACE_MS) return
          // Missing for the whole grace: the record never landed (or no longer parses). Step past it alone.
          after += 1
          skipped = true
          if (after >= counter) {
            harness.notebookIdle = undefined
            return { count: 0, told: () => NotebookSeen.markTold(sessionID, after, {}) }
          }
        }
      }
    }
    const prior = idle
    harness.notebookIdle = undefined

    // Only the new entries, by key: this runs before every model step.
    const [read, readEvents] = await Promise.all([
      ExecutionHistory.since(projectID, sessionID, after, counter),
      NotebookEvents.since(projectID, sessionID, after, counter),
    ])
    // A sequence is handed out before its record is written. Nothing at or past
    // the first missing one is told yet, so the marker can never pass it.
    const present = new Set([...read, ...readEvents].map((entry) => entry.sequence))
    let hole = after + 1
    while (hole <= counter && present.has(hole)) hole++
    const runs = read.filter((run) => run.sequence < hole)
    const events = readEvents.filter((event) => event.sequence < hole)
    const known = new Set(state.known)
    // In-progress person runs not yet told as still running get one line each.
    // The in-memory guard below keeps later steps from re-reading; the durable
    // list keeps a resumed session from repeating the line.
    const announcedBefore = new Set(state.running ?? [])
    const running = runs.filter(
      (run) =>
        run.actor === "person" &&
        (run.status === "queued" || run.status === "running") &&
        !announcedBefore.has(run.sequence),
    )
    const note = buildNote({ runs, events, known, seen: state.seen, midTurn, running })
    const announced = note.announced ?? []
    const upTo = Math.max(after, note.lastSequence)
    const blocking = runs
      .filter((run) => run.actor === "person" && (run.status === "queued" || run.status === "running"))
      .reduce<number | undefined>(
        (min, run) => (min === undefined || run.sequence < min ? run.sequence : min),
        undefined,
      )
    if (blocking !== undefined) harness.notebookIdle = { counter, told: upTo, blocking }
    // Short of the counter with nothing in progress: a record not written yet
    // (a sequence is handed out before its write), or never. Watch it, and step
    // past it only after the grace; the clock runs from when it was first seen.
    else if (upTo < counter)
      harness.notebookIdle = {
        counter,
        told: upTo,
        holeSince:
          !skipped && prior?.holeSince !== undefined && prior.told === upTo
            ? prior.holeSince
            : HarnessState.clock.now(),
      }
    if (upTo <= after && !announced.length)
      return skipped ? { count: 0, told: () => NotebookSeen.markTold(sessionID, after, {}) } : undefined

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
      const text = await HostPath.text(file).catch(() => undefined)
      if (text !== undefined) cells[notebook] = parseCodeCells(file, text)
    }
    return {
      text: note.text,
      count: reported.length + announced.length,
      told: () => NotebookSeen.markTold(sessionID, upTo, cells, announced),
    }
  }
}
