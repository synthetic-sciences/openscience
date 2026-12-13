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
  const gear = REVEAL.catchUp

  if (!state.catchUp) {
    const pressing = backlog >= gear.enterChars || age >= gear.enterAgeMs
    const severe = backlog >= gear.severeChars || age >= gear.severeAgeMs
    if (pressing && (severe || now - state.leftCatchUpAt >= gear.cooldownMs)) {
      state.catchUp = true
      state.calmSince = undefined
    }
  } else if (backlog <= gear.exitChars && age <= gear.exitAgeMs) {
    state.calmSince ??= now
    if (now - state.calmSince >= gear.calmMs) {
      state.catchUp = false
      state.leftCatchUpAt = now
    }
  } else state.calmSince = undefined

  const elapsed = Math.min(Math.max(elapsedMs, 0), REVEAL.maxFrameMs)
  const want = Math.max(REVEAL.minCps, (backlog / (state.catchUp ? gear.drainMs : REVEAL.drainMs)) * 1000)
  // Start at the wanted speed when idle; otherwise ease toward it, so a new
  // burst raises the pace over ~150 ms instead of in one jump.
  state.cps =
    state.cps === 0 || state.catchUp
      ? want
      : state.cps + (want - state.cps) * (1 - Math.exp(-elapsed / REVEAL.smoothingMs))
  state.position = Math.min(limit, state.position + Math.max(REVEAL.minCps, state.cps) * (elapsed / 1000))
  return Math.floor(state.position)
}

const HOLD_MAX = 120

/**
 * How much of a streaming text may be shown. Markup that is still open at the
 * end is held back until it closes, so `**bold` or a half-written link never
 * flashes as raw syntax: an unclosed inline code span, strong emphasis or link,
 * or a line that is starting a table row, fence or display math. A hold longer
 * than `HOLD_MAX` characters is released; the text was not markup after all.
 */
export function revealLimit(text: string, done: boolean): number {
  if (done) return text.length
  const lineStart = text.lastIndexOf("\n") + 1
  const line = text.slice(lineStart)
  let hold = text.length
  const fences = text.slice(0, lineStart).match(/^ {0,3}(?:`{3,}|~{3,})/gm)?.length ?? 0
  if (/^ {0,3}(?:`{3}|~{3}|`{1,2}$|~{1,2}$|\||\$\$)/.test(line)) hold = lineStart
  else if (fences % 2 === 0) {
    // Code inside an open fence is shown as written; only prose holds markup.
    const code = unmatched(line, "`")
    const strong = unmatched(
      line.replace(/`[^`]*`/g, (span) => " ".repeat(span.length)),
      "**",
    )
    const link = openLink(line)
    for (const at of [code, strong, link]) if (at !== undefined) hold = Math.min(hold, lineStart + at)
  }
  return text.length - hold > HOLD_MAX ? text.length : hold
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

function instant() {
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
  let raf = 0
  let previous = 0

  const tick = (now: number) => {
    const target = getText()
    const limit = revealLimit(target, done())
    const elapsed = previous ? now - previous : 1000 / 60
    previous = now
    if (instant()) state.position = limit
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
      // The source was replaced or shortened: show it as it is now.
      state.position = target.length
      state.arrivals = []
      setShown(target)
      return
    }
    noteArrival(state, limit, performance.now())
    if (instant()) {
      state.position = limit
      setShown(target.slice(0, limit))
      return
    }
    if (limit > current.length && !raf) raf = requestAnimationFrame(tick)
  })

  onCleanup(() => raf && cancelAnimationFrame(raf))
  return shown
}
