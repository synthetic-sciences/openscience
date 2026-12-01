import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { DriveSource, DriveVersion } from "@synsci/util/drive-source"
import { Drive } from "@/research/drive"
import { lazy } from "@synsci/util/lazy"

const selection = z.object({ selection: z.string().uuid() })
const response = (schema: z.ZodType) => ({
  200: { description: "Drive source", content: { "application/json": { schema: resolver(schema) } } },
})
export const DriveRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        operationId: "project.drive.list",
        summary: "List files selected for this project",
        responses: response(DriveSource.array()),
      }),
      async (c) => c.json(await Drive.list()),
    )
    .post(
      "/",
      describeRoute({
        operationId: "project.drive.add",
        summary: "Select one Google Drive file for this project",
        responses: response(DriveSource),
      }),
      validator("json", z.object({ ref: z.string().trim().min(1).max(2048) })),
      async (c) => c.json(await Drive.add(c.req.valid("json").ref, c.req.raw.signal)),
    )
    .post(
      "/:selection/refresh",
      describeRoute({
        operationId: "project.drive.refresh",
        summary: "Check Google access and update the project source version",
        responses: response(DriveSource),
      }),
      validator("param", selection),
      async (c) => c.json(await Drive.refresh(c.req.valid("param").selection, c.req.raw.signal)),
    )
    .delete(
      "/:selection",
      describeRoute({
        operationId: "project.drive.remove",
        summary: "Disconnect a selected Drive source",
        responses: response(z.boolean()),
      }),
      validator("param", selection),
      async (c) => {
        await Drive.remove(c.req.valid("param").selection)
        return c.json(true)
      },
    )
    .get(
      "/:selection/content",
      describeRoute({
        operationId: "project.drive.content",
        summary: "Read a selected version under the current project and Google permissions",
        responses: {
          200: {
            description: "Verified file bytes",
            content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
          },
        },
      }),
      validator("param", selection),
      validator("query", z.object({ version: DriveVersion })),
      async (c) => {
        const result = await Drive.read(c.req.valid("param").selection, c.req.valid("query").version, c.req.raw.signal)
        return new Response(new Uint8Array(result.bytes), {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "X-Drive-SHA256": result.sha256,
            "X-Drive-Version": result.source.version,
            "X-Drive-Mime": result.mime,
            "Access-Control-Expose-Headers": "X-Drive-SHA256, X-Drive-Version, X-Drive-Mime",
          },
        })
      },
    ),
)
