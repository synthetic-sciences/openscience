import { expect, test } from "bun:test"
import { parseMarkdown, splitMarkdownBlocks } from "../context/marked"
import { morphMarkdownNode, prepareMarkdown, reconcileMarkdown, sanitize } from "./markdown"
import { createBlockStream, createStreamView } from "./markdown-blocks"
import { createRevealLimit, createRevealState, noteArrival, stepReveal } from "./typewriter"
import recorded from "./fixtures/stream-arrivals.json"

const FRAME = 1000 / 60
const labels = { copy: "Copy", copied: "Copied" }
const render = async (markdown: string) => sanitize(await parseMarkdown(markdown), markdown)
const prepare = (html: string) => Array.from(prepareMarkdown(html, { labels }).childNodes)

/** The recorded reply's rhythm (gaps between bursts and burst sizes),
 * repeated in order until it has delivered `length` characters. */
function longTrace(length: number): [number, number][] {
  const bursts: { at: number; size: number }[] = []
  for (const [at, total] of recorded.arrivals as [number, number][]) {
    const last = bursts.at(-1)
    const before = bursts.reduce((sum, burst) => sum + burst.size, 0)
    if (last?.at === at) last.size += total - before
    else bursts.push({ at, size: total - before })
  }
  const gaps = bursts.slice(1).map((burst, index) => burst.at - bursts[index].at)
  const trace: [number, number][] = []
  for (let index = 0, at = 0, total = 0; total < length; index++) {
    total = Math.min(length, total + bursts[index % bursts.length].size)
    trace.push([at, total])
    at += gaps[index % gaps.length]
  }
  return trace
}

test("a long reply replayed at the recorded rhythm reveals steadily and renders each settled block once", async () => {
  const text = await Bun.file(new URL("./fixtures/long-reply.md", import.meta.url)).text()
  const trace = longTrace(text.length)
  const largestBlock = Math.max(...(await splitMarkdownBlocks(text))!.map((block) => block.length))
  expect(largestBlock * 4).toBeLessThan(text.length)

  const parsed: number[] = []
  const stream = createBlockStream(
    async (markdown) => {
      parsed.push(markdown.length)
      return render(markdown)
    },
    async (markdown) => {
      parsed.push(markdown.length)
      return splitMarkdownBlocks(markdown)
    },
  )
  const container = document.createElement("div")
  const view = createStreamView(container, prepare, morphMarkdownNode)
  const limit = createRevealLimit()
  const state = createRevealState(0)

  const steps: { added: number; waiting: number; catchUp: boolean }[] = []
  const updates: { at: number; added: number; parsed: number; renders: number; settled: number; live: boolean }[] = []
  const generations = new Set<number>()
  let next = 0
  let arrived = 0
  let shown = 0
  let settled = 0
  for (let at = 0; shown < text.length; at += FRAME) {
    while (next < trace.length && trace[next][0] <= at) {
      arrived = trace[next][1]
      noteArrival(state, limit(text.slice(0, arrived), false), trace[next][0])
      next++
    }
    const max = limit(text.slice(0, arrived), next === trace.length)
    const count = stepReveal(state, max, at, FRAME)
    steps.push({ added: count - shown, waiting: max - shown, catchUp: state.catchUp })
    if (count === shown) continue
    const calls = parsed.length
    const frame = await stream.update(text.slice(0, count))
    view.apply(frame)
    const work = parsed.slice(calls)
    updates.push({
      at,
      added: count - shown,
      parsed: work.reduce((sum, length) => sum + length, 0),
      // The first call of an update splits the unsettled tail; the rest render.
      renders: work.length - 1,
      settled: frame.settled.length - settled,
      live: frame.live !== "",
    })
    generations.add(frame.generation)
    settled = frame.settled.length
    shown = count
  }

  // Render work per update is bounded by the block being written, never the message.
  for (const update of updates) expect(update.parsed).toBeLessThanOrEqual(2 * (largestBlock + update.added))
  // Each settled block is rendered exactly once; every other render is the live block.
  expect(generations.size).toBe(1)
  for (const update of updates) expect(update.renders).toBe(update.settled + (update.live ? 1 : 0))
  expect(updates.reduce((sum, update) => sum + update.settled, 0)).toBe(settled)
  expect(settled).toBeGreaterThan(40)

  const steady = steps.filter((step) => !step.catchUp)
  expect(Math.max(...steady.map((step) => step.added))).toBeLessThanOrEqual(8)
  expect(steady.filter((step) => step.waiting >= 5 && step.added === 0)).toHaveLength(0)

  const whole = document.createElement("div")
  reconcileMarkdown(whole, prepareMarkdown(await render(text), { labels }))
  expect(container.innerHTML).toBe(whole.innerHTML)

  // Reveal-rate variation: characters per 100 ms window while text arrives.
  const end = trace.at(-1)![0]
  const windows = Array.from({ length: Math.floor(end / 100) }, (_, index) =>
    updates
      .filter((update) => update.at >= index * 100 && update.at < (index + 1) * 100)
      .reduce((sum, update) => sum + update.added, 0),
  )
  const mean = windows.reduce((sum, value) => sum + value, 0) / windows.length
  const deviation = Math.sqrt(windows.reduce((sum, value) => sum + (value - mean) ** 2, 0) / windows.length)
  console.log(
    `stream replay: ${text.length} characters, ${updates.length} updates, ${steps.length - steady.length} catch-up frames, ` +
      `reveal-rate variation ${(deviation / mean).toFixed(2)} per 100 ms`,
  )
}, 120_000)
