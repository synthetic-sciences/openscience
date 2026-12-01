# Comparable research benchmark reports

Run the report on a sanitized attempt export, or pass a second campaign to compare two configurations.

```sh
bun run eval:benchmark:report frontend/landing/public/benchmark-protocol.json
bun run eval:benchmark:report baseline.json bounded-review.json
```

The downloadable campaign pins the published Terminal-Bench Science benchmark snapshot and OpenScience revision. Its CSV includes all 70 published task outcomes. The original source records rounded wall times in hours for 68 tasks. It omits tokens, costs, funding route and classifications for the five research task families. Those measurements remain unknown. Rebuild both downloads with `bun evals/benchmark/public-snapshot.ts` when updating the underlying figures.

For a new campaign, use the same JSON shape as the downloadable example. Pin dataset and scoring revisions, unique task IDs and their families, attempt allowance, wall-time and spending limits, model and access route. Record the configuration revision and intervention separately. For a promotion comparison, keep the task set, scorer, retries, model route and resource limits fixed. Save one record per task attempt, including unsuccessful or cancelled attempts. Each amount and token count must cover the whole task tree and its provider retries. Mark incomplete measurements as null. Use one reconciled total per attempt when available; otherwise identify the amount as provider-reported or estimated and document its source in the experiment record. A confirmed zero is a valid observation.

The report shows task-level success, elapsed time, tokens and spend distributions using nearest-rank p50/p95, each with its coverage denominator. Cost per success is the sum across all attempts divided by the number of distinct tasks that passed. An exhausted unsuccessful task remains in the quality denominator. Incomplete task coverage or missing amounts yield an unknown cost per success. A campaign with no successes has no defined ratio. Review cost-source coverage and the underlying per-attempt table before interpreting a paired result. A matched held-out run is still required for selecting a model, compaction or second-review configuration.

## Import captured Cadence runs

Use the rendered Cadence campaign report, which provides per-run wall time and captured child-session totals. Supply a grading file containing the same `protocol` and `configuration` objects as the downloadable example plus a `grades` array. Include every run exactly once. Each entry needs `runID`, `task`, `attempt` and an independently graded `outcome`. For a task-tree cost backed by billing evidence, add `cost` with `amountUsd` and a `source` of `reconciled` or `provider-reported`. For an explicitly estimated complete task-tree cost, set `cost.source` to `estimated`. An unclassified cost stays unknown.

```sh
bun evals/benchmark/capture.ts captured-report.json graded-protocol.json > campaign.json
bun run eval:benchmark:report campaign.json
```

The importer extracts measurements and opaque task IDs. Prompts, responses, local file paths and private run IDs are excluded. An incomplete parent/child capture yields an unknown token total. External reconciled task-wide costs can still be recorded for that attempt.

## Review a skill or model change

For a skill change, run the paired reporter with the skill enabled and disabled. It lists tasks gained, lost and unchanged. A task that has not passed and still has unused attempts is incomplete. Read regressions alongside aggregate quality, time, token and receipt coverage before retiring a skill. The local `openscience debug skill-usage` command confirms which skills actually loaded.

For a model-only comparison, add `--compare-models` after the two campaign files. Use the same harness revision, variant, route, scoring protocol and limits in both files. This mode requires different model IDs. Neither report changes a production default.
