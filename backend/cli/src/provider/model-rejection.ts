import type { APICallError } from "ai"
import path from "path"
import { Auth } from "../auth"
import { Global } from "../global"
import { CodexModels } from "./codex-models"
import { ModelFamily } from "./family"

/**
 * Models a route answered "not served" for (roadmap #37). A rejected model is
 * hidden on that route only, so nobody picks it again and gets the same error;
 * the record lasts a day, and ChatGPT sign-in's clears when Codex's list
 * changes. The Wallet route is never marked: Ace keeps its own catalog.
 */
export namespace ModelRejection {
  const TTL_MS = 24 * 60 * 60 * 1000
  const file = () => path.join(Global.Path.data, "model-rejections.json")

  type Records = Record<string, Record<string, string>>
  let memory: Records | undefined

  /** Forget what was read from disk (tests). */
  export function reset() {
    memory = undefined
  }

  async function load(): Promise<Records> {
    memory ??= await Bun.file(file())
      .json()
      .catch(() => ({}))
    return memory!
  }

  async function save(records: Records) {
    memory = records
    await Bun.write(file(), JSON.stringify(records))
  }

  const wallet = (providerID: string) => providerID === "synsci" || providerID.startsWith("synsci-")

  /** Whether `error` is the route saying it doesn't serve the requested model. */
  export function match(providerID: string, error: APICallError): boolean {
    if (wallet(providerID)) return false
    const status = error.statusCode
    const text = `${error.responseBody ?? ""}\n${error.message ?? ""}`
    // ChatGPT sign-in (Codex): 400 "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."
    if (status === 400 && /model is not supported when using codex/i.test(text)) return true
    // OpenAI and OpenAI-compatible APIs.
    if (status === 404 && /"code"\s*:\s*"model_not_found"/.test(text)) return true
    // Anthropic.
    if (status === 404 && /not_found_error/.test(text) && /model:/i.test(text)) return true
    // OpenRouter.
    if (status === 400 && /is not a valid model id/i.test(text)) return true
    return false
  }

  function scope(providerID: string, profile?: string) {
    return profile && profile !== "default" ? providerID + "/" + profile : providerID
  }

  async function current(providerID: string) {
    if (providerID !== "openai-codex" && providerID !== "anthropic") return "default"
    const auth = await Auth.get(providerID)
    return auth ? Auth.profileID(auth) : "default"
  }

  export async function record(providerID: string, modelID: string, at = new Date(), profile?: string) {
    if (wallet(providerID)) return
    const key = scope(providerID, profile ?? (await current(providerID)))
    const records = { ...(await load()) }
    records[key] = { ...records[key], [modelID]: at.toISOString() }
    await save(records)
  }

  /** A function telling whether a route rejected a model in the last day. */
  export async function active(
    snapshot?: Record<string, Auth.Info>,
  ): Promise<(providerID: string, modelID: string) => boolean> {
    const records = await load()
    const credentials = snapshot ?? (await Auth.all())
    const now = Date.now()
    return (providerID, modelID) => {
      const auth = credentials[providerID]
      const at = records[scope(providerID, auth && Auth.profileID(auth))]?.[modelID]
      return !!at && now - Date.parse(at) < TTL_MS
    }
  }

  export async function rejected(providerID: string, modelID: string) {
    return (await active())(providerID, modelID)
  }

  export async function clear(providerID: string, profile?: string) {
    const key = scope(providerID, profile ?? (await current(providerID)))
    const records = { ...(await load()) }
    if (!records[key]) return
    delete records[key]
    await save(records)
  }

  /**
   * Called with a failed request's error: when it is the route saying it
   * doesn't serve the model, record that, hide the model, ask Codex for its
   * list again (ChatGPT sign-in), and return what to tell the person.
   * Anything else returns undefined and changes nothing. Never throws.
   */
  export async function handle(
    providerID: string,
    modelID: string,
    error: unknown,
    profile?: string,
  ): Promise<string | undefined> {
    try {
      const { APICallError } = await import("ai")
      if (!APICallError.isInstance(error) || !match(providerID, error)) return undefined
      // Never attribute a late response to the profile that happens to be
      // active when the model list finishes refreshing.
      const owner = profile ?? (await current(providerID))
      if (providerID === "openai-codex") await CodexModels.refresh("rejection", owner)
      if (owner !== (await current(providerID))) return undefined
      await record(providerID, modelID, new Date(), owner)
      const { Provider } = await import("./provider")
      Provider.invalidate()
      return await notice(providerID, modelID)
    } catch {
      return undefined
    }
  }

  /** What to say when a requested model can't be used: what replaced it on
   * that route when the route still works, else the generic connect help. */
  export async function unavailable(providerID: string, modelID: string): Promise<string> {
    const explained = await notice(providerID, modelID).catch(() => undefined)
    return (
      explained ??
      `Model ${providerID}/${modelID} is not available. Add your own API key (\`openscience keys add\`) or connect a provider in Customize → Models, then choose a model.`
    )
  }

  /** The model to use instead of `modelID` on a route: Codex's named
   * successor when it lists one, else the route's newest model. */
  export async function replacement(
    providerID: string,
    modelID: string,
    models: Record<string, { id: string; release_date?: string }>,
  ): Promise<string | undefined> {
    if (providerID === "openai-codex") {
      const successor = (await CodexModels.current()).entries.find((item) => item.id === modelID)?.successor?.id
      if (successor && models[successor]) return successor
    }
    return Object.entries(models)
      .filter(([id]) => id !== modelID)
      .toSorted(([, a], [, b]) => (b.release_date ?? "").localeCompare(a.release_date ?? ""))[0]?.[0]
  }

  const ROUTE_NAMES: Record<string, string> = { "openai-codex": "ChatGPT sign-in" }

  /**
   * What to tell someone whose model this route no longer offers: the model,
   * the route, and what to use instead (Codex's successor, else the route's
   * newest model). Undefined when the route still offers the model.
   */
  export async function notice(providerID: string, modelID: string): Promise<string | undefined> {
    const { Provider } = await import("./provider")
    // Recorded now, or no longer in the route's catalog.
    const offered =
      !(await rejected(providerID, modelID)) &&
      (await Provider.getModel(providerID, modelID)
        .then(() => true)
        .catch(() => false))
    if (offered) return undefined
    const providers = await Provider.list()
    const route = providers[providerID]
    if (!route) return undefined
    const codex = providerID === "openai-codex" ? await CodexModels.current() : undefined
    const entry = codex?.entries.find((item) => item.id === modelID)
    const { ModelsDev } = await import("./models")
    const catalog = await ModelsDev.get()
    const vendor = providerID === "openai-codex" ? "openai" : providerID
    // The model's own name: from the vendor's route, else the catalog.
    const same = (model: { id: string }) => ModelFamily.dotted(model.id) === ModelFamily.dotted(modelID)
    const known =
      Object.values(providers[vendor]?.models ?? {}).find(same) ??
      Object.values(catalog[vendor]?.models ?? {}).find(same)
    const name = known?.name ?? entry?.name ?? modelID
    const replacementID = await replacement(providerID, modelID, route.models)
    const successor = replacementID ? route.models[replacementID] : undefined
    const routeName = ROUTE_NAMES[providerID] ?? route.name
    return `${name} is no longer offered on ${routeName}. Choose another model${successor ? `, for example ${successor.name}` : ""}.`
  }
}
