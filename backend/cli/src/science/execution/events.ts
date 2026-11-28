import { Storage } from "@/storage/storage"
import { OpenScience } from "@/openscience"
import { ExecutionHistory } from "./history"

/** What happened in a notebook that is not a run: restarts, interrupts and
 * cell edits. Stored beside the run journal and ordered by the same
 * per-session sequence, so a reader can interleave the two. */
export type NotebookEvent = {
  sequence: number
  at: number
  actor: "person" | "agent" | "outside" | "system"
  kind: "restart" | "interrupt" | "edit" | "insert" | "delete"
  cause?: "person" | "idle" | "crash" | "package-install" | "agent"
  language?: string
  notebook?: string
  cellKey?: string
  cellPosition?: number
  firstLine?: string
  changedLines?: string[]
}

export namespace NotebookEvents {
  const prefix = (projectID: string, sessionID: string) => ["notebook_event", projectID, sessionID]

  export async function record(
    scope: { projectID: string },
    sessionID: string,
    event: Omit<NotebookEvent, "sequence" | "at"> & Partial<Pick<NotebookEvent, "at">>,
  ) {
    const sequence = await ExecutionHistory.nextSequence(scope.projectID, sessionID)
    const entry: NotebookEvent = {
      ...event,
      ...(event.firstLine !== undefined ? { firstLine: OpenScience.redactSecrets(event.firstLine) } : {}),
      ...(event.changedLines
        ? { changedLines: event.changedLines.map((line) => OpenScience.redactSecrets(line)) }
        : {}),
      sequence,
      at: event.at ?? Date.now(),
    }
    await Storage.write([...prefix(scope.projectID, sessionID), sequence.toString().padStart(12, "0")], entry)
  }

  /** Whether this sequence's event record exists: a cheap single-record read. */
  export async function recorded(projectID: string, sessionID: string, sequence: number) {
    const key = [...prefix(projectID, sessionID), sequence.toString().padStart(12, "0")]
    return Storage.read<NotebookEvent>(key)
      .then((event) => Boolean(event))
      .catch(() => false)
  }

  export async function list(projectID: string, sessionID: string, afterSequence: number) {
    const keys = await Storage.list(prefix(projectID, sessionID))
    const events = await Promise.all(keys.map((key) => Storage.read<NotebookEvent>(key).catch(() => undefined)))
    return events
      .filter((event): event is NotebookEvent => Boolean(event) && event!.sequence > afterSequence)
      .sort((a, b) => a.sequence - b.sequence)
  }
}
