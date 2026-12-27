import { Flag } from "@/flag/flag"
import { Identifier } from "@/id/id"
import { OpenScience } from "@/openscience"
import { Session } from "@/session"
import { Storage } from "@/storage/storage"
import { HEADER, entries, load, render, snippet, transcript, type Entry, type Turn } from "./recall-transcript"
import { excerpt, find as findMatches, located, rank, searched } from "./recall-search"

const PAGE_BYTES = 32 * 1024
const OUTLINE_BYTES = 16 * 1024
const SEARCH_BYTES = 16 * 1024
const NOT_FOUND = "Session not found in this project."

type Result = { title: string; output: string; metadata: Record<string, unknown> }

const bytes = (text: string) => Buffer.byteLength(text)
const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`

export function disabled(): Result | undefined {
  if (!Flag.OPENSCIENCE_DISABLE_PROJECT_MEMORY && !Flag.OPENSCIENCE_DISABLE_PROJECT_CONFIG) return
  return {
    title: "recall: past sessions disabled",
    output: "Looking up past sessions is disabled.",
    metadata: { count: 0, truncated: false, stopReason: "disabled" },
  }
}

async function find(id: string) {
  if (!Identifier.schema("session").safeParse(id).success) return
  return Session.peer(id).catch((error) => {
    if (Storage.NotFoundError.isInstance(error)) return undefined
    throw error
  })
}

/** The caller's own session and every session it descends from. A subagent must
 * not read the conversation it was started from, or a review stops being independent.
 * For a subagent that includes forks, which carry the same conversation. */
export async function lineage(sessionID: string) {
  const result = new Set([sessionID])
  let root = sessionID
  for (let parent = (await find(sessionID))?.parentID; parent && !result.has(parent);) {
    result.add(parent)
    root = parent
    parent = (await find(parent))?.parentID
  }
  if (root !== sessionID) for (const id of await Session.copies(root)) result.add(id)
  return result
}

/** The sessions from the one a caller was told to continue at. */
export function startAt<T extends { id: string }>(sessions: T[], from?: string) {
  if (!from) return sessions
  const index = sessions.findIndex((session) => session.id === from)
  if (index < 0) throw new Error(`${NOT_FOUND} Start again without from.`)
  return sessions.slice(index)
}

export async function listSessions(input: { sessionID: string; limit: number; from?: string }): Promise<Result> {
  const off = disabled()
  if (off) return off
  await OpenScience.refreshByokSecrets()
  const own = await lineage(input.sessionID)
  const eligible = startAt(
    (await Session.peers()).filter((peer) => !own.has(peer.id)),
    input.from,
  )
  const shown = eligible.slice(0, input.limit)
  const next = eligible[shown.length]?.id
  const lines = shown.map((peer) =>
    JSON.stringify({
      sessionID: peer.id,
      title: OpenScience.redactSecrets(peer.title),
      updated: new Date(peer.updated).toISOString(),
      folder: peer.directory,
    }),
  )
  return {
    title: `recall: ${shown.length} past session(s)`,
    output: [
      HEADER,
      ...(lines.length ? lines : ["No past sessions in this project."]),
      ...(next ? [`[${count(eligible.length - shown.length, "older session")}; next: from="${next}"]`] : []),
    ].join("\n"),
    metadata: { count: shown.length, truncated: !!next, scope: "project", ...(next ? { next } : {}) },
  }
}

/** A past session this caller may read. One answer for every refusal, so it does not reveal which sessions exist. */
async function target(sessionID: string, id: string) {
  const session = (await lineage(sessionID)).has(id) ? undefined : await find(id)
  if (!session || session.parentID || session.time.archived !== undefined || session.revert) throw new Error(NOT_FOUND)
  return session
}

/** Where `from` points: an entry, and how far into it for one too long for a page. */
function position(all: Entry[], from?: string) {
  if (!from) return { index: 0, offset: 0 }
  const [, id, offset] = from.match(/^(msg_\w+)(?:@(\d+))?$/) ?? []
  const index = all.findIndex((entry) => entry.id === id)
  if (index < 0) throw new Error("No such message in this session. Copy from out of an earlier recall result.")
  return { index, offset: Number(offset ?? 0) }
}

function heading(entry: Entry, offset = 0) {
  const label = entry.label ? ` · ${entry.label}` : ""
  return `[${entry.id} · turn ${entry.turn} · ${entry.role}${label}${offset ? ` · from character ${offset}` : ""}]`
}

/** As much of `text` as fits, without cutting a character in half. */
function fit(text: string, max: number) {
  const length = (() => {
    let low = 0
    let high = Math.min(text.length, max)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (bytes(text.slice(0, mid)) <= max) low = mid
      else high = mid - 1
    }
    return low
  })()
  return /[\uD800-\uDBFF]/.test(text[length - 1] ?? "") ? length - 1 : length
}

/** Whole entries in order, as many as the room allows. Only an entry longer than a page is split. */
function page(all: Entry[], start: { index: number; offset: number }, room: number) {
  const lines: string[] = []
  let left = room
  for (let index = start.index; index < all.length; index++) {
    const offset = index === start.index ? start.offset : 0
    const text = render(all[index]).slice(offset)
    const head = heading(all[index], offset)
    const size = bytes(head) + bytes(text) + 2
    if (size <= left) {
      lines.push(head, text)
      left -= size
      continue
    }
    if (lines.length) return { lines, next: all[index].id, note: count(all.length - index, "more message") }
    const length = fit(text, left - bytes(head) - 2)
    const rest = all.length - index - 1
    return {
      lines: [head, text.slice(0, length)],
      next: `${all[index].id}@${offset + length}`,
      note: `${text.length - length} more characters of this message${rest ? ` and ${count(rest, "more message")}` : ""}`,
    }
  }
  return { lines }
}

function brief(turn: Turn) {
  const reply = turn.entries.findLast((entry) => entry.role === "assistant")
  const size = turn.entries.reduce((total, entry) => total + bytes(entry.text), 0)
  return [
    `Turn ${turn.entries[0].turn} (${turn.status}, ${count(turn.entries.length, "message")}, ${Math.ceil(size / 1024)} KB) from="${turn.entries[0].id}"`,
    `User: ${snippet(turn.entries[0].text)}`,
    `Assistant: ${reply ? snippet(reply.text) : "(no reply)"}`,
  ].join("\n")
}

/** The first turn and as many of the newest as fit, naming where to read the rest. */
function outline(turns: Turn[], room: number) {
  const first = brief(turns[0])
  const kept: string[] = []
  // The gap line has a fixed shape; 160 bytes cover it.
  let left = room - bytes(first) - 160
  for (const turn of turns.slice(1).reverse()) {
    const text = brief(turn)
    if (bytes(text) + 1 > left) break
    left -= bytes(text) + 1
    kept.unshift(text)
  }
  const omitted = turns.length - 1 - kept.length
  return [
    first,
    ...(omitted ? [`[${count(omitted, "turn")} not shown; read them with from="${turns[1].entries[0].id}"]`] : []),
    ...kept,
  ]
}

export async function openSession(input: {
  sessionID: string
  target: string
  from?: string
  abort?: AbortSignal
}): Promise<Result> {
  const off = disabled()
  if (off) return off
  await OpenScience.refreshByokSecrets()
  const session = await target(input.sessionID, input.target)
  const turns = transcript(await load(session.id, () => input.abort?.throwIfAborted()))
  const all = entries(turns)
  const start = position(all, input.from)
  const result = (lines: string[], end: string, next?: string): Result => ({
    title: `recall: ${snippet(session.title)}`,
    output: [
      HEADER,
      JSON.stringify({
        sessionID: session.id,
        title: OpenScience.redactSecrets(session.title),
        updated: new Date(session.time.updated).toISOString(),
        folder: session.directory,
        turns: turns.length,
        messages: all.length,
        ...(next ? { next } : {}),
      }),
      ...lines,
      end,
    ].join("\n"),
    metadata: { count: all.length, truncated: !!next, scope: "project", ...(next ? { next } : {}) },
  })
  // The longest closing line and address, so the limit covers the whole output.
  const frame = bytes(result([], "x".repeat(180), `msg_${"x".repeat(48)}`).output)
  const size = all.reduce((total, entry) => total + bytes(entry.text), 0)
  // Redaction can shorten text, so a session a little over the limit is still tried whole.
  if (input.from || size <= PAGE_BYTES * 2) {
    const shown = page(all, start, PAGE_BYTES - frame)
    if (!shown.next) return result(shown.lines, "[end of session]")
    if (input.from) return result(shown.lines, `[${shown.note}; next: from="${shown.next}"]`, shown.next)
  }
  return result(
    outline(turns, OUTLINE_BYTES - frame),
    `[outline only, ${Math.ceil(size / 1024)} KB in all; next: from="${all[0].id}" reads it in order, or add a pattern to search it]`,
    all[0].id,
  )
}

/** Search one past session: its best matches, or every match in order from a message. */
export async function searchSession(input: {
  sessionID: string
  target: string
  pattern: RegExp
  limit: number
  from?: string
  abort?: AbortSignal
}): Promise<Result> {
  const off = disabled()
  if (off) return off
  await OpenScience.refreshByokSecrets()
  const session = await target(input.sessionID, input.target)
  const check = () => input.abort?.throwIfAborted()
  const all = entries(transcript(await load(session.id, check)))
  const found = await findMatches(all.slice(position(all, input.from).index), input.pattern, check)
  const ordered = input.from ? found.hits.map(located) : rank(found.hits)
  const head = JSON.stringify({
    sessionID: session.id,
    title: OpenScience.redactSecrets(session.title),
    folder: session.directory,
    messages: all.length,
  })
  const lines: string[] = []
  // 400 bytes cover the closing lines.
  let left = SEARCH_BYTES - bytes(HEADER) - bytes(head) - 400
  for (const hit of ordered.slice(0, input.limit)) {
    const line = row(hit, input.pattern)
    if (bytes(line) + 1 > left) break
    left -= bytes(line) + 1
    lines.push(line)
  }
  const more = ordered.length - lines.length
  const next = more ? (input.from ? ordered[lines.length].entry.id : found.hits[0].entry.id) : undefined
  return {
    title: `recall: ${ordered.length} matching message(s)`,
    output: [
      HEADER,
      head,
      ...lines,
      ...(found.prefix ? [PREFIX_NOTE] : []),
      !next
        ? `[${count(ordered.length, "matching message")}${input.from ? " from there on" : " in this session"}]`
        : input.from
          ? `[${count(more, "more matching message")}; next: from="${next}"]`
          : `[${count(more, "more matching message")}; add from="${next}" to list all of them in order]`,
    ].join("\n"),
    metadata: { count: lines.length, truncated: !!next, scope: "project", ...(next ? { next } : {}) },
  }
}

export const PREFIX_NOTE = "Long messages searched by prefix only for this pattern."

/** One match as the agent sees it. `from` opens the message, at the match when it is longer than a page. */
export function row(hit: { entry: Entry; at: number }, pattern: RegExp, extra: Record<string, string> = {}) {
  const entry = hit.entry
  const from = (() => {
    if (bytes(entry.text) <= PAGE_BYTES / 2) return entry.id
    // Offsets count redacted text, which is what a page shows.
    const start = Math.max(0, Math.min(hit.at, render(entry).length) - 1000)
    const text = render(entry)
    const safe = /[\uDC00-\uDFFF]/.test(text[start] ?? "") ? start - 1 : start
    return safe > 0 ? `${entry.id}@${safe}` : entry.id
  })()
  return JSON.stringify({
    ...extra,
    from,
    turn: entry.turn,
    role: entry.role,
    ...(entry.label ? { label: entry.label } : {}),
    date: new Date(entry.created).toISOString(),
    excerpt: excerpt(entry.text, hit.at, searched(pattern, entry.text)).text,
  })
}
