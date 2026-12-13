import { describe, expect, test } from "bun:test"
import { createRevealLimit, createRevealState, noteArrival, REVEAL, stepReveal } from "./typewriter"
import { splitMarkdownBlocks } from "../context/marked"
import recorded from "./fixtures/stream-arrivals.json"

const FRAME = 1000 / 60

type Frame = { at: number; arrived: number; shown: number; catchUp: boolean }

/** Run the reveal at 60 frames a second against arrival times. */
function replay(arrivals: readonly (readonly [number, number])[], tailMs = 2000): Frame[] {
  const state = createRevealState(0)
  const frames: Frame[] = []
  const end = (arrivals.at(-1)?.[0] ?? 0) + tailMs
  let next = 0
  let arrived = 0
  for (let at = 0; at <= end; at += FRAME) {
    while (next < arrivals.length && arrivals[next][0] <= at) {
      arrived = arrivals[next][1]
      noteArrival(state, arrived, arrivals[next][0])
      next++
    }
    const shown = stepReveal(state, arrived, at, FRAME)
    frames.push({ at, arrived, shown, catchUp: state.catchUp })
  }
  return frames
}

/** Characters added by each frame, paired with what was waiting before it. */
function steps(frames: Frame[]) {
  return frames.slice(1).map((frame, index) => ({
    added: frame.shown - frames[index].shown,
    waiting: frame.arrived - frames[index].shown,
  }))
}

describe("reveal on a recorded stream", () => {
  const arrivals = recorded.arrivals as [number, number][]
  const frames = replay(arrivals)

  test("never shows text that has not arrived, and never goes back", () => {
    for (const frame of frames) expect(frame.shown).toBeLessThanOrEqual(frame.arrived)
    for (const { added } of steps(frames)) expect(added).toBeGreaterThanOrEqual(0)
  })

  test("moves a few characters on every frame instead of in jumps", () => {
    expect(Math.max(...steps(frames).map((step) => step.added))).toBeLessThanOrEqual(8)
    // While at least five characters wait, every frame shows more.
    expect(steps(frames).filter((step) => step.waiting >= 5 && step.added === 0)).toHaveLength(0)
  })

  test("stays in the steady gear at a normal model pace", () => {
    expect(frames.some((frame) => frame.catchUp)).toBe(false)
  })

  test("finishes soon after the last text arrives", () => {
    const last = arrivals.at(-1)!
    const done = frames.find((frame) => frame.at >= last[0] && frame.shown === last[1])
    expect(done).toBeDefined()
    expect(done!.at - last[0]).toBeLessThan(500)
  })
})

describe("catch-up", () => {
  test("a large burst drains quickly, then the steady gear returns", () => {
    const frames = replay([
      [0, 20],
      [100, 4020],
      [1500, 4040],
    ])
    const burst = frames.filter((frame) => frame.at >= 100)
    expect(burst.some((frame) => frame.catchUp)).toBe(true)
    const caught = burst.find((frame) => frame.shown === 4020)
    // About 0.8 s for 4,000 characters; the steady gear alone would take ~1.7 s.
    expect(caught!.at - 100).toBeLessThan(1000)
    expect(frames.at(-1)!.catchUp).toBe(false)
    expect(frames.at(-1)!.shown).toBe(4040)
  })

  test("does not flap between gears on a backlog hovering near the threshold", () => {
    const arrivals: [number, number][] = []
    let total = 0
    for (let at = 0; at < 6000; at += 50) arrivals.push([at, (total += at % 400 === 0 ? 1300 : 10)])
    const frames = replay(arrivals)
    let switches = 0
    for (let index = 1; index < frames.length; index++)
      if (frames[index].catchUp !== frames[index - 1].catchUp) switches++
    // A stay in catch-up lasts at least calmMs and is followed by at least cooldownMs.
    const cycle = REVEAL.catchUp.calmMs + REVEAL.catchUp.cooldownMs
    expect(switches).toBeLessThanOrEqual(Math.ceil(6000 / cycle) * 2)
  })
})

test("text released from a hold counts from its release, not its arrival", () => {
  const state = createRevealState(0)
  noteArrival(state, 10, 0)
  for (let at = 0; at < 1000; at += FRAME) stepReveal(state, 10, at, FRAME)
  // A held table row of 300 characters is released after a second.
  noteArrival(state, 310, 1000)
  const shown = stepReveal(state, 310, 1000 + FRAME, FRAME)
  expect(state.catchUp).toBe(false)
  expect(shown - 10).toBeLessThanOrEqual(25)
})

test("the shown position never goes back when the limit drops", () => {
  // "Some *" was shown; the next character makes it "Some **", whose limit is 5.
  const state = createRevealState(6)
  expect(stepReveal(state, 5, 0, FRAME)).toBe(6)
  expect(state.position).toBe(6)
  noteArrival(state, 12, FRAME)
  expect(stepReveal(state, 12, 2 * FRAME, FRAME)).toBeGreaterThanOrEqual(6)
})

const revealLimit = (text: string, done: boolean) => createRevealLimit()(text, done)

describe("revealLimit", () => {
  test("shows everything once the text is complete", () => {
    expect(revealLimit("Some **bold", true)).toBe(11)
  })

  test("holds back open inline markup", () => {
    expect(revealLimit("Some **bold", false)).toBe(5)
    expect(revealLimit("Use `npm", false)).toBe(4)
    expect(revealLimit("See [the notes](https://exa", false)).toBe(4)
    expect(revealLimit("See [the notes", false)).toBe(4)
  })

  test("shows closed markup and plain brackets", () => {
    expect(revealLimit("Some **bold** text", false)).toBe(18)
    expect(revealLimit("`a` and `b`", false)).toBe(11)
    expect(revealLimit("an [1] aside", false)).toBe(12)
    expect(revealLimit("**", false)).toBe(0)
  })

  test("holds a line that starts a table row, fence or display math", () => {
    expect(revealLimit("Intro\n| a | b", false)).toBe(6)
    expect(revealLimit("Intro\n```py", false)).toBe(6)
    expect(revealLimit("Intro\n``", false)).toBe(6)
    expect(revealLimit("Intro\n$$", false)).toBe(6)
    expect(revealLimit("Intro\n`code` first", false)).toBe(18)
  })

  test("holds a table header row until its delimiter row has arrived", () => {
    expect(revealLimit("Intro\n| a | b |\n|--", false)).toBe(6)
    expect(revealLimit("Intro\n| a | b |\n", false)).toBe(6)
    expect(revealLimit("| a | b |\n|--", false)).toBe(0)
    // Once the delimiter row is complete, the table shows; body rows are not held.
    const table = "Intro\n| a | b |\n|---|---|\n"
    expect(revealLimit(table, false)).toBe(table.length)
    expect(revealLimit(`${table}| 1 | 2 |\n`, false)).toBe(table.length + 10)
    // A pipe line followed by prose was not a table header.
    expect(revealLimit("Intro\n| a\nthen prose", false)).toBe(20)
    // Code in an open fence is not a table.
    expect(revealLimit("```\n| a |\n", false)).toBe(10)
  })

  test("the table header hold is bounded like any other", () => {
    const header = `| ${"wide column | ".repeat(12)}\n`
    expect(revealLimit(`Intro\n${header}|--`, false)).toBe(6 + header.length + 3)
  })

  test("code inside an open fence is shown as written", () => {
    const text = "```py\nx = a ** 2 + b[0"
    expect(revealLimit(text, false)).toBe(text.length)
  })

  test("releases a hold that grew too long to be markup", () => {
    const text = "a stray ` then " + "words ".repeat(30)
    expect(revealLimit(text, false)).toBe(text.length)
  })

  test("holds a last line that may still become an ordered-list marker", () => {
    expect(revealLimit("1. a\n\n2", false)).toBe(6)
    expect(revealLimit("1. a\n\n  12)", false)).toBe(6)
    expect(revealLimit("1. a\n\n2. b", false)).toBe(10)
    expect(revealLimit("1. a\n\n2 apples", false)).toBe(14)
  })

  test("an ordered list streamed char by char never settles a list the final render merges", async () => {
    const text = "1. a\n\n2. b\n\nAfter"
    const ends = (blocks: string[]) => blocks.map((_, index) => blocks.slice(0, index + 1).join("").length)
    const final = new Set(ends((await splitMarkdownBlocks(text))!))
    const limit = createRevealLimit()
    for (let end = 1; end <= text.length; end++) {
      const shown = text.slice(0, limit(text.slice(0, end), false))
      expect(shown).not.toMatch(/(?:^|\n)[ \t]*\d+[.)]?$/)
      const settled = ends((await splitMarkdownBlocks(shown)) ?? [shown]).slice(0, -1)
      for (const boundary of settled) expect(final.has(boundary)).toBe(true)
    }
  })

  test("holds an open display math block until its closing line", () => {
    const limit = createRevealLimit()
    expect(limit("Intro\n\n$$\n", false)).toBe(7)
    expect(limit("Intro\n\n$$\nx^2\n", false)).toBe(7)
    expect(limit("Intro\n\n$$\nx^2\n$$", false)).toBe(7)
    expect(limit("Intro\n\n$$\nx^2\n$$\n", false)).toBe(17)
    expect(revealLimit("Intro\n\n$$\nx^2\n", false)).toBe(7)
    // `$$` in a code fence is code, not math.
    expect(revealLimit("```\n$$\n```\nafter", false)).toBe(16)
  })

  test("releases an open display math block that grew past its bound", () => {
    const body = "x + ".repeat(REVEAL.displayMathMax / 4) + "\n"
    const text = `Intro\n\n$$\n${body}`
    expect(revealLimit(text, false)).toBe(text.length)
  })

  test("holds a trailing emphasis marker that may still double", () => {
    expect(revealLimit("Some *", false)).toBe(5)
    expect(revealLimit("Some _", false)).toBe(5)
    expect(revealLimit("Some *em* and", false)).toBe(13)
    expect(revealLimit("Intro\n* ", false)).toBe(8)
    expect(revealLimit("Some *", true)).toBe(6)
    expect(revealLimit("```\na *", false)).toBe(7)
  })

  test("a closing emphasis run shows in full while streaming", () => {
    expect(revealLimit("See **bold**", false)).toBe(12)
    expect(revealLimit("**Note:**", false)).toBe(9)
    expect(revealLimit("__x__", false)).toBe(5)
    expect(revealLimit("Some *", false)).toBe(5)
    expect(revealLimit("*", false)).toBe(0)
  })

  test("only a `$$` line indented up to three spaces opens display math", () => {
    const indented = "Intro\n\n    $$\nx\n"
    expect(revealLimit(indented, false)).toBe(indented.length)
    const tabbed = "Intro\n\n\t$$\nx\n"
    expect(revealLimit(tabbed, false)).toBe(tabbed.length)
    expect(revealLimit("Intro\n\n   $$\nx\n", false)).toBe(7)
  })

  test("a fence closes only on its own marker, at least as long", () => {
    expect(revealLimit("~~~\n```\n$$\nx\n", false)).toBe(13)
    expect(revealLimit("````\n```\n$$\nx\n", false)).toBe(14)
    // A longer run of the same marker closes it, so the `$$` after it is math.
    expect(revealLimit("~~~\nx\n~~~~\n$$\nx\n", false)).toBe(11)
  })

  test("a reused limit counts fences incrementally and agrees with a fresh one", async () => {
    const text = await Bun.file(new URL("./fixtures/long-reply.md", import.meta.url)).text()
    const limit = createRevealLimit()
    for (let end = 0; end <= text.length; end += 7) {
      const prefix = text.slice(0, end)
      expect(limit(prefix, false)).toBe(revealLimit(prefix, false))
    }
    // A text that does not extend the previous one is counted from scratch.
    const fenced = "```py\nx = a ** 2"
    expect(limit(fenced, false)).toBe(fenced.length)
    expect(limit("Intro **bold", false)).toBe(6)
  })
})
