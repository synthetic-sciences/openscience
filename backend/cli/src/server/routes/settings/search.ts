import { createHmac, randomBytes, randomUUID } from "node:crypto"
import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { OpenScience } from "@/openscience"
import { ResearchSearch } from "@/research/search"
import { SearchOutput } from "@/research/search-output"
import { researchSearchAccess } from "../../../tool/research-search"

const Status = z.object({
  configured: z.boolean(),
  route: z.enum(["firecrawl", "parallel", "ace", "none"]),
  preference: ResearchSearch.Preference.optional(),
  workspace: z.string().optional(),
  problem: z.literal("unreadable").optional(),
  binding: z.string().optional(),
})
const Verification = z.object({
  checkedAt: z.number(),
  outcome: z.enum(["verified", "unavailable", "changed"]),
  message: z.string(),
})
const secret = randomBytes(32)

export function SearchSettingsRoutes(
  options: { access?: typeof researchSearchAccess; search?: typeof ResearchSearch.search } = {},
) {
  async function inspect() {
    const resolved = await (options.access ?? researchSearchAccess)().catch(() => undefined)
    const access: ResearchSearch.Access = resolved ?? {
      preference: await ResearchSearch.preference().catch(() => "auto" as const),
    }
    const snapshot = access.snapshot
    const route =
      access.preference && access.preference !== "auto"
        ? access.preference
        : access.key
          ? "firecrawl"
          : snapshot
            ? "ace"
            : "none"
    const credential = access.parallelKey ?? access.key ?? snapshot?.api_key
    const account = snapshot && (await OpenScience.readAccountSnapshot(snapshot))
    const workspace = snapshot?.organization_id
      ? (account?.context.organizations.find((org) => org.organization_id === snapshot.organization_id)?.name ??
        snapshot.organization_id)
      : snapshot
        ? "Personal workspace"
        : undefined
    // Bind a deliberate paid check to the credentials and funding selection the user actually reviewed.
    const binding = !credential
      ? undefined
      : createHmac("sha256", secret)
          .update(JSON.stringify([route, credential, snapshot?.organization_id]))
          .digest("hex")
    return {
      access,
      status: Status.parse({
        configured: Boolean(credential),
        route,
        preference: access.preference,
        problem: resolved ? undefined : "unreadable",
        workspace,
        binding,
      }),
    }
  }
  return new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Research search configuration",
        description: "Read the active credential and funding route without running a search.",
        operationId: "settings.search",
        responses: {
          200: { description: "Search configuration", content: { "application/json": { schema: resolver(Status) } } },
        },
      }),
      async (c) => c.json((await inspect()).status),
    )
    .put(
      "/",
      describeRoute({
        summary: "Choose the research search provider",
        operationId: "settings.updateSearchRoute",
        responses: {
          200: {
            description: "Updated search configuration",
            content: { "application/json": { schema: resolver(Status) } },
          },
        },
      }),
      validator("json", z.object({ preference: ResearchSearch.Preference })),
      async (c) => {
        await ResearchSearch.choose(c.req.valid("json").preference)
        return c.json((await inspect()).status)
      },
    )
    .post(
      "/verify",
      describeRoute({
        summary: "Verify the selected research search route",
        description: "Run one explicit single-result search on the reviewed account. Provider usage can apply.",
        operationId: "settings.verifySearch",
        responses: {
          200: {
            description: "Verification outcome",
            content: { "application/json": { schema: resolver(Verification) } },
          },
        },
      }),
      validator("json", z.object({ binding: z.string().length(64) })),
      async (c) => {
        const result = (outcome: z.infer<typeof Verification>["outcome"], message: string) =>
          c.json(Verification.parse({ checkedAt: Date.now(), outcome, message }))
        const { access, status } = await inspect()
        if (!status.binding || status.binding !== c.req.valid("json").binding)
          return result("changed", "Search access changed. Refresh the configuration before testing again.")
        try {
          const response = await (options.search ?? ResearchSearch.search)(
            { query: "OpenScience research workspace", source: "web", mode: "fast", limit: 1, content: "snippets" },
            {
              ...access,
              operationID: randomUUID(),
              signal: c.req.raw.signal,
              timeoutMs: 15_000,
            },
          )
          if (!response || SearchOutput.classify(response))
            return result(
              "unavailable",
              "The provider returned no usable search service. Check credentials or the selected Ace workspace.",
            )
          if (response.funding === "free_fallback")
            return result(
              "unavailable",
              "Ace used the free fallback. Check the selected workspace before relying on funded research search.",
            )
          return result("verified", "The selected route answered a live search.")
        } catch (error) {
          const reason = error instanceof Error ? error.message : ""
          if (/HTTP (401|403)\b/.test(reason))
            return result("unavailable", "The provider rejected the credential. Reconnect it and try again.")
          if (/HTTP (402|429)\b/.test(reason))
            return result(
              "unavailable",
              "The provider reported a funding or rate limit. Check the account's balance and quota.",
            )
          return result(
            "unavailable",
            "The provider could not complete the search. Check connectivity and provider status.",
          )
        }
      },
    )
}
