import path from "node:path"
import fs from "node:fs/promises"
import { Instance } from "@/project/instance"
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

  function relative(file: string) {
    const rel = path.isAbsolute(file) ? path.relative(Instance.worktree, file) : file
    return rel.split(path.sep).join("/")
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
    }))
  }

  /** Journal entries up to `sequence` have been told; never moves backwards. */
  export function markTold(sessionID: string, sequence: number, cells: Record<string, Pick<CodeCell, "key" | "hash">[]>) {
    return SessionTraceStore.updateNotebook(sessionID, (value) => ({
      ...value,
      toldSequence: Math.max(value.toldSequence, sequence),
      seen: { ...value.seen, ...Object.fromEntries(Object.entries(cells).map(([f, c]) => [relative(f), hashes(c)])) },
    }))
  }

  /** Record a notebook the agent just read or wrote; other files are ignored. */
  export async function observe(sessionID: string, file: string, text?: string) {
    if (!NotebookSaves.tracked(file)) return
    const content = text ?? (await fs.readFile(file, "utf8").catch(() => undefined))
    if (content === undefined) return
    await markKnown(sessionID, file, parseCodeCells(file, content))
  }
}
