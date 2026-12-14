import { expect, test } from "bun:test"
import type { AssistantMessage, Part, UserMessage } from "@synsci/sdk/v2/client"
import { markKey, preview, readingEntries } from "./session-reading"

const user = (id: string): UserMessage => ({
  id,
  role: "user",
  sessionID: "ses",
  time: { created: 0 },
  agent: "research",
  model: { providerID: "p", modelID: "m" },
})
const reply = (id: string, parentID: string): AssistantMessage => ({
  id,
  role: "assistant",
  parentID,
  sessionID: "ses",
  agent: "research",
  mode: "default",
  modelID: "m",
  providerID: "p",
  cost: 0,
  path: { cwd: "project", root: "project" },
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1 },
})
const text = (messageID: string, text: string, synthetic = false): Part => ({
  id: "prt_" + messageID,
  type: "text",
  sessionID: "ses",
  messageID,
  text,
  synthetic,
})

test("an outline only indexes visible conversation text and folds wakeups into the same answer", () => {
  const rows = readingEntries(
    [
      user("a"),
      reply("b", "a"),
      user("c"),
      reply("d", "c"),
      { ...reply("e", "a"), summary: true },
      reply("f", "other"),
      user("g"),
    ],
    {
      a: [text("a", "Original"), text("a", "Project memory", true)],
      b: [
        text("b", "First result"),
        { id: "private", messageID: "b", sessionID: "ses", type: "reasoning", text: "Private", time: { start: 2 } },
      ],
      c: [text("c", "<task>Worker done</task>", true)],
      d: [text("d", "Final result")],
      e: [text("e", "Summary")],
      f: [text("f", "Stray")],
      g: [text("g", "Reverted")],
    },
    "g",
  )
  expect(rows).toEqual([
    { id: "a", role: "prompt", text: "Original" },
    { id: "a", role: "response", text: "First result\n\nFinal result" },
  ])
  expect(rows.map(markKey)).toEqual(["a:prompt", "a:response"])
})

test("literal search ignores case and whitespace and keeps match text in the preview", () => {
  const value = "A ".repeat(900) + "Result: (x^2)\n was 12.5%."
  const result = preview(value, " (X^2)  was ")
  expect(result?.before.startsWith("…")).toBe(true)
  expect(result?.match).toBe("(x^2) was")
  expect(result?.after).toBe(" 12.5%.")
  expect(preview(value, "[0-9]")).toBeUndefined()
})
