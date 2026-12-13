#!/usr/bin/env bun
/**
 * Compare two scenario results and print a Markdown table.
 *
 *   bun tooling/perf/compare.ts base.json head.json [--title "Linux"] [--threshold 0.25]
 *
 * Steps are compared by median. A step is flagged when the head median is
 * slower than the base by more than the threshold AND by more than 20 ms, so
 * millisecond jitter on fast steps does not raise flags. Server-side request
 * durations are listed for context only: they start when a handler starts, so
 * they leave out the time a request waited behind another one. The step times
 * are the client's wall clock and include that wait.
 *
 * Exit code is always 0; flags are for people to read, not a gate.
 */
import { parseArgs } from "node:util"
import type { Result } from "./scenario"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { title: { type: "string" }, threshold: { type: "string", default: "0.25" } },
})
if (positionals.length !== 2) {
  console.error("usage: compare.ts base.json head.json [--title name] [--threshold 0.25]")
  process.exit(2)
}

const [base, head] = (await Promise.all(positionals.map((file) => Bun.file(file).json()))) as [Result, Result]
const threshold = Number(values.threshold)

function median(list: number[] | undefined) {
  if (!list?.length) return undefined
  const sorted = [...list].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const ms = (value: number | undefined) => (value === undefined ? "–" : `${Math.round(value)} ms`)

function change(before: number | undefined, after: number | undefined) {
  if (before === undefined || after === undefined) return { text: "–", flag: false }
  const delta = after - before
  const ratio = before > 0 ? delta / before : 0
  const flag = ratio > threshold && delta > 20
  const faster = before > 0 && after > 0 && before / after >= 1.5 ? ` (${(before / after).toFixed(1)}× faster)` : ""
  const sign = delta >= 0 ? "+" : "−"
  return { text: `${sign}${Math.round(Math.abs(delta))} ms${faster}`, flag }
}

const lines: string[] = []
lines.push(`### ${values.title ?? `${head.meta.platform}-${head.meta.arch}`}`)
lines.push("")
lines.push(
  `Median of ${base.meta.runs} base and ${head.meta.runs} head runs, ${head.meta.mode} mode, Bun ${head.meta.bun}. ` +
    `⚠️ marks a step more than ${Math.round(threshold * 100)}% and 20 ms slower than base.`,
)
lines.push("")
lines.push("| Step | Base | Head | Change |")
lines.push("| --- | ---: | ---: | --- |")
let flagged = 0
for (const name of new Set([...Object.keys(base.steps), ...Object.keys(head.steps)])) {
  const before = median(base.steps[name])
  const after = median(head.steps[name])
  const diff = change(before, after)
  if (diff.flag) flagged++
  lines.push(`| ${diff.flag ? "⚠️ " : ""}${name} | ${ms(before)} | ${ms(after)} | ${diff.text} |`)
}

const counters = new Set([...Object.keys(base.counters), ...Object.keys(head.counters)])
if (counters.size) {
  lines.push("")
  lines.push("| Count per run | Base | Head |")
  lines.push("| --- | ---: | ---: |")
  for (const name of counters) {
    lines.push(`| ${name} | ${median(base.counters[name]) ?? "–"} | ${median(head.counters[name]) ?? "–"} |`)
  }
}

const slowest = Object.entries(head.requests)
  .map(([route, list]) => ({ route, after: median(list)!, before: median(base.requests[route]) }))
  .sort((a, b) => b.after - a.after)
  .slice(0, 10)
lines.push("")
lines.push("<details><summary>Slowest requests (server-side, head)</summary>")
lines.push("")
lines.push("| Request | Base | Head |")
lines.push("| --- | ---: | ---: |")
for (const row of slowest) lines.push(`| \`${row.route}\` | ${ms(row.before)} | ${ms(row.after)} |`)
lines.push("")
lines.push("</details>")
lines.push("")
lines.push(flagged ? `**${flagged} step(s) slower than base.**` : "No step is slower than base.")

console.log(lines.join("\n"))
