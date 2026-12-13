import { useLanguage } from "@/context/language"
import { For, Show, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js"
import { Button } from "@synsci/ui/button"
import { Icon } from "@synsci/ui/icon"
import { Switch } from "@synsci/ui/switch"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useModels, type ModelKey } from "@/context/models"
import { usePlatform } from "@/context/platform"
import { productPreferences } from "@/context/product-preferences"
import {
  displayProviderForModel,
  groupModelRoutes,
  inferenceSource,
  inferenceSourceLabel,
  modelDisplayName,
  modelRouteValue,
  modelSummary,
} from "@/context/model-catalog"
import { type ModelRouteAccess } from "@/context/model-route-resolution"
import { useSettingsNav } from "./nav"
import { ModelRateDetails } from "./ModelRateDetails"
import { CodexConnection, GrokConnection } from "./CodexConnection"
import { SearchConnections } from "./SearchConnections"
import { ProviderKeys } from "./ProviderKeys"
import { ProviderProfiles } from "./ProviderProfiles"
import { modelGroup, modelGroupLabel, modelGroupRank } from "../model-groups"
import { FilterMenu, PanelBody, PanelHeader, PanelScroll, RowCopy, SearchInput, Section, steady } from "./_shared"
import { settingsApi } from "./api"
import "./models.css"
import { ProviderLogo } from "./ProviderLogo"

type AvailableModel = ReturnType<ReturnType<typeof useModels>["list"]>[number]

type RouteOption = {
  key: ModelKey
  source: AvailableModel
  routeAccess: ModelRouteAccess
  access: string
  provider: string
  providerLogo: string
  value: string
}

type Option = {
  key: ModelKey
  logicalKey: string
  label: string
  latest: boolean
  provider: string
  providerLogo: string
  access: string
  routes: RouteOption[]
  sourceRoutes: AvailableModel[]
  group: ReturnType<typeof modelGroup>
  pinned: boolean
  visible: boolean
  reasoning: boolean
  context: number
  local: boolean
  value: string
}

type Scope = "all" | "reasoning" | "latest" | "long"
type BillingPreference = { llm: "managed" | "byok" | null }
type OptionGroup<T> = { id: string; label: string; models: T[] }
function takeModelGroups<T>(groups: OptionGroup<T>[], limit: number): OptionGroup<T>[] {
  let remaining = Math.max(0, limit)
  const result: OptionGroup<T>[] = []
  for (const group of groups) {
    if (remaining <= 0) break
    const models = group.models.slice(0, remaining)
    if (models.length > 0) result.push({ ...group, models })
    remaining -= models.length
  }
  return result
}

const scopes: Array<{
  id: Scope
  label: "settings.models.all" | "settings.models.reasoning" | "settings.models.latest" | "settings.models.long"
}> = [
  { id: "all", label: "settings.models.all" },
  { id: "reasoning", label: "settings.models.reasoning" },
  { id: "latest", label: "settings.models.latest" },
  { id: "long", label: "settings.models.long" },
]

export default function Models() {
  const navigate = useSettingsNav()
  const language = useLanguage()
  const sync = useGlobalSync()
  const sdk = useGlobalSDK()
  const models = useModels()
  const platform = usePlatform()
  const fetchFn = platform.fetch ?? fetch
  const [query, setQuery] = createSignal("")
  const [scope, setScope] = createSignal<Scope>("all")
  const [catalogOpen, setCatalogOpen] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [billing, billingActions] = steady(
    createResource(() => settingsApi<BillingPreference>(sdk.url, fetchFn, "/settings/billing")),
  )
  const unsubscribeBilling = sync.onProvidersRefreshed(() => void billingActions.refetch())
  onCleanup(unsubscribeBilling)
  const routeOption = (item: AvailableModel): RouteOption => {
    const display = displayProviderForModel(item.provider, item.id)
    const key = { providerID: item.provider.id, modelID: item.id }
    const routeAccess =
      inferenceSource({
        providerID: item.provider.id,
        credential: item.provider.source,
        billing: sync.data.config.billing?.llm,
      }) ?? (item.provider.id.startsWith("synsci") ? "managed" : "byok")
    return {
      key,
      source: item,
      routeAccess,
      access: inferenceSourceLabel(routeAccess, item.provider.name),
      provider: display.name,
      providerLogo: display.id,
      value: modelRouteValue(key),
    }
  }

  const options = createMemo<Option[]>(() => {
    models.pinned.list()
    return groupModelRoutes({
      models: models.list(),
      recent: models.recent.list(),
    })
      .map((choice) => {
        const item = choice.model
        const key = { providerID: item.provider.id, modelID: item.id }
        const pinned = choice.routes.some((route) =>
          models.pinned.has({ providerID: route.provider.id, modelID: route.id }),
        )
        const display = displayProviderForModel(item.provider, item.id)
        const routes = choice.routes.map(routeOption)
        const access = [...new Set(routes.map((route) => route.access))].join(" + ")
        const local = choice.routes.some((route) => modelGroup(route) === "provider:Local models")
        return {
          group: modelGroup(item, pinned),
          key,
          logicalKey: choice.key,
          label: modelDisplayName(item.name, item.provider.id, item.id),
          latest: choice.routes.some((route) => route.latest),
          pinned,
          visible: choice.routes.some((route) => models.visible({ providerID: route.provider.id, modelID: route.id })),
          reasoning: item.capabilities.reasoning,
          context: item.limit.context,
          local,
          provider: display.name,
          providerLogo: display.id,
          access,
          routes,
          sourceRoutes: choice.routes,
          value: choice.key,
        }
      })
      .sort((a, b) => a.label.localeCompare(b.label) || a.logicalKey.localeCompare(b.logicalKey))
  })
  const filtered = createMemo(() => {
    const terms = query().trim().toLowerCase().split(/\s+/).filter(Boolean)
    return options().filter((model) => {
      if (!productPreferences.localModels() && model.local) return false
      if (scope() === "reasoning" && !model.reasoning) return false
      if (scope() === "latest" && !model.latest) return false
      if (scope() === "long" && model.context < 500_000) return false

      const label = modelGroupLabel(model.group).toLowerCase()
      const haystack =
        `${model.label} ${model.provider} ${model.access} ${model.value} ${model.routes.map((route) => route.value).join(" ")} ${label}`.toLowerCase()
      return terms.every((term) => {
        if (term === "is:reasoning") return model.reasoning
        if (term === "is:latest") return model.latest
        if (term === "is:long") return model.context >= 500_000
        if (term.startsWith("provider:")) return `${model.provider} ${label}`.toLowerCase().includes(term.slice(9))
        return haystack.includes(term)
      })
    })
  })
  const groups = createMemo(() => {
    const map = new Map<ReturnType<typeof modelGroup>, Option[]>()
    for (const model of filtered()) map.set(model.group, [...(map.get(model.group) ?? []), model])
    return [...map.entries()]
      .map(([id, items]) => ({ id, label: modelGroupLabel(id), models: items }))
      .sort((a, b) => modelGroupRank(a.id) - modelGroupRank(b.id) || a.label.localeCompare(b.label))
  })
  const [renderLimit, setRenderLimit] = createSignal(24)
  const visibleGroups = createMemo(() => takeModelGroups(groups(), renderLimit()))

  // Keep the catalog intentionally bounded. Search and filters still cover the
  // full set, while explicit expansion avoids silently mounting hundreds of
  // rows into a 25,000px settings page.
  createEffect(() => {
    query()
    scope()
    const total = filtered().length
    setRenderLimit(Math.min(24, total))
  })
  const [notice, setNotice] = createSignal<string>()
  const pinnedCount = createMemo(() => options().filter((model) => model.pinned).length)
  const visibleCount = createMemo(() => options().filter((model) => model.visible).length)
  const togglePin = (model: Option) => {
    if (model.pinned) {
      models.pinned.toggle(model.key)
      setNotice(language.t("settings.models.unpinned", { model: model.label }))
      return
    }
    const result = models.pinned.toggle(model.key)
    if (result.limited) {
      setNotice(language.t("settings.models.pinLimit"))
      return
    }
    if (result.pinned) models.setVisibility(model.key, true)
    setNotice(language.t("settings.models.pinned", { model: model.label }))
  }

  const setComposerVisibility = (model: Option, checked: boolean) => {
    if (!checked && model.pinned) models.pinned.toggle(model.key)
    models.setVisibility(model.key, checked)
    setNotice(
      checked
        ? language.t("settings.models.shown", { model: model.label })
        : language.t(model.pinned ? "settings.models.hiddenUnpinned" : "settings.models.hidden", {
            model: model.label,
          }),
    )
  }

  return (
    <div class="settings-models-panel h-full min-h-0">
      <PanelScroll>
        <PanelHeader
          title={language.t("settings.models.heading")}
          description={language.t("settings.models.description")}
        />
        <PanelBody>
          <Show when={error()}>
            <div role="alert" class="settings-alert text-12-regular" data-tone="critical">
              {error()}
            </div>
          </Show>
          <Section
            id="model-connections"
            title={language.t("settings.models.connections")}
            description={language.t("settings.models.connectionsDescription")}
          >
            <div class="settings-card models-connections-card">
              <CodexConnection />
              <ProviderProfiles providerID="anthropic" />
              <Show when={sync.data.provider_auth?.["xai-subscription"]?.[0]?.type === "oauth"}>
                <GrokConnection onError={setError} />
              </Show>
              <ProviderKeys onError={setError} />
              <SearchConnections />
            </div>
          </Section>

          <Section id="model-preferences" title={language.t("settings.models.preferences")}>
            <div class="settings-card settings-defaults-card models-preferences-card">
              <div class="settings-row models-preference-row">
                <RowCopy
                  title={language.t("settings.models.worker")}
                  description="Choose the model in Settings → General → Subagents. The selection applies to new assignments."
                />
                <Button
                  class="settings-panel-action models-secondary-action"
                  size="small"
                  variant="secondary"
                  onClick={() => navigate("general", "subagent-defaults")}
                >
                  Configure subagents
                </Button>
              </div>
              <div class="settings-row models-preference-row">
                <RowCopy
                  title={language.t("settings.models.composer")}
                  description={language.t("settings.models.composerDescription", {
                    visible: visibleCount(),
                    pinned: pinnedCount(),
                  })}
                />
                <Button
                  class="settings-panel-action models-secondary-action"
                  size="small"
                  variant="secondary"
                  aria-expanded={catalogOpen()}
                  aria-controls="composer-model-catalog"
                  onClick={() => setCatalogOpen((open) => !open)}
                >
                  {language.t(catalogOpen() ? "settings.models.done" : "settings.models.edit")}
                </Button>
              </div>
            </div>
            <Show when={catalogOpen()}>
              <div id="composer-model-catalog" class="models-catalog-disclosure">
                <p class="models-catalog-notice text-12-regular text-text-weak" aria-live="polite">
                  {notice() ?? language.t("settings.models.notice")}
                </p>
                <div class="models-catalog-toolbar">
                  <SearchInput
                    value={query()}
                    onInput={setQuery}
                    placeholder={language.t("settings.models.search")}
                    ariaLabel={language.t("settings.models.filter")}
                  />
                  <FilterMenu
                    options={scopes.map((scope) => ({ ...scope, label: language.t(scope.label) }))}
                    value={scope()}
                    onSelect={(value) => setScope(value as Scope)}
                    ariaLabel={language.t("settings.models.filterLabel")}
                  />
                </div>
                <div class="settings-card settings-model-catalog">
                  <For each={visibleGroups()}>
                    {(group) => (
                      <section aria-labelledby={`composer-models-${group.id.replace(/[^a-z0-9-]/gi, "-")}`}>
                        <div class="settings-list-header">
                          <h4
                            id={`composer-models-${group.id.replace(/[^a-z0-9-]/gi, "-")}`}
                            class="text-12-medium text-text-weak"
                          >
                            {group.label}
                          </h4>
                        </div>
                        <For each={group.models}>
                          {(model) => (
                            <div class="settings-row settings-model-row models-compact-row">
                              <div class="models-model-identity">
                                <span class="settings-row-logo" aria-hidden="true">
                                  <ProviderLogo id={model.providerLogo} label={model.provider} size="small" />
                                </span>
                                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <span class="flex min-w-0 items-center gap-2">
                                    <strong class="truncate text-14-medium text-text-strong">{model.label}</strong>
                                    <Show when={model.latest}>
                                      <span class="shrink-0 text-12-regular text-text-weak">
                                        {language.t("settings.models.latest")}
                                      </span>
                                    </Show>
                                  </span>
                                  <span class="truncate text-12-regular text-text-weak">
                                    {modelSummary({
                                      reasoning: model.reasoning,
                                      context: model.context,
                                      provider:
                                        model.routes.length > 1
                                          ? `${model.provider} · ${model.access}`
                                          : `${model.provider} · ${model.routes[0]?.access ?? model.access}`,
                                    })}
                                  </span>
                                  <details class="models-rate-details text-12-regular text-text-weak">
                                    <summary>{language.t("settings.models.rates")}</summary>
                                    <For each={model.routes}>
                                      {(route) => (
                                        <ModelRateDetails
                                          access={route.routeAccess}
                                          label={route.access}
                                          provider={route.provider}
                                          limit={route.source.limit}
                                          pricing={route.source.pricing}
                                          cost={route.source.cost}
                                          fast={route.source.modes?.fast?.cost}
                                          fastPricing={route.source.modes?.fast?.pricing}
                                        />
                                      )}
                                    </For>
                                  </details>
                                </div>
                              </div>
                              <div class="ml-auto flex max-w-full shrink-0 items-center gap-2">
                                <button
                                  type="button"
                                  class="settings-icon-action"
                                  data-pinned={model.pinned ? "true" : undefined}
                                  aria-pressed={model.pinned}
                                  aria-label={language.t(
                                    model.pinned ? "settings.models.unpin" : "settings.models.pin",
                                    { model: model.label },
                                  )}
                                  title={language.t(
                                    model.pinned ? "settings.models.unpinTitle" : "settings.models.pinTitle",
                                  )}
                                  onClick={() => togglePin(model)}
                                >
                                  <Icon name={model.pinned ? "pin-filled" : "pin"} size="small" />
                                </button>
                                <Switch
                                  hideLabel
                                  checked={model.visible}
                                  onChange={(checked) => setComposerVisibility(model, checked)}
                                >
                                  {language.t("settings.models.show", { model: model.label })}
                                </Switch>
                              </div>
                            </div>
                          )}
                        </For>
                      </section>
                    )}
                  </For>
                  <Show when={options().length === 0}>
                    <p class="models-catalog-empty" role="status">
                      {language.t("settings.models.empty")}
                    </p>
                  </Show>
                  <Show when={options().length > 0 && filtered().length === 0}>
                    <p class="px-4 py-6 text-center text-12-regular text-text-weak">
                      {language.t("settings.models.noMatch")}
                    </p>
                  </Show>
                  <Show when={renderLimit() < filtered().length}>
                    <div class="models-catalog-progress" role="status">
                      <span>
                        {language.t("settings.models.progress", { count: renderLimit(), total: filtered().length })}
                      </span>
                      <Button
                        class="settings-panel-action models-secondary-action"
                        size="small"
                        variant="secondary"
                        onClick={() => setRenderLimit((current) => Math.min(filtered().length, current + 24))}
                      >
                        {language.t("settings.models.more")}
                      </Button>
                    </div>
                  </Show>
                </div>
              </div>
            </Show>
          </Section>
        </PanelBody>
      </PanelScroll>
    </div>
  )
}
