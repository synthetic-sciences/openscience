import { Hono } from "hono"
import { mountPath } from "@/web/base-path"
import { describeRoute, resolver, validator } from "hono-openapi"
import { z } from "zod"
import { Identifier } from "@/id/id"
import { Instance } from "@/project/instance"
import { Session } from "@/session"
import { SessionReview } from "@/collaboration/session-review"
const param = z.object({ sessionID: Identifier.schema("session") })
const describe = (operation: string, summary: string, schema: z.ZodType) =>
  describeRoute({
    operationId: "session.review." + operation,
    summary,
    responses: {
      200: { description: summary, content: { "application/json": { schema: resolver(schema) } } },
      400: { description: "Invalid review input" },
      404: { description: "Session or invitation unavailable" },
    },
  })
export function SessionReviewRoutes() {
  return new Hono()
    .get(
      "/",
      describe("get", "Read the session owner’s review and participants", SessionReview.Room.nullable()),
      validator("param", param),
      async (c) => {
        const id = c.req.valid("param").sessionID
        await Session.get(id)
        return c.json(SessionReview.get(Instance.project.id, id))
      },
    )
    .put(
      "/",
      describe("update", "Share specifically selected visible excerpts", SessionReview.Room),
      validator("param", param),
      validator("json", SessionReview.Selection),
      async (c) => {
        const id = c.req.valid("param").sessionID
        await Session.get(id)
        return c.json(await SessionReview.update(Instance.project.id, id, c.req.valid("json")))
      },
    )
    .post(
      "/people",
      describe(
        "invite",
        "Issue a named, expiring session review link",
        z.object({ id: z.string(), url: z.string(), expires: z.number() }),
      ),
      validator("param", param),
      validator("json", SessionReview.Invite),
      async (c) => {
        const id = c.req.valid("param").sessionID
        await Session.get(id)
        return c.json(SessionReview.invite(Instance.project.id, id, c.req.valid("json"), c.req.url, mountPath(c.env)))
      },
    )
    .delete(
      "/people/:person",
      describe("revoke", "Revoke one session review participant", z.boolean()),
      validator("param", param.extend({ person: z.string().uuid() })),
      async (c) => {
        const p = c.req.valid("param")
        await Session.get(p.sessionID)
        if (!SessionReview.revoke(Instance.project.id, p.sessionID, p.person))
          return c.json({ error: "Unknown invitation" }, 404)
        return c.json(true)
      },
    )
}
