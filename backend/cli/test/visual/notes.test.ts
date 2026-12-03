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
