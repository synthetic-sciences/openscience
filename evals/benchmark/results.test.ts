import { expect, test } from "bun:test"
import { compare, summarize, type Campaign } from "./results"

const data: Campaign = {
  protocol: {
    dataset: "fixture",
    revision: "rev1",
    scorer: "exact@1",
    attemptsPerTask: 2,
    timeLimitMs: 5000,
    budgetUsd: 3,
    tasks: {
      papers: "paper-finding",
      claims: "claim-verification",
      data: "data-analysis",
      code: "code",
      long: "extended-research",
    },
  },
  configuration: { variant: "baseline", revision: "commit1", model: "model1", route: "byok" },
  attempts: [],
}
for (const task of Object.keys(data.protocol.tasks))
  data.attempts.push({
    task,
    attempt: 1,
    outcome: "passed",
    elapsedMs: 2000,
    tokens: 15,
    costUsd: 0.125,
    costSource: "provider-reported",
  })

test("failed attempts count toward spend per successful task and missing measurements suppress that ratio", () => {
  const run = structuredClone(data)
  run.attempts[0].outcome = "failed"
  run.attempts.push({ ...run.attempts[0], attempt: 2, outcome: "failed", costUsd: 0.375, costSource: "reconciled" })
  expect(summarize(run)).toMatchObject({
    attempts: 6,
    successfulTasks: 4,
    passRate: 0.8,
    knownCostUsd: 1,
    costPerSuccessfulTaskUsd: 0.25,
    tokens: { observed: 6, p50: 15 },
    elapsedMs: { observed: 6, p95: 2000 },
    costBySource: { "provider-reported": 5, reconciled: 1 },
  })
  run.attempts[0].costUsd = null
  run.attempts[0].costSource = "unknown"
  expect(summarize(run)).toMatchObject({
    knownCostUsd: 0.875,
    costPerSuccessfulTaskUsd: null,
    costUsd: { observed: 5, total: 6 },
  })
})

test("paired reports require the same measured protocol and reject duplicate attempts", () => {
  const next = structuredClone(data)
  next.configuration.variant = "bounded-review"
  next.configuration.revision = "commit2"
  expect(compare(data, next).candidate.successfulTasks).toBe(5)
  next.protocol.timeLimitMs += 1
  expect(() => compare(data, next)).toThrow("Different protocols")
  const duplicate = structuredClone(data)
  duplicate.attempts.push(duplicate.attempts[0])
  expect(() => summarize(duplicate)).toThrow("Duplicate")
})

test("the downloadable historic table and campaign preserve all documented coverage gaps", async () => {
  const json: Campaign = await Bun.file(
    new URL("../../frontend/landing/public/benchmark-protocol.json", import.meta.url),
  ).json()
  const csv = await Bun.file(new URL("../../frontend/landing/public/benchmark-attempts.csv", import.meta.url)).text()
  expect(summarize(json)).toMatchObject({
    tasks: 70,
    successfulTasks: 53,
    elapsedMs: { observed: 68, p50: 3492000 },
    knownCostUsd: null,
    costPerSuccessfulTaskUsd: null,
  })
  expect(csv.trimEnd().split("\n")).toHaveLength(71)
})

test("a captured report includes all graded attempts and omits private trace fields", async () => {
  const { capture } = await import("./capture")
  const report = {
    runs: [
      {
        id: "private-run",
        prompt: "private prompt",
        metrics: { durationMs: 10 },
        treeMetrics: { captureComplete: true, cost: 4, tokens: { total: 200 } },
      },
    ],
  }
  const plan = {
    protocol: { ...data.protocol, tasks: { papers: "paper-finding" as const } },
    configuration: data.configuration,
    grades: [
      {
        runID: "private-run",
        task: "papers",
        attempt: 1,
        outcome: "failed" as const,
        cost: { source: "estimated" as const },
      },
    ],
  }
  expect(capture(report, plan).attempts[0]).toMatchObject({ costSource: "estimated", costUsd: 4, tokens: 200 })
  expect(JSON.stringify(capture(report, plan))).not.toContain("private")
  report.runs[0].treeMetrics.captureComplete = false
  expect(capture(report, plan).attempts[0]).toMatchObject({ costSource: "unknown", costUsd: null, tokens: null })
  expect(() => capture(report, { ...plan, grades: [] })).toThrow("every recorded run")
})

test("paired skill and model reports expose swaps and hold incomplete attempts apart", () => {
  const base = structuredClone(data)
  const next = structuredClone(data)
  base.attempts[0].outcome = "failed"
  base.attempts.push({ ...base.attempts[0], attempt: 2 })
  next.attempts[1].outcome = "cancelled"
  next.attempts[2].outcome = "failed"
  next.attempts.push({ ...next.attempts[2], attempt: 2 })
  expect(compare(base, next).changes).toEqual({
    gained: ["papers"],
    lost: ["data"],
    incomplete: ["claims"],
    unchanged: ["code", "long"],
  })
  next.configuration.model = "new-model"
  expect(() => compare(base, next)).toThrow("Different protocols")
  expect(compare(base, next, "model").changes.lost).toEqual(["data"])
  next.configuration.revision = "new-build"
  expect(() => compare(base, next, "model")).toThrow("Different protocols")
})
