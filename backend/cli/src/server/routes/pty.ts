import { Hono, type MiddlewareHandler } from "hono"
import { describeRoute, validator, resolver } from "hono-openapi"
import { upgradeWebSocket } from "hono/bun"
import z from "zod"
import { Pty } from "@/pty"
import { ClaudeLaunchError } from "@/pty/claude-profile"
import { isAllowedHost } from "../host-guard"
import { Storage } from "../../storage/storage"
import { errors } from "../error"
import { lazy } from "@synsci/util/lazy"

const localOnly = { message: "Open named Claude Code terminals from the local workspace." }

export function localProfileRequest(request: Request) {
  if (!isAllowedHost(new URL(request.url).hostname)) return false
  if (["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"].some((key) => request.headers.has(key)))
    return false
  const origin = request.headers.get("origin")
  if (!origin)
    return (
      request.method === "GET" &&
      !request.headers.has("upgrade") &&
      request.headers.get("sec-fetch-site") === "same-origin"
    )
  if (!URL.canParse(origin)) return false
  const page = new URL(origin)
  return page.origin === origin && ["http:", "https:"].includes(page.protocol) && isAllowedHost(page.hostname)
}

const localProfile: MiddlewareHandler = async (c, next) => {
  const id = c.req.param("ptyID")
  if (id && Pty.get(id)?.program === "claude-profile" && !localProfileRequest(c.req.raw)) return c.json(localOnly, 403)
  return next()
}

export const PtyRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        summary: "List PTY sessions",
        description: "Get a list of all active pseudo-terminal (PTY) sessions managed by OpenScience.",
        operationId: "pty.list",
        responses: {
          200: {
            description: "List of sessions",
            content: {
              "application/json": {
                schema: resolver(Pty.Info.array()),
              },
            },
          },
        },
      }),
      async (c) => {
        const local = localProfileRequest(c.req.raw)
        return c.json(Pty.list().filter((info) => local || info.program !== "claude-profile"))
      },
    )
    .post(
      "/",
      describeRoute({
        summary: "Create PTY session",
        description: "Create a new pseudo-terminal (PTY) session for running shell commands and processes.",
        operationId: "pty.create",
        responses: {
          200: {
            description: "Created session",
            content: {
              "application/json": {
                schema: resolver(Pty.Info),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator("json", Pty.CreateInput),
      async (c) => {
        const input = c.req.valid("json")
        if (input.program === "claude-profile" && !localProfileRequest(c.req.raw)) return c.json(localOnly, 403)
        return Pty.create(input)
          .then((info) => c.json(info))
          .catch((error) => {
            if (error instanceof ClaudeLaunchError) return c.json({ message: error.message }, 400)
            throw error
          })
      },
    )
    .get(
      "/:ptyID",
      describeRoute({
        summary: "Get PTY session",
        description: "Retrieve detailed information about a specific pseudo-terminal (PTY) session.",
        operationId: "pty.get",
        responses: {
          200: {
            description: "Session info",
            content: {
              "application/json": {
                schema: resolver(Pty.Info),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ ptyID: z.string() })),
      localProfile,
      async (c) => {
        const info = Pty.get(c.req.valid("param").ptyID)
        if (!info) {
          throw new Storage.NotFoundError({ message: "Session not found" })
        }
        return c.json(info)
      },
    )
    .put(
      "/:ptyID",
      describeRoute({
        summary: "Update PTY session",
        description: "Update properties of an existing pseudo-terminal (PTY) session.",
        operationId: "pty.update",
        responses: {
          200: {
            description: "Updated session",
            content: {
              "application/json": {
                schema: resolver(Pty.Info),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator("param", z.object({ ptyID: z.string() })),
      localProfile,
      validator("json", Pty.UpdateInput),
      async (c) => {
        const info = await Pty.update(c.req.valid("param").ptyID, c.req.valid("json"))
        return c.json(info)
      },
    )
    .delete(
      "/:ptyID",
      describeRoute({
        summary: "Remove PTY session",
        description: "Remove and terminate a specific pseudo-terminal (PTY) session.",
        operationId: "pty.remove",
        responses: {
          200: {
            description: "Session removed",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ ptyID: z.string() })),
      localProfile,
      async (c) => {
        await Pty.remove(c.req.valid("param").ptyID)
        return c.json(true)
      },
    )
    .get(
      "/:ptyID/connect",
      describeRoute({
        summary: "Connect to PTY session",
        description: "Establish a WebSocket connection to interact with a pseudo-terminal (PTY) session in real-time.",
        operationId: "pty.connect",
        responses: {
          200: {
            description: "Connected session",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(404),
        },
      }),
      validator("param", z.object({ ptyID: z.string() })),
      localProfile,
      upgradeWebSocket((c) => {
        const id = c.req.param("ptyID")
        let handler: ReturnType<typeof Pty.connect>
        if (!id || !Pty.get(id)) throw new Error("Session not found")
        return {
          onOpen(_event, ws) {
            handler = Pty.connect(id, ws)
          },
          onMessage(event) {
            handler?.onMessage(String(event.data))
          },
          onClose() {
            handler?.onClose()
          },
        }
      }),
    ),
)
