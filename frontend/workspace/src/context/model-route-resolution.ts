import type { ModelKey } from "./model-catalog"

export type ModelBillingMode = "managed" | "byok" | null | undefined
export type ModelRouteAccess = "managed" | "byok" | "chatgpt"
export type ModelAccessRoute = ModelKey & { access: ModelRouteAccess }

const exactRoute = (left: ModelKey, right: ModelKey) =>
  left.providerID === right.providerID && left.modelID === right.modelID

/**
 * Pick one connected route for a logical model without folding provider
 * identities together. Automatic prefers an attached ChatGPT subscription;
 * Ace stays on managed inference; BYOK prefers a direct user route.
 * An already selected exact route always wins so changing effort or speed can
 * never move a request onto another credential.
 */
export function resolveModelAccessRoute<T extends ModelAccessRoute>(input: {
  routes: readonly T[]
  billing: ModelBillingMode
  current?: ModelKey
}): T | undefined {
  if (input.current) {
    const current = input.routes.find((route) => exactRoute(route, input.current!))
    if (current) return current
  }

  const priority: readonly ModelRouteAccess[] =
    input.billing === "managed"
      ? ["managed"]
      : input.billing === "byok"
        ? ["byok", "chatgpt"]
        : ["chatgpt", "byok", "managed"]

  for (const access of priority) {
    const route = input.routes.find((candidate) => candidate.access === access)
    if (route) return route
  }
}

/** The first-run Sol preference follows the connected account's actual model catalog. */
export function initialSolRoute(
  providers: readonly { id: string; source: string; models: Record<string, unknown> }[],
  billing: ModelBillingMode,
) {
  const candidates = [
    { providerID: "openai", modelID: "gpt-6.2-sol" },
    { providerID: "openai-codex", modelID: "gpt-6.2-sol" },
    { providerID: "openrouter", modelID: "openai/gpt-6.2-sol" },
  ].flatMap((route): ModelAccessRoute[] => {
    const provider = providers.find((item) => item.id === route.providerID)
    if (!provider?.models[route.modelID]) return []
    const access = provider.id === "openai-codex" ? "chatgpt" : provider.source === "managed" ? "managed" : "byok"
    return [{ ...route, access }]
  })
  return resolveModelAccessRoute({ routes: candidates, billing })
}
