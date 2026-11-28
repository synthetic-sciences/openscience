import crypto from "node:crypto"
import path from "node:path"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { SessionTraceStore } from "@/session/trace-store"
import { parseCodeCells, type CodeCell } from "./cells"
import { NotebookSaves } from "./saves"

/**
 * What the agent already knows about notebooks, kept in the session's trace
 * record so it survives a restart and compaction: how far through the journal it
 * has been told, which notebooks it has met, and the cell versions it last saw.
 * Paths are project-relative, like the journal's `notebook` field.
 */
export namespace NotebookSeen {
  export type State = SessionTraceStore.Notebook

  const hashes = (cells: Pick<CodeCell, "key" | "hash">[]) => Object.fromEntries(cells.map((c) => [c.key, c.hash]))

  export function relative(file: string) {
    const rel = path.isAbsolute(file) ? path.relative(Instance.worktree, file) : file
    return rel.split(path.sep).join("/")
  }

  const indexKey = (notebook: string) => [
    "notebook_known",
    Instance.project.id,
    crypto.createHash("sha256").update(notebook).digest("hex"),
  ]

  /** Sessions that know this notebook (project-relative path), without reading any session's trace. */
  export async function knowers(notebook: string): Promise<string[]> {
    return (await Storage.read<{ sessions: string[] }>(indexKey(notebook)).catch(() => undefined))?.sessions ?? []
  }

  /** Drop a session from a notebook's index (the session is gone). */
  export async function forget(notebook: string, sessionID: string) {
    await Storage.upsert<{ sessions: string[] }>(indexKey(notebook), (current) => ({
      sessions: (current?.sessions ?? []).filter((id) => id !== sessionID),
    }))
  }

  export async function read(sessionID: string): Promise<State> {
    return (await SessionTraceStore.read(sessionID)).notebook ?? { toldSequence: 0, known: [], seen: {} }
  }

  /** The agent has met this notebook; `cells`, when given, replace what it saw of it. */
  export function markKnown(sessionID: string, file: string, cells?: Pick<CodeCell, "key" | "hash">[]) {
    const name = relative(file)
    return SessionTraceStore.updateNotebook(sessionID, (value) => ({
      ...value,
      known: value.known.includes(name) ? value.known : [...value.known, name],
      seen: cells ? { ...value.seen, [name]: hashes(cells) } : value.seen,
      ...(cells ? { seenAt: { ...value.seenAt, [name]: Date.now() } } : {}),
    })).then(async (state) => {
      // Keep the notebook -> sessions index in step, so a save can find who to tell without scanning sessions.
      await Storage.upsert<{ sessions: string[] }>(indexKey(name), (current) =>
        current?.sessions.includes(sessionID) ? current : { sessions: [...(current?.sessions ?? []), sessionID] },
      )
      return state
    })
  }

  /**
   * Journal entries up to `sequence` have been told; never moves backwards.
   * `running`: in-progress runs past the marker just told as still running.
   */
  export function markTold(
    sessionID: string,
    sequence: number,
    cells: Record<string, Pick<CodeCell, "key" | "hash">[]>,
    running: number[] = [],
  ) {
    return SessionTraceStore.updateNotebook(sessionID, (value) => ({
      ...value,
      toldSequence: Math.max(value.toldSequence, sequence),
      running: [...new Set([...(value.running ?? []), ...running])].filter(
        (told) => told > Math.max(value.toldSequence, sequence),
      ),
      seen: { ...value.seen, ...Object.fromEntries(Object.entries(cells).map(([f, c]) => [relative(f), hashes(c)])) },
      seenAt: { ...value.seenAt, ...Object.fromEntries(Object.keys(cells).map((f) => [relative(f), Date.now()])) },
    }))
  }

  /** Record a notebook the agent just read or wrote; other files are ignored. */
  export async function observe(sessionID: string, file: string, text: string | null) {
    if (!NotebookSaves.tracked(file)) return
    // `null`: the agent saw only part of the file, so it knows the notebook but no cell.
    await markKnown(sessionID, file, text === null ? undefined : parseCodeCells(file, text))
  }
}
