import { createHash } from "node:crypto"
import path from "node:path"

export type CodeCell = {
  key: string
  position: number
  language: string
  source: string
  hash: string
  firstLine: string
  nbformatID?: string
}

export function codeHash(source: string): string {
  const normalized = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
  return createHash("sha256").update(normalized).digest("hex")
}

function language(value: string) {
  const lower = value.toLowerCase()
  if (lower === "r" || lower === "ir") return "r"
  if (/^python(?:[\d.]+)?$/.test(lower)) return "python"
  return lower
}

function make(position: number, lang: string, source: string, nbformatID?: string): CodeCell {
  return {
    key: nbformatID ? `id:${nbformatID}` : `pos:${position}`,
    position,
    language: lang,
    source,
    hash: codeHash(source),
    firstLine: source.split("\n").find((line) => line.trim()) ?? "",
    nbformatID,
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

const multiline = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : Array.isArray(value) && value.every((line) => typeof line === "string")
      ? value.join("")
      : undefined

function ipynb(text: string): CodeCell[] {
  const parsed = (() => {
    try {
      return object(JSON.parse(text))
    } catch {
      return undefined
    }
  })()
  if (!parsed || !Array.isArray(parsed.cells)) return []
  const metadata = object(parsed.metadata)
  const kernel = object(metadata?.kernelspec)
  const lang = language(String(object(metadata?.language_info)?.name ?? kernel?.language ?? kernel?.name ?? "python"))
  const cells: CodeCell[] = []
  for (const value of parsed.cells) {
    const cell = object(value)
    if (cell?.cell_type !== "code") continue
    const source = multiline(cell.source)
    if (source === undefined) continue
    const id = typeof cell.id === "string" && cell.id ? cell.id : undefined
    cells.push(make(cells.length + 1, lang, source.replace(/\r\n/g, "\n"), id))
  }
  return cells
}

/** Mirrors the UI's parseComputationalMarkdown: only fenced `{lang ...}` chunks are code cells. */
function computational(text: string): CodeCell[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const cells: CodeCell[] = []
  for (let index = 0; index < lines.length; index++) {
    if (index === 0 && lines[index] === "---") {
      const end = lines.findIndex((line, offset) => offset > 0 && /^(---|\.\.\.)\s*$/.test(line))
      if (end > 0) {
        index = end
        continue
      }
    }
    const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[index])
    if (!opening) continue
    const fence = opening[2]
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`)
    let end = -1
    for (let offset = index + 1; offset < lines.length; offset++) {
      if (closing.test(lines[offset])) {
        end = offset
        break
      }
    }
    const chunk = /^\{([\w+-]+)(?:[\s,]+([^}]*))?\}\s*$/.exec(opening[3].trim())
    if (!chunk || end < 0) {
      index = end < 0 ? lines.length - 1 : end
      continue
    }
    cells.push(make(cells.length + 1, language(chunk[1]), lines.slice(index + 1, end).join("\n")))
    index = end
  }
  return cells
}

export function parseCodeCells(file: string, text: string): CodeCell[] {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".ipynb") return ipynb(text)
  if (ext === ".qmd" || ext === ".rmd") return computational(text)
  return []
}

type Pair = { before?: CodeCell; after?: CodeCell }

/** Order-preserving matches of equal hashes between the listed index sets. */
function lcs(before: CodeCell[], after: CodeCell[], bi: number[], ai: number[]): Array<[number, number]> {
  const n = bi.length
  const m = ai.length
  const table = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i][j] =
        before[bi[i]].hash === after[ai[j]].hash ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
  const out: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[bi[i]].hash === after[ai[j]].hash) out.push([bi[i++], ai[j++]])
    else if (table[i + 1][j] >= table[i][j + 1]) i++
    else j++
  }
  return out
}

type Grams = { counts: Map<string, number>; total: number }
/** A source prepared for similarity once per cell: whitespace collapsed, bigrams counted, unigrams on demand. */
type Prepared = { text: string; two: Grams; one?: Grams }

function count(text: string, n: number): Grams {
  const counts = new Map<string, number>()
  let total = 0
  for (let i = 0; i + n <= text.length; i++) {
    const gram = text.slice(i, i + n)
    counts.set(gram, (counts.get(gram) ?? 0) + 1)
    total++
  }
  return { counts, total }
}

function prepare(source: string): Prepared {
  const text = source.replace(/\s+/g, " ").trim()
  return { text, two: count(text, 2) }
}

/** Character-bigram Dice similarity of two sources (unigrams when either is shorter than 2 chars). */
function similarity(a: Prepared, b: Prepared): number {
  const short = Math.min(a.text.length, b.text.length) < 2
  const x = short ? (a.one ??= count(a.text, 1)) : a.two
  const y = short ? (b.one ??= count(b.text, 1)) : b.two
  const total = x.total + y.total
  if (!total) return 0
  const [small, large] = x.counts.size <= y.counts.size ? [x, y] : [y, x]
  let overlap = 0
  for (const [k, v] of small.counts) overlap += Math.min(v, large.counts.get(k) ?? 0)
  return (2 * overlap) / total
}

/** Pairs below this similarity are reported as delete + insert rather than an edit. */
const EDIT_THRESHOLD = 0.4

/** Above this many candidate pairs in one gap, cells pair by position instead of by best total similarity. */
const MAX_GAP_PAIRS = 2500

/** Order-preserving pairing inside a gap maximising total similarity; pairs under the threshold are dropped. */
function pairGap(before: CodeCell[], after: CodeCell[], bs: number[], as: number[]): Array<[number, number]> {
  const n = bs.length
  const m = as.length
  if (!n || !m) return []
  const gb = bs.map((b) => prepare(before[b].source))
  const ga = as.map((a) => prepare(after[a].source))
  if (n * m > MAX_GAP_PAIRS) {
    // A large rewrite: pair in order, position by position, and keep the similar pairs.
    const out: Array<[number, number]> = []
    for (let k = 0; k < Math.min(n, m); k++) if (similarity(gb[k], ga[k]) >= EDIT_THRESHOLD) out.push([as[k], bs[k]])
    return out
  }
  const score = gb.map((b) => ga.map((a) => similarity(b, a)))
  const table = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const take = score[i][j] >= EDIT_THRESHOLD ? score[i][j] + table[i + 1][j + 1] : -1
      table[i][j] = Math.max(table[i + 1][j], table[i][j + 1], take)
    }
  const out: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (score[i][j] >= EDIT_THRESHOLD && table[i][j] === score[i][j] + table[i + 1][j + 1]) out.push([as[j++], bs[i++]])
    else if (table[i][j] === table[i + 1][j]) i++
    else j++
  }
  return out
}

/**
 * Pair cells across two versions: nbformat id first, then equal hash (order-preserving LCS),
 * then cells left between matched neighbours are paired in order as edits. The rest are inserts/deletes.
 */
export function alignCells(before: CodeCell[], after: CodeCell[]): Pair[] {
  const match = new Map<number, number>() // after index -> before index
  const used = new Set<number>()
  const byID = new Map<string, number>()
  before.forEach((cell, i) => {
    if (cell.nbformatID && !byID.has(cell.nbformatID)) byID.set(cell.nbformatID, i)
  })
  after.forEach((cell, j) => {
    const i = cell.nbformatID ? byID.get(cell.nbformatID) : undefined
    if (i !== undefined && !used.has(i)) {
      match.set(j, i)
      used.add(i)
    }
  })

  const restB = before.map((_, i) => i).filter((i) => !used.has(i))
  const restA = after.map((_, j) => j).filter((j) => !match.has(j))
  for (const [i, j] of lcs(before, after, restB, restA)) {
    match.set(j, i)
    used.add(i)
  }

  // Edited cells: unmatched cells between consecutive anchors pair up in order.
  const anchors = [...match.entries()].sort((a, b) => a[0] - b[0])
  let prevA = -1
  let prevB = -1
  const gap = (endA: number, endB: number) => {
    const as = []
    for (let j = prevA + 1; j < endA; j++) if (!match.has(j)) as.push(j)
    const bs = []
    for (let i = prevB + 1; i < endB; i++) if (!used.has(i)) bs.push(i)
    for (const [a, b] of pairGap(before, after, bs, as)) {
      match.set(a, b)
      used.add(b)
    }
  }
  for (const [j, i] of anchors) {
    if (i < prevB) continue // crossing id match: no gap pairing around it
    gap(j, i)
    prevA = j
    prevB = i
  }
  gap(after.length, before.length)

  const out: Pair[] = []
  let next = 0
  for (let j = 0; j < after.length; j++) {
    const i = match.get(j)
    if (i === undefined) {
      out.push({ after: after[j] })
      continue
    }
    for (; next < i; next++) if (!used.has(next)) out.push({ before: before[next] })
    out.push({ before: before[i], after: after[j] })
    next = Math.max(next, i + 1)
  }
  for (; next < before.length; next++) if (!used.has(next)) out.push({ before: before[next] })
  return out
}
