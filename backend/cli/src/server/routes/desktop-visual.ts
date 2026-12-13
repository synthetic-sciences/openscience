import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { bearerMatches } from "../bearer"
import { VisualNotes } from "../../visual/notes"

const Failure = z.object({ error: z.string() })

/** Pushes from the desktop shell. Always requires the shell's visual token. */
export function DesktopVisualRoutes() {
  return new Hono().post(
    "/notes",
    describeRoute({
      summary: "Record a visual take-over or hand-back",
      description: "Called by the desktop shell when the person takes over or hands back the built-in browser.",
      operationId: "desktop.visual.notes",
      responses: {
        204: { description: "Note recorded" },
        400: {
          description: "Invalid note",
          content: { "application/json": { schema: resolver(Failure) } },
        },
        401: {
          description: "The desktop visual token is missing or invalid",
          content: { "application/json": { schema: resolver(Failure) } },
        },
      },
    }),
    // Authenticate before the body is parsed so an unauthenticated caller learns nothing.
    async (c, next) => {
      if (!bearerMatches(c.req.header("authorization"), process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN)) {
        c.header("WWW-Authenticate", 'Bearer realm="openscience-desktop-visual"')
        return c.json({ error: "The desktop visual token is invalid." }, 401)
      }
      return next()
    },
    validator("json", z.object({ sessionID: z.string().min(1), note: z.enum(["took_over", "handed_back"]) })),
    (c) => {
      const body = c.req.valid("json")
      VisualNotes.push(body.sessionID, body.note)
      return c.body(null, 204)
    },
  )
}
