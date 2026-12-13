import { expect, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import { appendQuote } from "./composer-quote"

test("quotes plain text without promoting side-chat content to commands or mentions", () => {
  const draft: Prompt = [{ type: "text", content: "", start: 0, end: 0 }]
  const content = "> /plan\n> @explore the results\n> \n> !whoami\n\n"
  expect(appendQuote(draft, "/plan\r\n@explore the results\r\n\r\n!whoami")).toEqual([
    { type: "text", content, start: 0, end: content.length },
  ])
  expect(draft[0]).toMatchObject({ content: "", end: 0 })
  expect(appendQuote(draft, "  ")).toBe(draft)
})

test("appends after a file mention and keeps the attachment and selection", () => {
  const draft: Prompt = [
    { type: "text", content: "Read ", start: 0, end: 5 },
    {
      type: "file",
      content: "@a",
      path: "a",
      start: 5,
      end: 7,
      selection: { startLine: 1, endLine: 3, startChar: 0, endChar: 1 },
    },
    { type: "image", id: "id", filename: "image.png", mime: "image/png", dataUrl: "data:image/png;base64,AA==" },
  ]
  const quote = "\n\n> Excerpt\n\n"
  expect(appendQuote(draft, "Excerpt")).toEqual([
    draft[0],
    draft[1],
    { type: "text", content: quote, start: 7, end: 7 + quote.length },
    draft[2],
  ])
})
