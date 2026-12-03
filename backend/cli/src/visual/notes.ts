export namespace VisualNotes {
  export type Note = "took_over" | "handed_back"

  const pending = new Map<string, { notes: Note[]; at: number }>()

  export function push(sessionID: string, note: Note, at = Date.now()) {
    const entry = pending.get(sessionID) ?? { notes: [], at }
    entry.notes.push(note)
    entry.at = at
    pending.set(sessionID, entry)
  }

  /** Read and clear. */
  export function take(sessionID: string) {
    const entry = pending.get(sessionID)
    pending.delete(sessionID)
    return entry
  }

  export function clear(sessionID: string) {
    pending.delete(sessionID)
  }

  export function render(notes: Note[], at: number) {
    const time = new Date(at)
    const stamp = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`
    const last = notes[notes.length - 1]
    const text =
      last === "took_over"
        ? "The person is using the browser; carry on with other work."
        : notes.includes("took_over")
          ? "The person used the browser and handed it back; recapture before relying on it."
          : "The person handed the browser back."
    return `${text} (${stamp})`
  }
}
