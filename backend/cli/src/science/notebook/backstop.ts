import { Instance } from "@/project/instance"
import { NotebookEvents } from "@/science/execution/events"
import { parseCodeCells } from "./cells"
import { NotebookSaves } from "./saves"
import { NotebookSeen } from "./seen"

const MAX_LINES = 5

/**
 * The edit backstop: when an edit tool is about to rewrite a notebook, name the
 * cells that changed since this session last saw them, and by whom when known. `before` is the
 * file as it is on disk now, ahead of the edit. A cell with no recorded
 * baseline is never reported, because there is nothing to compare with.
 */
export namespace NotebookBackstop {
  export async function warn(sessionID: string, file: string, before: string): Promise<string> {
    if (!NotebookSaves.tracked(file)) return ""
    const name = NotebookSeen.relative(file)
    const state = await NotebookSeen.read(sessionID)
    const seen = state.seen[name]
    if (!seen) return ""
    // A cell the agent saw anywhere in the notebook is not a change: position
    // keys shift when a cell is inserted or deleted above.
    const saw = new Set(Object.values(seen))
    const stale = parseCodeCells(file, before).filter(
      (cell) => (cell.key.startsWith("pos:") || seen[cell.key] !== undefined) && !saw.has(cell.hash),
    )
    if (!stale.length) return ""
    const since = state.seenAt?.[name] ?? 0
    const events = await NotebookEvents.list(Instance.project.id, sessionID, 0).catch(() => [])
    const lines = stale.map((cell) => {
      const latest = events.filter((event) => event.notebook === name && event.cellKey === cell.key).at(-1)
      // Name who changed it only when a recorded edit explains it; the agent's
      // own scripts and unwatched writes leave no event.
      const fresh = latest !== undefined && latest.at >= since
      const what =
        fresh && latest.actor === "person"
          ? "edited by the person"
          : fresh && latest.actor === "outside"
            ? "changed outside OpenScience"
            : "changed by a command or outside your edit tools"
      return `Note: cell ${cell.position} changed since you last saw it (${what}).`
    })
    const shown = lines.slice(0, MAX_LINES)
    if (lines.length > MAX_LINES) shown.push(`+${lines.length - MAX_LINES} more`)
    return "\n" + shown.join("\n")
  }
}
