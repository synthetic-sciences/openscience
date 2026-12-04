import { afterEach, expect, test } from "bun:test"
import { VisualNotes } from "../../src/visual/notes"

afterEach(() => VisualNotes.clear("ses_a"))

test("renders each case with the exact text and the time of the latest note", () => {
  const at = new Date(2026, 11, 3, 14, 2).getTime()
  expect(VisualNotes.render(["took_over"], at)).toBe(
    "The person is using the browser; carry on with other work. (14:02)",
  )
  expect(VisualNotes.render(["handed_back"], at)).toBe("The person handed the browser back. (14:02)")
  expect(VisualNotes.render(["took_over", "handed_back"], at)).toBe(
    "The person used the browser and handed it back; recapture before relying on it. (14:02)",
  )
  expect(VisualNotes.render(["handed_back", "took_over"], at)).toBe(
    "The person is using the browser; carry on with other work. (14:02)",
  )
  expect(VisualNotes.render(["took_over"], new Date(2026, 11, 3, 4, 5).getTime())).toEndWith("(04:05)")
})

test("take reads and clears, keeping the latest time", () => {
  expect(VisualNotes.take("ses_a")).toBeUndefined()
  VisualNotes.push("ses_a", "took_over", 1000)
  VisualNotes.push("ses_a", "handed_back", 2000)
  VisualNotes.push("ses_b", "took_over", 3000)
  expect(VisualNotes.take("ses_a")).toEqual({ notes: ["took_over", "handed_back"], at: 2000 })
  expect(VisualNotes.take("ses_a")).toBeUndefined()
  VisualNotes.clear("ses_b")
  expect(VisualNotes.take("ses_b")).toBeUndefined()
})

test("waitHandBack resolves on the next hand-back, consumes it and drops the session's whole entry", async () => {
  VisualNotes.push("ses_a", "took_over", 1000)
  VisualNotes.push("ses_b", "took_over", 1000)
  const waiting = VisualNotes.waitHandBack("ses_a", new AbortController().signal, 60_000)
  // Another conversation's hand-back does not answer it.
  VisualNotes.push("ses_b", "handed_back", 1500)
  VisualNotes.push("ses_a", "handed_back", 2000)
  expect(await waiting).toBe("handed_back")
  // No line for that hand-back, and no "person is using the browser" line either.
  expect(VisualNotes.take("ses_a")).toBeUndefined()
  expect(VisualNotes.take("ses_b")).toEqual({ notes: ["took_over", "handed_back"], at: 1500 })
  // Later notes are recorded as before.
  VisualNotes.push("ses_a", "handed_back", 3000)
  expect(VisualNotes.take("ses_a")).toEqual({ notes: ["handed_back"], at: 3000 })
})

test("waitHandBack times out, and rejects when its signal aborts", async () => {
  expect(await VisualNotes.waitHandBack("ses_a", new AbortController().signal, 5)).toBe("timeout")
  // A hand-back after the wait ended is an ordinary note.
  VisualNotes.push("ses_a", "handed_back", 1000)
  expect(VisualNotes.take("ses_a")).toEqual({ notes: ["handed_back"], at: 1000 })

  const abort = new AbortController()
  const waiting = VisualNotes.waitHandBack("ses_a", abort.signal, 60_000)
  abort.abort(new Error("stopped"))
  await expect(waiting).rejects.toThrow("stopped")
  VisualNotes.push("ses_a", "handed_back", 2000)
  expect(VisualNotes.take("ses_a")).toEqual({ notes: ["handed_back"], at: 2000 })
})
