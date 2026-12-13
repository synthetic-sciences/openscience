import { type Context, Hono } from "hono"
import { Auth } from "../../auth"
import { describeRoute, validator, resolver } from "hono-openapi"
import z from "zod"
import { Config } from "../../config/config"
import { Provider } from "../../provider/provider"
import { ModelsDev } from "../../provider/models"
import { ProviderAuth } from "../../provider/auth"
import { mapValues } from "remeda"
import { errors } from "../error"
import { lazy } from "@synsci/util/lazy"

const profileResponses = {
  200: { description: "Updated provider profile", content: { "application/json": { schema: resolver(z.boolean()) } } },
  ...errors(400),
}
const profileParams = z.object({
  providerID: Auth.ProfileProvider,
  profileID: z.union([z.literal("default"), z.uuid()]),
})

async function checkProfileConnection(providerID: Auth.ProfileProvider) {
  const config = await Config.get()
  const options = config.provider?.[providerID]?.options
  if (
    config.disabled_providers?.includes(providerID) ||
    (config.enabled_providers && !config.enabled_providers.includes(providerID))
  )
    throw new Auth.ProfileError("This provider is disabled by configuration.")
  if (options?.apiKey || options?.tokenCommand)
    throw new Auth.ProfileError("Remove the configured provider credential before switching profiles.")
}

async function changeProfile(
  c: Context,
  providerID: Auth.ProfileProvider,
  action: Parameters<typeof Auth.changeProfile>[1],
) {
  try {
    if (action.kind !== "remove") await checkProfileConnection(providerID)
    await Auth.changeProfile(providerID, action)
  } catch (error) {
    if (error instanceof Auth.ProfileError) return c.json({ error: error.message }, 400)
    throw error
  }
  Provider.invalidate()
  return c.json(true)
}

export const ProviderRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        summary: "List providers",
        description: "Get a list of all available AI providers, including both available and connected ones.",
        operationId: "provider.list",
        responses: {
          200: {
            description: "List of providers",
            content: {
              "application/json": {
                schema: resolver(
                  z.object({
                    all: Provider.Info.array(),
                    default: z.record(z.string(), z.string()),
                    connected: z.array(z.string()),
                  }),
                ),
              },
            },
          },
        },
      }),
      validator(
        "query",
        z.object({
          refresh: z
            .enum(["true", "false"])
            .optional()
            .describe("Re-read managed model pricing now, skipping its cache and failure cooldown"),
        }),
      ),
      async (c) => {
        const config = await Config.get()
        const disabled = new Set(config.disabled_providers ?? [])
        const enabled = config.enabled_providers ? new Set(config.enabled_providers) : undefined

        const allProviders = await ModelsDev.get()
        const filteredProviders: Record<string, (typeof allProviders)[string]> = {}
        for (const [key, value] of Object.entries(allProviders)) {
          if ((enabled ? enabled.has(key) : true) && !disabled.has(key)) {
            filteredProviders[key] = value
          }
        }

        const connected = await Provider.list({ refresh: c.req.valid("query").refresh === "true" })
        const providers = Object.assign(
          mapValues(filteredProviders, (x) => Provider.advertised(Provider.fromModelsDevProvider(x))),
          connected,
        )
        const redacted = Object.values(providers).map(Provider.redact)
        return c.json({
          all: redacted,
          default: Provider.defaults(providers),
          connected: Object.keys(connected),
        })
      },
    )
    .get(
      "/auth",
      describeRoute({
        summary: "Get provider auth methods",
        description: "Retrieve available authentication methods for all AI providers.",
        operationId: "provider.auth",
        responses: {
          200: {
            description: "Provider auth methods",
            content: {
              "application/json": {
                schema: resolver(z.record(z.string(), z.array(ProviderAuth.Method))),
              },
            },
          },
        },
      }),
      async (c) => {
        return c.json(await ProviderAuth.methods())
      },
    )
    .get(
      "/:providerID/profiles",
      describeRoute({
        operationId: "provider.profiles",
        summary: "List local provider profiles without credentials",
        responses: {
          200: {
            description: "Saved profiles",
            content: { "application/json": { schema: resolver(Auth.Profile.array()) } },
          },
          ...errors(400),
        },
      }),
      validator("param", z.object({ providerID: Auth.ProfileProvider })),
      async (c) => {
        const { providerID } = c.req.valid("param")
        c.header("Cache-Control", "no-store")
        return c.json(await Auth.profiles(providerID, { usage: true }))
      },
    )
    .post(
      "/:providerID/profiles",
      describeRoute({
        operationId: "provider.addProfile",
        summary: "Save and activate an Anthropic API key profile",
        responses: profileResponses,
      }),
      validator("param", z.object({ providerID: z.literal("anthropic") })),
      validator("json", z.object({ label: Auth.ProfileLabel, key: z.string().trim().min(1) })),
      async (c) => {
        const { providerID } = c.req.valid("param")
        const input = c.req.valid("json")
        return changeProfile(c, providerID, {
          kind: "add",
          label: input.label,
          credential: { type: "api", key: input.key },
        })
      },
    )
    .post(
      "/:providerID/profiles/:profileID",
      describeRoute({
        operationId: "provider.activateProfile",
        summary: "Use a saved account for subsequent provider requests",
        responses: profileResponses,
      }),
      validator("param", profileParams),
      async (c) => {
        const { providerID, profileID } = c.req.valid("param")
        return changeProfile(c, providerID, { kind: "activate", id: profileID })
      },
    )
    .delete(
      "/:providerID/profiles/:profileID",
      describeRoute({
        operationId: "provider.removeProfile",
        summary: "Remove one saved profile without choosing another",
        responses: profileResponses,
      }),
      validator("param", profileParams),
      async (c) => {
        const { providerID, profileID } = c.req.valid("param")
        return changeProfile(c, providerID, { kind: "remove", id: profileID })
      },
    )
    .post(
      "/:providerID/oauth/authorize",
      describeRoute({
        summary: "OAuth authorize",
        description: "Initiate OAuth authorization for a specific AI provider to get an authorization URL.",
        operationId: "provider.oauth.authorize",
        responses: {
          200: {
            description: "Authorization URL and method",
            content: {
              "application/json": {
                schema: resolver(ProviderAuth.Authorization.optional()),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator(
        "param",
        z.object({
          providerID: z.string().meta({ description: "Provider ID" }),
        }),
      ),
      validator(
        "json",
        z.object({
          method: z.number().meta({ description: "Auth method index" }),
          label: Auth.ProfileLabel.optional(),
        }),
      ),
      async (c) => {
        const providerID = c.req.valid("param").providerID
        const { method, label } = c.req.valid("json")
        try {
          if (label && providerID === "openai-codex") await checkProfileConnection(providerID)
          const result = await ProviderAuth.authorize({
            label,
            providerID,
            method,
          })
          return c.json(result)
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          return c.json({ error: message }, { status: 400 })
        }
      },
    )
    .post(
      "/:providerID/oauth/callback",
      describeRoute({
        summary: "OAuth callback",
        description: "Handle the OAuth callback from a provider after user authorization.",
        operationId: "provider.oauth.callback",
        responses: {
          200: {
            description: "OAuth callback processed successfully",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator(
        "param",
        z.object({
          providerID: z.string().meta({ description: "Provider ID" }),
        }),
      ),
      validator(
        "json",
        z.object({
          method: z.number().meta({ description: "Auth method index" }),
          code: z.string().optional().meta({ description: "OAuth authorization code" }),
          flowID: z.uuid().optional(),
        }),
      ),
      async (c) => {
        const providerID = c.req.valid("param").providerID
        const { method, code, flowID } = c.req.valid("json")
        try {
          if (flowID && providerID === "openai-codex") await checkProfileConnection(providerID)
          await ProviderAuth.callback({ providerID, method, code, flowID })
        } catch (error) {
          if (error instanceof Auth.ProfileError) return c.json({ error: error.message }, 400)
          throw error
        }
        Provider.invalidate()
        return c.json(true)
      },
    ),
)
