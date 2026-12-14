import type { Message, Part } from "@synsci/sdk/v2/client"
import { isContinuationCarrier } from "@synsci/ui/session-turn-carrier"

export type Entry = { id: string; role: "prompt" | "response"; text: string }

export function markKey(entry: Pick<Entry, "id" | "role">) {
  return entry.id + ":" + entry.role
}

export function promptText(parts: readonly Part[] | undefined) {
  return parts?.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : [])).join("\n") ?? ""
}

// A rendered reply can span several assistant messages and wakeups. Anchor
// it to its real request, exactly as SessionTurn does. Never index tool or
// reasoning parts, synthetic memory excerpts, or the undone tail.
export function readingEntries(
  messages: readonly Message[],
  parts: Record<string, Part[] | undefined>,
  reverted?: string,
) {
  const entries: Entry[] = []
  let current: Entry | undefined
  const owned = new Set<string>()
  for (const message of messages) {
    if (reverted && message.id >= reverted) break
    const content = parts[message.id] ?? []
    if (message.role === "user") {
      const carrier = isContinuationCarrier(message, content)
      if (!carrier) owned.clear()
      owned.add(message.id)
      if (carrier) continue
      current = undefined
      if (content.some((part) => part.type === "compaction")) continue
      const file = content.find((part) => part.type === "file")
      const text = promptText(content).trim() || file?.filename
      if (text) entries.push({ id: message.id, role: "prompt", text })
      current = { id: message.id, role: "response", text: "" }
      continue
    }
    if (!current || message.summary || !owned.has(message.parentID)) continue
    const text = promptText(content).trim()
    if (!text) continue
    if (!current.text) entries.push(current)
    current.text += (current.text ? "\n\n" : "") + text
  }
  return entries
}

export function preview(text: string, query: string) {
  const term = query.trim().replace(/\s+/g, " ")
  const value = text.replace(/\s+/g, " ")
  const match = term ? value.toLowerCase().indexOf(term.toLowerCase()) : 0
  if (match < 0) return
  const start = Math.max(0, match - 32)
  const end = match + term.length
  return {
    before: (start > 0 ? "…" : "") + value.slice(start, match),
    match: value.slice(match, end),
    after: value.slice(end, end + 128) + (value.length > end + 128 ? "…" : ""),
  }
}
