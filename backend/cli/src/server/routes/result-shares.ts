import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import { z } from "zod"
import { Instance } from "@/project/instance"
import { ResultShare } from "@/artifact/result-share"
import { mountPath } from "@/web/base-path"

const owner = z.object({ id: z.string().startsWith("art_") })
const Info = z.object({ id: z.string(), versionID: z.string(), createdAt: z.number() })
const json = (schema: z.ZodType) => ({ "application/json": { schema: resolver(schema) } })

export function ResultShareRoutes() {
  return new Hono()
    .get(
      "/:id/shares",
      describeRoute({
        summary: "List this Result's active share links",
        operationId: "file.artifactStore.shares",
        responses: { 200: { description: "Owner's revocation handles", content: json(Info.array()) } },
      }),
      validator("param", owner),
      async (c) => c.json(await ResultShare.list(Instance.project.id, c.req.valid("param").id)),
    )
    .post(
      "/:id/shares/preview",
      describeRoute({
        summary: "Preview the exact selected Result snapshot",
        operationId: "file.artifactStore.sharePreview",
        responses: {
          200: {
            description: "Public HTML and publication fingerprint",
            content: json(z.object({ fingerprint: z.string(), html: z.string() })),
          },
        },
      }),
      validator("param", owner),
      validator("json", ResultShare.Input),
      async (c) =>
        c.json(
          ResultShare.preview(
            await ResultShare.prepare(Instance.project.id, c.req.valid("param").id, c.req.valid("json")),
          ),
        ),
    )
    .post(
      "/:id/shares",
      describeRoute({
        summary: "Publish the reviewed version of a Result",
        operationId: "file.artifactStore.publishShare",
        responses: {
          200: {
            description: "New bearer link and revocation handle",
            content: json(Info.extend({ url: z.string() })),
          },
        },
      }),
      validator("param", owner),
      validator("json", ResultShare.Input.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })),
      async (c) => {
        const { fingerprint, ...input } = c.req.valid("json")
        return c.json(
          await ResultShare.publish(
            Instance.project.id,
            c.req.valid("param").id,
            input,
            fingerprint,
            c.req.url,
            mountPath(c.env),
          ),
        )
      },
    )
    .delete(
      "/:id/shares/:shareID",
      describeRoute({
        summary: "Revoke a Result publication and its figures",
        operationId: "file.artifactStore.revokeShare",
        responses: {
          200: { description: "Revoked", content: json(z.boolean()) },
          404: { description: "Unknown share" },
        },
      }),
      validator("param", owner.extend({ shareID: z.string().uuid() })),
      async (c) => {
        const p = c.req.valid("param")
        if (!(await ResultShare.revoke(Instance.project.id, p.id, p.shareID)))
          return c.json({ error: "Share not found" }, 404)
        return c.json(true)
      },
    )
}
