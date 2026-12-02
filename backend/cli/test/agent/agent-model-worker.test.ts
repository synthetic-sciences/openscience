import { test } from "bun:test"

// Observed when run against the task tool with `agent.ml.model` set to
// stress/fixture-model-compact and the lead on stress/fixture-model: the worker's
// provider request carries the lead's model ("fixture-model"), so the configured
// agent model is ignored for a task-started worker. `Task` resolves the model as
// contract ?? --worker-model override ?? lead model and never reads `agent.model`.
test.todo("agent.<name>.model applies to a task-started worker")
