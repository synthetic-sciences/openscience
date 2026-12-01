import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { ResearchLedger as Ledger } from "@/research/ledger"
import { SlackResearch } from "@/research/slack"
import { ResearchWorker } from "@/research/worker"

const budget = z.object({ limitMicrousd: Ledger.Amount, committedMicrousd: z.number().int().nonnegative() })
const describe = (operationId: string, description: string, schema: z.ZodType) =>
  describeRoute({
    operationId: "research." + operationId,
    summary: description,
    responses: {
      200: { description, content: { "application/json": { schema: resolver(schema) } } },
      409: { description: "Reviewed grant, route, budget or attempt changed" },
      503: { description: "Hosted research is disabled" },
    },
  })
const task = z.object({ id: z.string().uuid() })

export function ResearchTaskRoutes() {
  return new Hono()
    .use("*", async (c, next) => {
      if (!ResearchWorker.enabled()) return c.json({ error: "The host has not enabled durable research tasks." }, 503)
      return next()
    })
    .get("/slack", describe("slack", "Inspect project Slack research requests", SlackResearch.Status.array()), (c) =>
      c.json(SlackResearch.list(Instance.project.id)),
    )
    .post(
      "/slack/:id/retry",
      describe("retrySlack", "Retry a rejected or uncertain Slack thread delivery", z.boolean()),
      validator("param", task),
      (c) =>
        SlackResearch.retry(Instance.project.id, c.req.valid("param").id)
          ? c.json(true)
          : c.json({ error: "No retryable delivery" }, 409),
    )
    .get("/budget", describe("budget", "Read the research project allowance", budget), (c) =>
      c.json(Ledger.budget(Instance.project.id)),
    )
    .put(
      "/budget",
      describe("setBudget", "Set the research project allowance", budget),
      validator("json", z.object({ limitMicrousd: Ledger.Amount }).strict()),
      (c) => c.json(Ledger.budget(Instance.project.id, c.req.valid("json").limitMicrousd)),
    )
    .get(
      "/schedules",
      describe("schedules", "List schedules and their recent occurrences", Ledger.Schedule.array()),
      (c) => c.json(Ledger.schedules(Instance.project.id)),
    )
    .put(
      "/schedules/:id",
      describe("schedule", "Save or pause a timezone-aware schedule", Ledger.Schedule),
      validator("param", task),
      validator(
        "json",
        z.object({ revision: z.number().int().nonnegative(), schedule: Ledger.ScheduleInput }).strict(),
      ),
      async (c) => {
        const { revision, schedule } = c.req.valid("json")
        const binding = schedule.enabled ? await ResearchWorker.review(Instance.project.id, schedule.plan) : "disabled"
        return c.json(
          Ledger.saveSchedule(
            Instance.project.id,
            Instance.directory,
            c.req.valid("param").id,
            revision,
            schedule,
            binding,
          ),
        )
      },
    )
    .get("/tasks", describe("list", "List the most recent research tasks", Ledger.Task.array()), (c) =>
      c.json(Ledger.list(Instance.project.id)),
    )
    .post(
      "/tasks",
      describe("submit", "Queue a research task with explicitly reviewed immutable inputs", Ledger.Task),
      validator("json", Ledger.Plan),
      async (c) => {
        const plan = c.req.valid("json")
        const previous = Ledger.previous(Instance.project.id, plan)
        if (previous) return c.json(previous)
        const binding = await ResearchWorker.review(Instance.project.id, plan)
        return c.json(Ledger.submit(Instance.project.id, Instance.directory, plan, binding))
      },
    )
    .get(
      "/tasks/:id",
      describe("get", "Reattach to a research task and its attempt receipts", Ledger.Task),
      validator("param", task),
      (c) => {
        const row = Ledger.get(Instance.project.id, c.req.valid("param").id)
        return row ? c.json(row) : c.json({ error: "Task not found" }, 404)
      },
    )
    .post(
      "/tasks/:id/control",
      describe("control", "Cancel or resume a specific task attempt", Ledger.Task),
      validator("param", task),
      validator(
        "json",
        z.object({ action: z.enum(["cancel", "resume"]), attempt: z.number().int().positive() }).strict(),
      ),
      (c) => {
        const { action, attempt } = c.req.valid("json")
        const row = Ledger.control(Instance.project.id, c.req.valid("param").id, action, attempt)
        return row ? c.json(row) : c.json({ error: "Task not found" }, 404)
      },
    )
}
