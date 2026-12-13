import { Hono } from "hono"
import { describeRoute, validator, resolver } from "hono-openapi"
import z from "zod"
import { lazy } from "@synsci/util/lazy"
import { BrowserSettings } from "@/settings/browser"
import { Network } from "@/settings/network"
import { Sites } from "@/browser/sites"
import { errors } from "../../error"

const Payload = z.object({
  state: BrowserSettings.State,
  blocked: z.array(z.string()).describe("Hosts blocked for the browser and web fetch, exact host each"),
  scholarly: z.array(z.string()).describe("Domains of the opt-in scholarly publishers and university sign-in group"),
  research: z
    .array(z.object({ origin: z.string(), subdomains: z.boolean() }))
    .describe("The built-in research sites approved by default unless removed"),
})

async function payload(blocked?: string[]): Promise<z.input<typeof Payload>> {
  return {
    state: await BrowserSettings.get(),
    blocked: blocked ?? (await Network.get()).blocked,
    scholarly: Sites.SCHOLARLY,
    research: Sites.RESEARCH,
  }
}

const responses = {
  200: {
    description: "Browser settings, blocked hosts and the scholarly group",
    content: { "application/json": { schema: resolver(Payload) } },
  },
}

export const BrowserSettingsRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get browser settings",
        description:
          "Get the browser's settings (web browsing, visuals, approved sites, scholarly group, link sites), the blocked hosts and the scholarly group's domains.",
        operationId: "settings.browser.get",
        responses,
      }),
      async (c) => c.json(await payload()),
    )
    .put(
      "/",
      describeRoute({
        summary: "Set browser settings",
        description: "Replace the browser's settings. Blocked hosts are not part of them; remove one with unblock.",
        operationId: "settings.browser.set",
        responses: { ...responses, ...errors(400) },
      }),
      validator("json", BrowserSettings.State),
      async (c) => {
        // The body as sent (validated above): fields an earlier client leaves
        // out keep their stored values instead of taking the defaults.
        await BrowserSettings.set(await c.req.json())
        return c.json(await payload())
      },
    )
    .delete(
      "/blocked/:host",
      describeRoute({
        summary: "Unblock a host",
        description: "Remove one exact host from the blocked list that the browser and web fetch honour.",
        operationId: "settings.browser.unblock",
        responses: { ...responses, ...errors(400) },
      }),
      validator("param", z.object({ host: Network.Domain })),
      async (c) => {
        const state = await Network.unblock(c.req.valid("param").host)
        return c.json(await payload(state.blocked))
      },
    ),
)
