export namespace VisualNotes {
  export type Note = "took_over" | "handed_back"

  const pending = new Map<string, { notes: Note[]; at: number }>()
  // Handovers waiting for the person to hand the browser back, per session.
  const waiters = new Map<string, Set<() => void>>()

  export function push(sessionID: string, note: Note, at = Date.now()) {
    const waiting = note === "handed_back" ? waiters.get(sessionID) : undefined
    if (waiting?.size) {
      // The handover that waited owns this hand-back: no line for it, and
      // none for a take-over before it (the person is no longer using it).
      pending.delete(sessionID)
      for (const resolve of [...waiting]) resolve()
      return
    }
    const entry = pending.get(sessionID) ?? { notes: [], at }
    entry.notes.push(note)
    entry.at = at
    pending.set(sessionID, entry)
  }

  /**
   * Waits for the person to hand the browser back after the agent's
   * handover: resolved by the next `handed_back` note, which it consumes
   * along with the session's other notes; "timeout" after `timeoutMs`.
   * Rejects with the signal's reason when it aborts.
   */
  export function waitHandBack(
    sessionID: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<"handed_back" | "timeout"> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      const set = waiters.get(sessionID) ?? new Set<() => void>()
      waiters.set(sessionID, set)
      const end = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", aborted)
        set.delete(handedBack)
        if (!set.size && waiters.get(sessionID) === set) waiters.delete(sessionID)
      }
      const handedBack = () => {
        end()
        resolve("handed_back")
      }
      const aborted = () => {
        end()
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        end()
        resolve("timeout")
      }, timeoutMs)
      signal.addEventListener("abort", aborted, { once: true })
      set.add(handedBack)
    })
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
