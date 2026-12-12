import { createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { uniqueBy } from "remeda"
import { createSimpleContext } from "@synsci/ui/context"
import { useProviders } from "@/hooks/use-providers"
import { Persist, persisted } from "@/utils/persist"
import {
  composerModelRoster,
  isChatModel,
  isFrontier,
  logicalModelKey,
  preferredModel,
  preferredModels,
  type ModelKey,
} from "./model-catalog"

export { canonicalKey, FRONTIER_MODELS, type ModelKey } from "./model-catalog"

export const RECOMMENDED_MODELS: ModelKey[] = [
  { providerID: "openai", modelID: "gpt-6.2-sol" },
  { providerID: "anthropic", modelID: "claude-opus-5.5" },
  { providerID: "moonshotai", modelID: "kimi-k3.1-pro" },
]

export const DEFAULT_PINNED_MODELS: ModelKey[] = []

type Visibility = "show" | "hide"
type User = ModelKey & { visibility: Visibility; favorite?: boolean }
type Store = {
  user: User[]
  recent: ModelKey[]
  /** The last model chosen in the composer. Kept here, outside any project
   * mount, so leaving a project or opening another one does not fall back to
   * the install default. */
  selected?: ModelKey
  pinned?: ModelKey[]
  variant?: Record<string, string | undefined>
  tier?: Record<string, string | undefined>
  context?: Record<string, number | undefined>
  /** The model menu's access filter: All, or one kind of access (Subscription, Wallet, Your key, Local). */
  routeFilter?: string
}

export const composerModelPreferenceKey = (model: ModelKey) => logicalModelKey(model.providerID, model.modelID)

export function connectedPinnedModels(current: readonly ModelKey[], connected: ReadonlySet<string>) {
  return uniqueBy(current, composerModelPreferenceKey)
    .filter((model) => connected.has(composerModelPreferenceKey(model)))
    .slice(0, 3)
}

export const togglePinned = (current: ModelKey[], model: ModelKey) => {
  const models = uniqueBy(current, (item) => logicalModelKey(item.providerID, item.modelID)).slice(0, 3)
  const key = logicalModelKey(model.providerID, model.modelID)
  const pinned = models.some((item) => logicalModelKey(item.providerID, item.modelID) === key)
  if (pinned) {
    return {
      models: models.filter((item) => logicalModelKey(item.providerID, item.modelID) !== key),
      pinned: false,
      limited: false,
    }
  }
  if (models.length >= 3) return { models, pinned: false, limited: true }
  return { models: [...models, model], pinned: true, limited: false }
}

export const { use: useModels, provider: ModelsProvider } = createSimpleContext({
  name: "Models",
  init: () => {
    const providers = useProviders()

    const [store, setStore, _, ready] = persisted(
      Persist.global("model", ["model.v1"]),
      createStore<Store>({
        user: [],
        recent: [],
        pinned: [],
        variant: {},
        tier: {},
        context: {},
      }),
    )

    const available = createMemo(() =>
      preferredModels(
        providers.connected().flatMap((p) =>
          Object.values(p.models)
            .map((m) => ({
              ...m,
              provider: p,
            }))
            .filter(isChatModel),
        ),
      ),
    )

    const visibility = createMemo(() => {
      const map = new Map<string, Visibility>()
      for (const item of store.user) map.set(composerModelPreferenceKey(item), item.visibility)
      return map
    })

    // "latest" = the newest model per (provider, family), decided by release_date
    // rather than a catalog "(latest)" name string. That string goes stale the
    // moment a newer model ships — e.g. Opus 4.8 lands but 4.5 keeps the tag — so
    // it mislabelled superseded models as latest across every provider.
    const list = createMemo(() => {
      const items = available()
      const newestByFamily = new Map<string, string>()
      for (const m of items) {
        const family = m.family?.trim()
        const released = m.release_date?.trim()
        if (!family || !released) continue
        const key = `${m.provider.id}:${family}`
        const current = newestByFamily.get(key)
        if (!current || released > current) newestByFamily.set(key, released)
      }
      return items.map((m) => {
        const family = m.family?.trim()
        const released = m.release_date?.trim()
        const latest = !!family && !!released && newestByFamily.get(`${m.provider.id}:${family}`) === released
        return {
          ...m,
          name: m.name.replace("(latest)", "").trim(),
          latest,
        }
      })
    })

    const find = (key: ModelKey) => preferredModel(list(), key)

    function update(model: ModelKey, state: Visibility) {
      const key = composerModelPreferenceKey(model)
      const previous = store.user.find((item) => composerModelPreferenceKey(item) === key)
      setStore("user", [
        ...store.user.filter((item) => composerModelPreferenceKey(item) !== key),
        { ...previous, ...model, visibility: state },
      ])
    }

    // Are any of the connected providers exposing a frontier model at all? If
    // not (e.g. a lone local model, or a BYOK key with no frontier tier), the
    // frontier-only default would empty the picker — so fall back to show-all.
    const frontier = createMemo(() => {
      const managed = new Set(composerModelRoster(available(), "managed").map((slot) => slot.key))
      return new Set(
        available().flatMap((model) => {
          const route = { providerID: model.provider.id, modelID: model.id }
          const key = composerModelPreferenceKey(route)
          return isFrontier(route) || (model.provider.source === "managed" && managed.has(key)) ? [key] : []
        }),
      )
    })

    const visible = (model: ModelKey) => {
      const key = composerModelPreferenceKey(model)
      const state = visibility().get(key)
      // Explicit logical-model choice always wins across managed, subscription,
      // and direct-key routes (set here or implicitly via local.set()).
      if (state === "hide") return false
      if (state === "show") return true
      // Default: only the curated frontier set surfaces in the picker. The full
      // catalog stays one click away in Manage Models. If no frontier model is
      // connected, show everything so the picker is never empty.
      if (!frontier().size) return true
      return frontier().has(key)
    }

    const setVisibility = (model: ModelKey, state: boolean) => {
      update(model, state ? "show" : "hide")
    }

    const push = (model: ModelKey) => {
      const uniq = uniqueBy([model, ...store.recent], (x) => x.providerID + x.modelID)
      if (uniq.length > 5) uniq.pop()
      setStore("recent", uniq)
    }

    const select = (model: ModelKey | undefined) => {
      setStore("selected", model ? { providerID: model.providerID, modelID: model.modelID } : undefined)
    }

    // New installations start unpinned. The composer derives its suggested set
    // from available models, so pinning is always an explicit user choice.
    const connected = createMemo(() => new Set(list().map((model) => logicalModelKey(model.provider.id, model.id))))
    const pinned = createMemo(() => connectedPinnedModels(store.pinned ?? [], connected()))
    const isPinned = (model: ModelKey) => {
      const key = logicalModelKey(model.providerID, model.modelID)
      return pinned().some((item) => logicalModelKey(item.providerID, item.modelID) === key)
    }
    const togglePin = (model: ModelKey) => {
      const result = togglePinned(pinned(), model)
      if (!result.limited) setStore("pinned", result.models)
      return { pinned: result.pinned, limited: result.limited }
    }

    const variantKey = (model: ModelKey) => `${model.providerID}/${model.modelID}`
    const getVariant = (model: ModelKey) => store.variant?.[variantKey(model)]

    const setVariant = (model: ModelKey, value: string | undefined) => {
      const key = variantKey(model)
      if (!store.variant) {
        setStore("variant", { [key]: value })
        return
      }
      setStore("variant", key, value)
    }

    const getTier = (model: ModelKey) => store.tier?.[variantKey(model)]

    const setTier = (model: ModelKey, value: string | undefined) => {
      const key = variantKey(model)
      if (!store.tier) {
        setStore("tier", { [key]: value })
        return
      }
      setStore("tier", key, value)
    }

    const getContext = (model: ModelKey) => store.context?.[variantKey(model)]

    const setContext = (model: ModelKey, value: number | undefined) => {
      const key = variantKey(model)
      if (!store.context) {
        setStore("context", { [key]: value })
        return
      }
      setStore("context", key, value)
    }

    return {
      ready,
      list,
      find,
      visible,
      setVisibility,
      recent: {
        list: createMemo(() => store.recent),
        push,
      },
      selected: {
        get: () => store.selected,
        set: select,
      },
      pinned: {
        list: pinned,
        has: isPinned,
        toggle: togglePin,
      },
      variant: {
        get: getVariant,
        set: setVariant,
      },
      tier: {
        get: getTier,
        set: setTier,
      },
      context: {
        get: getContext,
        set: setContext,
      },
      routeFilter: {
        get: () => store.routeFilter ?? "All",
        set: (value: string) => setStore("routeFilter", value),
      },
    }
  },
})
