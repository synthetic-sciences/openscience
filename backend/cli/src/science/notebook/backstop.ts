import { Instance } from "@/project/instance"
import { NotebookEvents } from "@/science/execution/events"
import { parseCodeCells } from "./cells"
import { NotebookSaves } from "./saves"
import { NotebookSeen } from "./seen"

const MAX_LINES = 5

/**
 * The edit backstop: when an edit tool is about to rewrite a notebook, name the
 * cells the person changed since this session last saw them. `before` is the
 * file as it is on disk now, ahead of the edit. A cell with no recorded
 * baseline is never reported, because there is nothing to compare with.
 */
export namespace NotebookBackstop {
  export async function warn(sessionID: string, file: string, before: string): Promise<string> {
    if (!NotebookSaves.tracked(file)) return ""
    const name = NotebookSeen.relative(file)
    const seen = (await NotebookSeen.read(sessionID)).seen[name]
    if (!seen) return ""
    // A cell the agent saw anywhere in the notebook is not a change: position
    // keys shift when a cell is inserted or deleted above.
    const saw = new Set(Object.values(seen))
    const stale = parseCodeCells(file, before).filter(
      (cell) => (cell.key.startsWith("pos:") || seen[cell.key] !== undefined) && !saw.has(cell.hash),
    )
    if (!stale.length) return ""
    const events = await NotebookEvents.list(Instance.project.id, sessionID, 0).catch(() => [])
    const lines = stale.map((cell) => {
      const latest = events.filter((event) => event.notebook === name && event.cellKey === cell.key).at(-1)
      const what = latest?.actor === "outside" ? "edited outside OpenScience" : "edited"
      return `Note: the person changed cell ${cell.position} since you last saw it (${what}).`
    })
    const shown = lines.slice(0, MAX_LINES)
    if (lines.length > MAX_LINES) shown.push(`+${lines.length - MAX_LINES} more`)
    return "\n" + shown.join("\n")
  }
}
