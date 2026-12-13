import type { Prompt } from "@/context/prompt"

/** Keep mention and attachment metadata intact. Quote every line, including slash commands. */
export function appendQuote(draft: Prompt, reply: string): Prompt {
  const text = reply.replace(/\r\n?/g, "\n").trim()
  if (!text) return draft
  const parts = draft.filter((part) => part.type !== "image")
  const start = parts.reduce((length, part) => length + part.content.length, 0)
  const content = (start ? "\n\n" : "") + text.replace(/^/gm, "> ") + "\n\n"
  const last = parts.at(-1)
  if (last?.type === "text")
    parts[parts.length - 1] = { ...last, content: last.content + content, end: start + content.length }
  else parts.push({ type: "text", content, start, end: start + content.length })
  return [...parts, ...draft.filter((part) => part.type === "image")]
}
