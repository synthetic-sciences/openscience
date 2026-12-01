import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { GitHubPublication } from "@/session/github-publication"
import { errors } from "../error"
import { Identifier } from "@/id/id"

const param = validator("param", z.object({ sessionID: Identifier.schema("session") }))
const detail = (operationId: string, summary: string, schema: z.ZodType) =>
  describeRoute({
    operationId,
    summary,
    responses: {
      ...errors(409),
      200: { description: summary, content: { "application/json": { schema: resolver(schema) } } },
    },
  })
async function checked<T>(operation: Promise<T>) {
  return operation.catch((error: unknown) => {
    throw new HTTPException(409, {
      message: error instanceof Error ? error.message : "GitHub publication could not be confirmed.",
    })
  })
}
export const GitHubPublicationRoutes = () =>
  new Hono()
    .get(
      "/",
      detail(
        "session.github.history",
        "List verified task commits and accepted pushes awaiting verification",
        GitHubPublication.History,
      ),
      param,
      async (c) => c.json(await checked(GitHubPublication.history(c.req.valid("param").sessionID))),
    )
    .post(
      "/review",
      detail(
        "session.github.review",
        "Review the checked-out revision and destination as the configured GitHub App",
        GitHubPublication.Review,
      ),
      param,
      async (c) => c.json(await checked(GitHubPublication.review(c.req.valid("param").sessionID, c.req.raw.signal))),
    )
    .post(
      "/publish",
      detail(
        "session.github.publish",
        "Publish the explicitly approved revision and verify the destination",
        GitHubPublication.Receipt,
      ),
      param,
      validator("json", GitHubPublication.Confirm),
      async (c) =>
        c.json(
          await checked(
            GitHubPublication.publish(c.req.valid("param").sessionID, c.req.valid("json"), c.req.raw.signal),
          ),
        ),
    )
