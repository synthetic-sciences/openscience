import { OpenScience } from "@/openscience"
import { boundedRegexWidth } from "./recall-regex-width"
import type { Entry } from "./recall-transcript"

const TEXT_CHARS = 64 * 1024
const DISTINCT = 20
// Text read on each side of an excerpt, so a secret cut by its edge is still recognised.
// Longer than the largest private keys in use.
const SECRET_MARGIN = 16 * 1024

/** The part of a text this pattern searches: all of it, or a prefix for a pattern of unknown width. */
export function searched(pattern: RegExp, text: string) {
  if (text.length <= TEXT_CHARS || boundedRegexWidth(pattern) !== undefined) return text.length
  return /[\uD800-\uDBFF]/.test(text[TEXT_CHARS - 1]) ? TEXT_CHARS - 1 : TEXT_CHARS
}

/** Matches in order, yielding undefined between windows so a long text cannot hold the event loop. */
export async function* scan(text: string, pattern: RegExp) {
  const width = boundedRegexWidth(pattern)
  const end = searched(pattern, text)
  let next = 0
  // A bounded match starts in exactly one window; read ahead only far enough to finish it.
  for (let base = 0; base < end; base += TEXT_CHARS) {
    if (base) {
      await Bun.sleep(0)
      yield undefined
    }
    const stop = Math.min(end, base + TEXT_CHARS)
    const window = text.slice(base, Math.min(end, stop + (width ?? 1) - 1))
    pattern.lastIndex = Math.max(0, next - base)
    for (let match = pattern.exec(window); match; match = pattern.exec(window)) {
      const at = base + match.index
      if (at >= stop && stop < end) break
      if (match[0].length === 0) pattern.lastIndex++
      next = base + pattern.lastIndex
      yield { at, text: match[0] }
    }
  }
}

/** Up to 240 characters around a match, with every secret blanked. */
export function excerpt(text: string, at: number, end: number) {
  const back = Math.max(0, at - 80)
  const from = back > 0 && /[\uDC00-\uDFFF]/.test(text[back]) ? back - 1 : back
  const shown = Array.from(text.slice(from, Math.min(end, from + 480)))
    .slice(0, 240)
    .join("")
  const edge = Math.max(0, from - SECRET_MARGIN)
  const spans = OpenScience.secretSpans(text.slice(edge, from + shown.length + SECRET_MARGIN))
  const parts: string[] = []
  let cursor = 0
  for (const span of spans) {
    const start = Math.max(cursor, span.start + edge - from)
    const stop = Math.min(shown.length, span.end + edge - from)
    if (stop <= start) continue
    parts.push(shown.slice(cursor, start), "[REDACTED]")
    cursor = stop
  }
  parts.push(shown.slice(cursor))
  return {
    secret: cursor > 0,
    text: `${from ? "…" : ""}${parts.join("").replace(/\s+/g, " ")}${from + shown.length < end ? "…" : ""}`,
  }
}

export type Hit = { entry: Entry; matches: Map<string, number> }

/** The entries that match, each with the distinct strings it matched and where the first of each is. */
export async function find(entries: Entry[], pattern: RegExp, check: () => void = () => {}) {
  const hits: Hit[] = []
  let prefix = false
  for (const entry of entries) {
    check()
    if (searched(pattern, entry.text) < entry.text.length) prefix = true
    const matches = new Map<string, number>()
    for await (const match of scan(entry.text, pattern)) {
      check()
      if (!match) continue
      const key = match.text.toLowerCase()
      if (!matches.has(key)) matches.set(key, match.at)
      if (matches.size >= DISTINCT) break
    }
    if (matches.size) hits.push({ entry, matches })
  }
  return { hits, prefix }
}

/** Rarest words first, then newest first: a word that matches every step must not
 * bury the one that matches once. Each distinct match is shown once before any repeats. */
export function rank(hits: Hit[]) {
  const spread = new Map<string, number>()
  for (const hit of hits) for (const text of hit.matches.keys()) spread.set(text, (spread.get(text) ?? 0) + 1)
  const rarity = (hit: Hit) => Math.min(...hit.matches.keys().map((text) => spread.get(text)!))
  const newest = hits.toReversed()
  const seen = new Set<string>()
  const fresh = newest
    .toSorted((a, b) => rarity(a) - rarity(b))
    .flatMap((hit) => {
      const unseen = [...hit.matches].filter(([text]) => !seen.has(text))
      if (!unseen.length) return []
      for (const text of hit.matches.keys()) seen.add(text)
      return [{ entry: hit.entry, at: unseen.toSorted((a, b) => spread.get(a[0])! - spread.get(b[0])!)[0][1] }]
    })
  const first = new Set(fresh.map((hit) => hit.entry))
  return [...fresh, ...newest.filter((hit) => !first.has(hit.entry)).map(located)]
}

export const located = (hit: Hit) => ({ entry: hit.entry, at: hit.matches.values().next().value! })
