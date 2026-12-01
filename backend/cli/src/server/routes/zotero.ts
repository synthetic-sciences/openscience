import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { lazy } from "@synsci/util/lazy"
import { ZoteroDigest, ZoteroPreview, ZoteroSource } from "@synsci/util/zotero"
import { Papers } from "@/research/papers"
import { Zotero } from "@/research/zotero"
import { errors } from "../error"

const file = z.object({ path: z.string().trim().min(1).max(1500) })
const selection = z.object({ selection: ZoteroDigest })
const response = (schema: z.ZodType) => ({
  200: { description: "Project reference export", content: { "application/json": { schema: resolver(schema) } } },
  ...errors(400, 404, 409),
})
export const ZoteroRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        operationId: "project.zotero.list",
        summary: "List selected Zotero records in this worktree",
        responses: response(ZoteroSource.array()),
      }),
      async (c) => c.json(await Papers.exports()),
    )
    .post(
      "/preview",
      describeRoute({
        operationId: "project.zotero.preview",
        summary: "Preview bibliographic metadata in one project CSL JSON export",
        responses: response(ZoteroPreview),
      }),
      validator("json", file),
      async (c) => c.json(await Zotero.preview(c.req.valid("json").path)),
    )
    .post(
      "/",
      describeRoute({
        operationId: "project.zotero.select",
        summary: "Save one record from the reviewed export revision",
        responses: response(ZoteroSource),
      }),
      validator("json", file.extend({ key: z.string().min(1).max(512), revision: ZoteroDigest })),
      async (c) => {
        const input = c.req.valid("json")
        return c.json(await Zotero.select(input.path, input.key, input.revision))
      },
    )
    .post(
      "/:selection/refresh",
      describeRoute({
        operationId: "project.zotero.refresh",
        summary: "Reread a selected record from the same project export",
        responses: response(ZoteroSource),
      }),
      validator("param", selection),
      async (c) => c.json(await Zotero.refresh(c.req.valid("param").selection)),
    )
    .delete(
      "/:selection",
      describeRoute({
        operationId: "project.zotero.remove",
        summary: "Disconnect an imported record while retaining cited editions",
        responses: response(z.boolean()),
      }),
      validator("param", selection),
      async (c) => c.json(await Papers.removeExport(c.req.valid("param").selection)),
    ),
)
