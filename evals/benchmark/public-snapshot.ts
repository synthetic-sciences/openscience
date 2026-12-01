import path from "node:path"
import { fileURLToPath } from "node:url"
import { SNAPSHOT, NUMBERS } from "../../frontend/landing/src/data/benchmark"
import { summarize, type Campaign, type Attempt } from "./results"

const root = fileURLToPath(new URL("../../frontend/landing/", import.meta.url))
const svg = await Bun.file(path.join(root, "src/data/benchmark/polar.svg")).text()
const records = Array.from(svg.matchAll(/<title>([^<]+)<\/title>/g), (match) => match[1])
const regraded = new Set<string>()
const attempts: Attempt[] = records.map((title) => {
  const match = /^([a-z0-9-]+): (solved|not solved), (?:(\d+(?:\.\d+)?) h|(regraded, time not recorded))$/.exec(title)
  if (!match) throw new Error("Unexpected public time label: " + title)
  if (match[4]) regraded.add(match[1])
  return {
    task: match[1],
    attempt: 1,
    outcome: match[2] === "solved" ? "passed" : "failed",
    elapsedMs: match[3] ? Math.round(Number(match[3]) * 3_600_000) : null,
    tokens: null,
    costUsd: null,
    costSource: "unknown",
  }
})
const campaign: Campaign = {
  protocol: {
    dataset: "Terminal-Bench Science",
    revision: "61328d9",
    scorer: "Benchmark verifier, including the two documented regrades",
    attemptsPerTask: 1,
    timeLimitMs: 8 * 3_600_000,
    budgetUsd: null,
    tasks: Object.fromEntries(attempts.map((row) => [row.task, "unclassified"])),
  },
  configuration: { variant: "OpenScience", revision: SNAPSHOT.openscience, model: "GPT-6 Astra", route: "unknown" },
  attempts,
}
const summary = summarize(campaign)
if (
  summary.tasks !== NUMBERS.tbs_n ||
  Math.round((1000 * summary.successfulTasks) / summary.tasks) / 10 !== NUMBERS.tbs_pct
)
  throw new Error("The exported attempt table disagrees with the published score.")
const csv =
  [
    "task,attempt,outcome,elapsed_hours,regraded,tokens,cost_usd,cost_source",
    ...attempts.map((row) =>
      [
        row.task,
        row.attempt,
        row.outcome,
        row.elapsedMs === null ? "" : (row.elapsedMs / 3_600_000).toFixed(2),
        regraded.has(row.task),
        "",
        "",
        "unknown",
      ].join(","),
    ),
  ].join("\n") + "\n"
await Bun.write(path.join(root, "public/benchmark-attempts.csv"), csv)
await Bun.write(path.join(root, "public/benchmark-protocol.json"), JSON.stringify(campaign, null, 2) + "\n")
console.log(JSON.stringify(summary))
