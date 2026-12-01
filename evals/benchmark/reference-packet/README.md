# Closed research packet

These five synthetic tasks exercise document selection, claim checking, a pooled rate, a code correction and a multi-source decision. They measure short, closed-packet work. The extended-research item tests synthesis across three records supplied in the prompt. It does not measure an open-ended literature search.

Use the released OpenScience CLI in an empty project, pin one model and route, and disable tools, delegation and automatic titles. Use a fresh conversation for every call. Give both variants the same agent instructions, a 2,048-token output cap, one task attempt, 120 seconds and a $0.25 task limit. Stop the campaign if the maximum cost of the next request would exceed the remaining allowance. Alternate which variant goes first by task index.

1. In both variants, send only the task's prompt to a fresh conversation. The agent instruction is “Answer the supplied task using only the supplied evidence. Follow its requested output format.”
2. In the reviewed variant, send the same prompt to a second conversation with “A previous answer was:” followed by the verbatim first response and “Check the evidence independently. Return only the final answer in the original format.” Use the second response as the grade.
3. Compare the trimmed final response case-insensitively to the pinned answer. An error, timeout, extra prose or wrong answer fails. Retain the first attempt and count both conversations and any provider retries toward the reviewed variant's time, token and cost totals.
4. Record session-tree token usage and reconcile every Ace call against the wallet. Store unknown for an incomplete total. Publish the sanitized rows in the benchmark campaign format and run the paired report described in the parent directory.

## December 2, 2026 observations

The released v2.0.154 client used Claude Haiku 4.5 through Ace. Each reviewed task had at most two model conversations. The verifier made no provider calls. A process timeout terminated its client after 120 seconds and counted the attempt. Two HTTP attempts were recorded for each timed-out task. The direct wallet lookup subsequently linked one settled call per timed-out task and still lacked a receipt for the other. The published total for those tasks is unknown. A subtotal of known settled charges appears separately in the CSV.

The $0.25 per-task figure was the experiment allowance. The released lead client enforced the output limit, and the test runner enforced its time limit and conversation count. Dollar totals were checked against receipts afterward. The allowance was not a server-enforced spending cap.

The extra reading did not improve exact-format completion on this packet. Its four completed tasks all returned additional text. Treat it as a small test of one configuration, with no basis for a general model or skill promotion.

Reproduce the paired report from the repository root:

```sh
bun evals/benchmark/report.ts frontend/landing/public/benchmark-reference-packet/baseline.json frontend/landing/public/benchmark-reference-packet/reviewed.json
```
