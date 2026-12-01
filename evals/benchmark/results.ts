export type Family =
  "paper-finding" | "claim-verification" | "data-analysis" | "code" | "extended-research" | "unclassified"
export type Source = "provider-reported" | "reconciled" | "estimated" | "unknown"
export type Protocol = {
  dataset: string
  revision: string
  scorer: string
  attemptsPerTask: number
  timeLimitMs: number
  budgetUsd: number | null
  tasks: Record<string, Family>
}
export type Attempt = {
  task: string
  attempt: number
  outcome: "passed" | "failed" | "cancelled"
  elapsedMs: number | null
  tokens: number | null
  costUsd: number | null
  costSource: Source
}
export type Campaign = {
  protocol: Protocol
  configuration: { variant: string; revision: string; model: string; route: string }
  attempts: Attempt[]
}
const families: Family[] = [
  "paper-finding",
  "claim-verification",
  "data-analysis",
  "code",
  "extended-research",
  "unclassified",
]
const sources: Source[] = ["provider-reported", "reconciled", "estimated", "unknown"]

function measured(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function distribution(values: (number | null)[]) {
  const known = values.filter((v): v is number => v !== null).sort((a, b) => a - b)
  const quantile = (p: number) => (known.length ? known[Math.ceil(p * known.length) - 1] : null)
  return {
    observed: known.length,
    total: values.length,
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: known.at(-1) ?? null,
  }
}

export function summarize(campaign: Campaign) {
  const { protocol, attempts } = campaign
  if (
    !protocol.dataset ||
    !protocol.revision ||
    !protocol.scorer ||
    !Number.isSafeInteger(protocol.attemptsPerTask) ||
    protocol.attemptsPerTask < 1 ||
    !measured(protocol.timeLimitMs) ||
    !protocol.timeLimitMs ||
    (protocol.budgetUsd !== null && !measured(protocol.budgetUsd))
  )
    throw new Error("Incomplete benchmark protocol")
  for (const field of ["variant", "revision", "model", "route"] as const)
    if (!campaign.configuration[field]) throw new Error("Missing benchmark configuration " + field)
  const tasks = Object.entries(protocol.tasks)
  if (!tasks.length || tasks.some(([id, family]) => !id || !families.includes(family)))
    throw new Error("Invalid pinned task set")
  const seen = new Set<string>(),
    observed = new Map<string, number>(),
    passed = new Set<string>()
  for (const row of attempts) {
    if (
      !Object.hasOwn(protocol.tasks, row.task) ||
      !Number.isSafeInteger(row.attempt) ||
      row.attempt < 1 ||
      row.attempt > protocol.attemptsPerTask
    )
      throw new Error("Unexpected task or attempt")
    if (!["passed", "failed", "cancelled"].includes(row.outcome) || !sources.includes(row.costSource))
      throw new Error("Invalid attempt outcome or cost source")
    if (
      (row.costSource === "unknown") !== (row.costUsd === null) ||
      (row.costUsd !== null && !measured(row.costUsd)) ||
      (row.elapsedMs !== null && !measured(row.elapsedMs)) ||
      (row.tokens !== null && (!measured(row.tokens) || !Number.isSafeInteger(row.tokens)))
    )
      throw new Error("Invalid or unattributed measurement")
    const key = JSON.stringify([row.task, row.attempt])
    if (seen.has(key)) throw new Error("Duplicate attempt")
    seen.add(key)
    observed.set(row.task, (observed.get(row.task) ?? 0) + 1)
    if (row.outcome === "passed") passed.add(row.task)
  }
  const known = attempts.filter((row) => row.costUsd !== null)
  const spend = known.reduce((n, row) => n + row.costUsd!, 0)
  const complete = tasks.every(([task]) => passed.has(task) || observed.get(task) === protocol.attemptsPerTask)
  return {
    tasks: tasks.length,
    attemptedTasks: observed.size,
    successfulTasks: passed.size,
    attempts: attempts.length,
    passRate: complete ? passed.size / tasks.length : null,
    coverage: Object.fromEntries(families.map((family) => [family, tasks.filter(([, v]) => v === family).length])),
    elapsedMs: distribution(attempts.map((row) => row.elapsedMs)),
    tokens: distribution(attempts.map((row) => row.tokens)),
    costUsd: distribution(attempts.map((row) => row.costUsd)),
    costBySource: Object.fromEntries(
      sources.map((source) => [source, attempts.filter((row) => row.costSource === source).length]),
    ),
    knownCostUsd: known.length ? spend : null,
    costPerSuccessfulTaskUsd: complete && known.length === attempts.length && passed.size ? spend / passed.size : null,
  }
}

export function compare(
  baseline: Campaign,
  candidate: Campaign,
  intervention: "configuration" | "model" = "configuration",
) {
  const base = summarize(baseline),
    other = summarize(candidate)
  const key = (data: Campaign) =>
    JSON.stringify([
      data.protocol.dataset,
      data.protocol.revision,
      data.protocol.scorer,
      data.protocol.attemptsPerTask,
      data.protocol.timeLimitMs,
      data.protocol.budgetUsd,
      Object.entries(data.protocol.tasks).sort(([a], [b]) => a.localeCompare(b)),
      intervention === "model" ? [data.configuration.revision, data.configuration.variant] : data.configuration.model,
      data.configuration.route,
    ])
  if (key(baseline) !== key(candidate))
    throw new Error("Different protocols, task sets, model or access route. Report these campaigns separately.")
  if (intervention === "model" && baseline.configuration.model === candidate.configuration.model)
    throw new Error("A model comparison requires two different models.")
  function outcomes(campaign: Campaign) {
    const tasks = new Map<string, { attempts: number; passed: boolean }>()
    for (const row of campaign.attempts) {
      const previous = tasks.get(row.task)
      tasks.set(row.task, {
        attempts: (previous?.attempts ?? 0) + 1,
        passed: previous?.passed === true || row.outcome === "passed",
      })
    }
    return (task: string) => {
      const entry = tasks.get(task)
      if (entry?.passed) return "passed"
      return entry?.attempts === campaign.protocol.attemptsPerTask ? "failed" : "incomplete"
    }
  }
  const before = outcomes(baseline)
  const after = outcomes(candidate)
  const changes = {
    gained: [] as string[],
    lost: [] as string[],
    unchanged: [] as string[],
    incomplete: [] as string[],
  }
  for (const id of Object.keys(baseline.protocol.tasks).sort()) {
    const left = before(id)
    const right = after(id)
    if (left === "incomplete" || right === "incomplete") changes.incomplete.push(id)
    else if (left === right) changes.unchanged.push(id)
    else if (right === "passed") changes.gained.push(id)
    else changes.lost.push(id)
  }
  return { baseline: base, candidate: other, intervention, changes }
}
