import { createEffect, createSignal, onCleanup, untrack } from "solid-js"
import { isServer } from "solid-js/web"

/**
 * Reveal policy for streamed replies, after Codex's two-gear stream
 * controller (codex-rs/tui/src/streaming), adapted from lines to characters.
 *
 * Providers deliver text in bursts (a few characters every 50-100 ms). Shown
 * as it arrives, or released in words at 30 updates a second, the text moves
 * in visible jerks. Instead the reveal advances on every animation frame at a
 * speed that eases toward "show the backlog within `drainMs`", so each frame
 * adds a few characters and the pace follows the model without its jitter.
 *
 * When the backlog grows past what the steady pace can absorb (a long burst,
 * a slow frame), catch-up drains it quickly. It ends only after the backlog has
 * stayed small for `calmMs`, and cannot start again within `cooldownMs` unless
 * the backlog is severe, so the speed does not flap between gears.
 */
export const REVEAL = {
  drainMs: 250,
  smoothingMs: 150,
  minCps: 20,
  catchUp: {
    drainMs: 100,
    enterChars: 1200,
    enterAgeMs: 750,
    exitChars: 200,
    exitAgeMs: 300,
    calmMs: 250,
    cooldownMs: 250,
    severeChars: 3000,
    severeAgeMs: 1500,
  },
  maxFrameMs: 250,
  // An open `$$` block is held until its closing line, so the math body does
  // not show as a paragraph first. Real formulas are far shorter; a block this
  // long was never closed, and holding it longer would stall the reply.
  displayMathMax: 2000,
} as const

export type RevealState = {
  /** Characters shown, fractional between frames. */
  position: number
  cps: number
  catchUp: boolean
  calmSince: number | undefined
  leftCatchUpAt: number
  /** When each length of text first became showable, oldest first. Text
   * held back as open markup counts from its release, not its arrival, so a
   * released table row does not look late and trigger catch-up. */
  arrivals: { length: number; at: number }[]
}

export function createRevealState(shown: number): RevealState {
  return { position: shown, cps: 0, catchUp: false, calmSince: undefined, leftCatchUpAt: -Infinity, arrivals: [] }
}

export function noteArrival(state: RevealState, length: number, now: number) {
  const last = state.arrivals.at(-1)
  if (length > (last?.length ?? state.position)) state.arrivals.push({ length, at: now })
}

/** Advance the reveal by one frame toward `limit`; returns characters shown. */
export function stepReveal(state: RevealState, limit: number, now: number, elapsedMs: number): number {
  // The limit can drop below what is shown: a shown `*` that becomes `**`
  // opens strong emphasis. Taking text back would flicker, so wait instead.
  if (state.position >= limit) {
    state.cps = 0
    return Math.floor(state.position)
  }
  const shown = Math.floor(state.position)
  while (state.arrivals.length > 0 && state.arrivals[0].length <= shown) state.arrivals.shift()
  const backlog = limit - state.position
  const age = state.arrivals.length > 0 ? now - state.arrivals[0].at : 0
  shiftGear(state, backlog, age, now)

  const elapsed = Math.min(Math.max(elapsedMs, 0), REVEAL.maxFrameMs)
  const targetCps = Math.max(
    REVEAL.minCps,
    (backlog / (state.catchUp ? REVEAL.catchUp.drainMs : REVEAL.drainMs)) * 1000,
  )
  // Start at the target speed when idle; otherwise ease toward it, so a new
  // burst raises the pace over ~150 ms instead of in one jump.
  state.cps =
    state.cps === 0 || state.catchUp
      ? targetCps
      : state.cps + (targetCps - state.cps) * (1 - Math.exp(-elapsed / REVEAL.smoothingMs))
  state.position = Math.min(limit, state.position + Math.max(REVEAL.minCps, state.cps) * (elapsed / 1000))
  return Math.floor(state.position)
}

function shiftGear(state: RevealState, backlog: number, age: number, now: number) {
  const thresholds = REVEAL.catchUp
  if (!state.catchUp) {
    const pressing = backlog >= thresholds.enterChars || age >= thresholds.enterAgeMs
    const severe = backlog >= thresholds.severeChars || age >= thresholds.severeAgeMs
    if (!pressing || (!severe && now - state.leftCatchUpAt < thresholds.cooldownMs)) return
    state.catchUp = true
    state.calmSince = undefined
    return
  }
  if (backlog > thresholds.exitChars || age > thresholds.exitAgeMs) {
    state.calmSince = undefined
    return
  }
  state.calmSince ??= now
  if (now - state.calmSince < thresholds.calmMs) return
  state.catchUp = false
  state.leftCatchUpAt = now
}

const HOLD_MAX = 120
const FENCE = /^ {0,3}(`{3,}|~{3,})/
/** A line that opens or closes display math. */
const MATH = /^ {0,3}\$\$$/
const TABLE_ROW = /^ {0,3}\|/
/** A line that may still become a table's delimiter row, such as `|--`. */
const DELIMITER_PREFIX = /^ {0,3}\|?[ \t:|-]*$/
/** A line that may still become an ordered-list marker, such as `2` or `2.`. */
const LIST_NUMBER = /^[ \t]*\d{1,9}[.)]?$/

/** How much of a streaming text may be shown, given whether it is complete. */
export type RevealLimit = (text: string, done: boolean) => number

/**
 * How much of a streaming text may be shown. Markup that is still open at the
 * end is held back until it closes, so `**bold` or a half-written link never
 * flashes as raw syntax: an unclosed inline code span, strong emphasis or link,
 * a trailing `*` or `_` that may still double, or a line that is starting a
 * table row, fence, display math or ordered-list item. A hold longer than
 * `HOLD_MAX` characters is released; the text was not markup after all. An
 * open display math block is held whole, up to `REVEAL.displayMathMax`.
 *
 * The returned function is called on every frame with a growing text, so it
 * scans for fence and math lines only in the lines completed since the
 * previous call.
 */
export function createRevealLimit(): RevealLimit {
  const blocks: Blocks = { counted: "", fence: undefined, math: undefined }
  return (text: string, done: boolean): number => {
    if (done) return text.length
    const lineStart = text.lastIndexOf("\n") + 1
    if (!text.startsWith(blocks.counted)) {
      blocks.counted = ""
      blocks.fence = undefined
      blocks.math = undefined
    }
    for (let at = blocks.counted.length; at < lineStart;) {
      const next = text.indexOf("\n", at) + 1
      scanLine(blocks, text.slice(at, next - 1), at)
      at = next
    }
    blocks.counted = text.slice(0, lineStart)
    if (blocks.math !== undefined && text.length - blocks.math <= REVEAL.displayMathMax) return blocks.math
    const inFence = blocks.fence !== undefined
    const open = openMarkup(text.slice(lineStart), inFence)
    const header = inFence ? undefined : tableHeader(text, lineStart)
    const end = header ?? (open === undefined ? text.length : lineStart + open)
    return text.length - end > HOLD_MAX ? text.length : end
  }
}

type Blocks = {
  counted: string
  /** The open fence's marker run, such as "```". */
  fence: string | undefined
  /** Where the open display math block starts. */
  math: number | undefined
}

/** Track whether a complete line leaves a code fence or display math open.
 * `$$` in code is code, and a fence marker inside math is part of the math.
 * A fence closes only on a run of its own marker at least as long, so a
 * ``` line inside a ~~~ fence is code. */
function scanLine(blocks: Blocks, line: string, at: number) {
  if (blocks.math !== undefined) {
    if (MATH.test(line)) blocks.math = undefined
    return
  }
  const run = FENCE.exec(line)?.[1]
  if (blocks.fence !== undefined) {
    if (run && run[0] === blocks.fence[0] && run.length >= blocks.fence.length) blocks.fence = undefined
    return
  }
  if (run) {
    blocks.fence = run
    return
  }
  if (MATH.test(line)) blocks.math = at
}

/**
 * Where the last complete line starts, when it is the first row of a table
 * whose delimiter row is still being written. Until the delimiter arrives the
 * row would render as a paragraph of pipes, then jump into a table.
 */
function tableHeader(text: string, lineStart: number): number | undefined {
  if (lineStart === 0 || !DELIMITER_PREFIX.test(text.slice(lineStart))) return undefined
  const start = text.lastIndexOf("\n", lineStart - 2) + 1
  if (!TABLE_ROW.test(text.slice(start, lineStart - 1))) return undefined
  // A row after another row is a body row (or the delimiter): the table is already shown.
  const before = text.slice(text.lastIndexOf("\n", start - 2) + 1, Math.max(start - 1, 0))
  return start > 0 && TABLE_ROW.test(before) ? undefined : start
}

/** Where open markup starts in the last line, if any. */
function openMarkup(line: string, inFence: boolean): number | undefined {
  if (/^ {0,3}(?:`{3}|~{3}|`{1,2}$|~{1,2}$|\||\$\$)/.test(line)) return 0
  // Code inside an open fence is shown as written; only prose holds markup.
  if (inFence) return undefined
  // A bare number after a list would settle that list on its own, tight, and
  // the final render would merge it with the next item into one loose list.
  if (LIST_NUMBER.test(line)) return 0
  const starts = [
    // A lone `*` or `_` that may still open emphasis can become `**`, which is
    // then held; shown now, it would stay on screen as raw text while the rest
    // waits. One after other text closes a run and is shown.
    /(?:^|\s)[*_]$/.test(line) ? line.length - 1 : undefined,
    unmatched(line, "`"),
    unmatched(
      line.replace(/`[^`]*`/g, (span) => " ".repeat(span.length)),
      "**",
    ),
    openLink(line),
  ].filter((at) => at !== undefined)
  return starts.length > 0 ? Math.min(...starts) : undefined
}

function unmatched(line: string, marker: string): number | undefined {
  let open: number | undefined
  for (let at = line.indexOf(marker); at !== -1; at = line.indexOf(marker, at + marker.length))
    open = open === undefined ? at : undefined
  return open
}

function openLink(line: string): number | undefined {
  const start = line.lastIndexOf("[")
  if (start === -1) return undefined
  const rest = line.slice(start)
  const close = rest.indexOf("]")
  if (close === -1) return start
  if (close + 1 === rest.length) return start
  if (rest[close + 1] !== "(") return undefined
  return rest.indexOf(")", close) === -1 ? start : undefined
}

// Built on first use and kept: `matches` follows the setting, and building the
// query on every frame costs a style lookup each time.
const reducedMotion: { query?: MediaQueryList | null } = {}

/** A hidden page gets no animation frames, and reduced motion asks for none. */
function revealAtOnce() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true
  if (!("query" in reducedMotion))
    reducedMotion.query = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null
  return reducedMotion.query?.matches ?? false
}

/**
 * Reveal `getText()` smoothly while it grows. `done` reports that no more text
 * will arrive, which releases held-back markup. Text that does not extend what
 * is shown (a reset or an edit) appears at once, as does text that is already
 * complete when the component mounts.
 */
export function createTypewriter(getText: () => string, done: () => boolean = () => true): () => string {
  if (isServer) return () => getText()

  // A body mounted mid-stream starts at the held limit, so it does not open on
  // raw markup. Text already complete shows whole (the limit is its length),
  // and so does all text when nothing animates.
  const revealLimit = createRevealLimit()
  const initial = getText()
  const [shown, setShown] = createSignal(revealAtOnce() ? initial : initial.slice(0, revealLimit(initial, done())))
  const state = createRevealState(shown().length)
  let raf = 0
  let previous = 0

  /** Jump to `limit` when `revealAtOnce`; reports whether it did. */
  const jumpIfAtOnce = (limit: number) => {
    if (!revealAtOnce()) return false
    state.position = Math.max(state.position, limit)
    return true
  }

  const tick = (now: number) => {
    const target = getText()
    const limit = revealLimit(target, done())
    const elapsed = previous ? now - previous : 1000 / 60
    previous = now
    jumpIfAtOnce(limit)
    const count = stepReveal(state, limit, now, elapsed)
    setShown(target.slice(0, count))
    raf = count < limit ? requestAnimationFrame(tick) : 0
    if (!raf) previous = 0
  }

  createEffect(() => {
    const target = getText()
    const limit = revealLimit(target, done())
    const current = untrack(shown)
    if (!target.startsWith(current)) {
      state.position = target.length
      state.arrivals = []
      setShown(target)
      return
    }
    noteArrival(state, limit, performance.now())
    if (jumpIfAtOnce(limit)) {
      setShown(target.slice(0, Math.floor(state.position)))
      return
    }
    if (limit > current.length && !raf) raf = requestAnimationFrame(tick)
  })

  onCleanup(() => raf && cancelAnimationFrame(raf))
  return shown
}
