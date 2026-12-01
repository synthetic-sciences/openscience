import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { GitHubFile, GitHubFileContent, GitHubSelection, GitSHA } from "@synsci/util/github-source"
import { GitHubFiles } from "@/research/github-files"
const id = validator("param", z.object({ selection: z.string().uuid() }))
const route = (operation: string, summary: string, schema: z.ZodType) =>
  describeRoute({
    summary,
    operationId: "project.githubFiles." + operation,
    responses: { 200: { description: summary, content: { "application/json": { schema: resolver(schema) } } } },
  })
export const GitHubFileRoutes = () =>
  new Hono()
    .use(async (c, next) => {
      c.header("Cache-Control", "no-store")
      await next()
    })
    .get("/", route("list", "List selected GitHub project files", GitHubFile.array()), async (c) =>
      c.json(await GitHubFiles.list()),
    )
    .post(
      "/",
      route("add", "Select one GitHub source file and its access mode", GitHubFile),
      validator("json", GitHubSelection),
      async (c) => c.json(await GitHubFiles.add(c.req.valid("json"), c.req.raw.signal)),
    )
    .post(
      "/:selection/refresh",
      route("refresh", "Refresh a selected GitHub file and Git blob revision", GitHubFile),
      id,
      async (c) => c.json(await GitHubFiles.refresh(c.req.valid("param").selection, c.req.raw.signal)),
    )
    .delete(
      "/:selection",
      route("remove", "Revoke this project's GitHub source selection", z.boolean()),
      id,
      async (c) => {
        await GitHubFiles.remove(c.req.valid("param").selection)
        return c.json(true)
      },
    )
    .get(
      "/:selection/content",
      route("content", "Read a verified GitHub file at a saved project revision", GitHubFileContent),
      id,
      validator("query", z.object({ commit: GitSHA })),
      async (c) =>
        c.json(await GitHubFiles.read(c.req.valid("param").selection, c.req.valid("query").commit, c.req.raw.signal)),
    )
