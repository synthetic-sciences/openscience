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
  if (state.position >= limit) {
    state.position = limit
    state.cps = 0
    return limit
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
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/gm

/**
 * How much of a streaming text may be shown. Markup that is still open at the
 * end is held back until it closes, so `**bold` or a half-written link never
 * flashes as raw syntax: an unclosed inline code span, strong emphasis or link,
 * or a line that is starting a table row, fence or display math. A hold longer
 * than `HOLD_MAX` characters is released; the text was not markup after all.
 *
 * The returned function is called on every frame with a growing text, so it
 * counts fence lines only in the lines completed since the previous call.
 */
export function createRevealLimit() {
  const fences = { counted: "", count: 0 }
  return (text: string, done: boolean): number => {
    if (done) return text.length
    const lineStart = text.lastIndexOf("\n") + 1
    if (!text.startsWith(fences.counted)) {
      fences.counted = ""
      fences.count = 0
    }
    fences.count += text.slice(fences.counted.length, lineStart).match(FENCE)?.length ?? 0
    fences.counted = text.slice(0, lineStart)
    const open = openMarkup(text.slice(lineStart), fences.count % 2 === 1)
    const end = open === undefined ? text.length : lineStart + open
    return text.length - end > HOLD_MAX ? text.length : end
  }
}

/** Where open markup starts in the last line, if any. */
function openMarkup(line: string, inFence: boolean): number | undefined {
  if (/^ {0,3}(?:`{3}|~{3}|`{1,2}$|~{1,2}$|\||\$\$)/.test(line)) return 0
  // Code inside an open fence is shown as written; only prose holds markup.
  if (inFence) return undefined
  const starts = [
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

/** A hidden page gets no animation frames, and reduced motion asks for none. */
function revealAtOnce() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
}

/**
 * Reveal `getText()` smoothly while it grows. `done` reports that no more text
 * will arrive, which releases held-back markup. Text that does not extend what
 * is shown (a reset or an edit) appears at once, as does text that is already
 * complete when the component mounts.
 */
export function createTypewriter(getText: () => string, done: () => boolean = () => true): () => string {
  const [shown, setShown] = createSignal(getText())
  if (isServer) return () => getText()

  const state = createRevealState(getText().length)
  const revealLimit = createRevealLimit()
  let raf = 0
  let previous = 0

  const tick = (now: number) => {
    const target = getText()
    const limit = revealLimit(target, done())
    const elapsed = previous ? now - previous : 1000 / 60
    previous = now
    if (revealAtOnce()) state.position = limit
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
    if (revealAtOnce()) {
      state.position = limit
      setShown(target.slice(0, limit))
      return
    }
    if (limit > current.length && !raf) raf = requestAnimationFrame(tick)
  })

  onCleanup(() => raf && cancelAnimationFrame(raf))
  return shown
}
