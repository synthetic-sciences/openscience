import type { CampaignRunMetrics, CampaignTreeMetrics } from "../cadence-harness/report-types"
import { summarize, type Attempt, type Campaign } from "./results"

type Run = {
  id: string
  metrics: Pick<CampaignRunMetrics, "durationMs">
  treeMetrics?: Pick<CampaignTreeMetrics, "captureComplete" | "tokens" | "cost">
}
type Grade = Pick<Attempt, "task" | "attempt" | "outcome"> & {
  runID: string
  /** Independent task-tree total or an explicit classification of the captured tree total. */
  cost?: { source: "provider-reported" | "reconciled"; amountUsd: number } | { source: "estimated"; amountUsd?: number }
}
type Plan = Omit<Campaign, "attempts"> & { grades: Grade[] }

export function capture(report: { runs: Run[] }, plan: Plan): Campaign {
  const runs = new Map(report.runs.map((run) => [run.id, run]))
  if (runs.size !== report.runs.length || plan.grades.length !== runs.size)
    throw new Error("Grade every recorded run exactly once, including failures.")
  const attempts = plan.grades.map((grade) => {
    const run = runs.get(grade.runID)
    if (!run) throw new Error("Unexpected or duplicated graded run " + grade.runID)
    runs.delete(grade.runID)
    const tree = run.treeMetrics?.captureComplete ? run.treeMetrics : undefined
    const costUsd = grade.cost?.amountUsd ?? (grade.cost?.source === "estimated" ? tree?.cost : undefined) ?? null
    return {
      task: grade.task,
      attempt: grade.attempt,
      outcome: grade.outcome,
      elapsedMs: run.metrics.durationMs ?? null,
      tokens: tree?.tokens?.total ?? null,
      costUsd,
      costSource: costUsd === null ? ("unknown" as const) : grade.cost!.source,
    }
  })
  const campaign = { protocol: plan.protocol, configuration: plan.configuration, attempts }
  summarize(campaign)
  return campaign
}

if (import.meta.main) {
  const [report, plan, ...rest] = process.argv.slice(2)
  if (!report || !plan || rest.length)
    throw new Error("Usage: bun evals/benchmark/capture.ts <captured-campaign-report.json> <graded-protocol.json>")
  console.log(JSON.stringify(capture(await Bun.file(report).json(), await Bun.file(plan).json()), null, 2))
}
