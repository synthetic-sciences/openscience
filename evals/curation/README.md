# Review tasks for evaluation

The research team can maintain a private SQLite queue of candidate tasks, outcomes and permission records. Intake requires a specific evaluation reuse grant. Diagnostic trace sharing by itself does not grant reuse. An authorized curator supplies an opaque candidate and grant ID, a redacted task, the approved context and the original outcome. The tool reads only the submitted JSON file. Keep the queue, input files and exported datasets in a private working directory.

A synthetic input can be saved as `candidate.json`.

```json
{
  "id": "reading-001",
  "grant": "reading-001-v1",
  "permission": "evaluation_reuse",
  "request": "Find the mean of the supplied readings.",
  "context": "Readings are 2 and 4.",
  "outcome": "The original answer was 3.",
  "concerns": []
}
```

```sh
bun run eval:curate private.sqlite add candidate.json
bun run eval:curate private.sqlite list
bun run eval:curate private.sqlite review reading-001 REVISION approved 'Checked reuse scope, context and outcome' --checked
bun run eval:curate private.sqlite export > approved.json
bun run eval:curate private.sqlite verify approved.json
```

Copy the current content revision from the review list. A reviewer can choose `approved`, `needs_changes` or `excluded` and must supply a reason. Approval requires an explicit check of permission and redaction, including the outcome. Resolve outstanding concerns by submitting corrected content. A change in content or grant returns the candidate to pending review. The list identifies likely duplicates for human inspection. Export combines exact task and context matches and retains each approved observation, including failed outcomes.

A source owner can withdraw a grant. Intake of the same withdrawn grant is refused.

```sh
bun run eval:curate private.sqlite withdraw reading-001 reading-001-v1
bun run eval:curate private.sqlite export > approved.json
```

Withdrawal clears the stored task, context, outcome and review note. A new export omits the withdrawn source. Run `verify` against the authoritative private queue before consuming a previously exported file. It rejects a changed or superseded dataset. Owners of previously distributed copies must replace or remove them when a source withdraws permission. Arrange that removal with downstream consumers before distribution.
