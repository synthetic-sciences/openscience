import { Popover as Kobalte } from "@kobalte/core/popover"
import { createMediaQuery } from "@solid-primitives/media"
import type { ProviderProfile, ProviderProfilesData } from "@synsci/sdk/v2/client"
import { Button } from "@synsci/ui/button"
import { Icon } from "@synsci/ui/icon"
import { IconButton } from "@synsci/ui/icon-button"
import { ProviderIcon } from "@synsci/ui/provider-icon"
import { iconNames, type IconName } from "@synsci/ui/icons/provider"
import { useDialog } from "@synsci/ui/context/dialog"
import { Switch } from "@synsci/ui/switch"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocal } from "@/context/local"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useGlobalSync } from "@/context/global-sync"
import {
  chosenModelRoute,
  composerModelRoster,
  displayProviderForModel,
  filterModelRoutes,
  groupModelRoutes,
  inferenceSource,
  logicalModelKey,
  modelContext,
  modelDisplayName,
  modelFunding,
  modelSummary,
  parseModelRoute,
  routeFilters,
  type ModelFunding,
  type RouteFilter,
} from "@/context/model-catalog"
import { DialogSettings } from "./dialog-settings"
import { catalogGroup, modelGroupLabel, modelGroupLabelRank } from "./model-groups"
import { exactRouteFastMode, type FastMode } from "./model-fast"
import { rateBasis, rateLine, routeRates, type RouteRates } from "@/context/model-pricing"
import { modelControl } from "./model-presentation"
import { composerOverlays, registerOverlay } from "./overlay-group"
import { curateQuickModelRows, curateQuickModels } from "./model-quick"
import { ProfileLimits } from "./profile-limits"
import "./model-settings-popover.css"

export const modelMenuRow =
  "model-settings-row flex w-full min-w-0 items-center justify-between text-left transition-colors"
const row = modelMenuRow
const CATALOG_FIRST_CHUNK = 24
const CATALOG_CHUNK = 32

export function takeCatalogGroups<T>(groups: Array<[string, T[]]>, limit: number): Array<[string, T[]]> {
  let remaining = Math.max(0, limit)
  const result: Array<[string, T[]]> = []
  for (const [label, models] of groups) {
    if (remaining <= 0) break
    const visible = models.slice(0, remaining)
    if (visible.length > 0) result.push([label, visible])
    remaining -= visible.length
  }
  return result
}

const MODEL_RADIO_KEYS = ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"] as const

export function modelRadioTabKey(keys: string[], selected?: string, focused?: string) {
  if (focused && keys.includes(focused)) return focused
  if (selected && keys.includes(selected)) return selected
  return keys[0]
}

function modelRadioNavigationTarget(scope: HTMLElement, target: EventTarget | null, key: string) {
  if (!MODEL_RADIO_KEYS.includes(key as (typeof MODEL_RADIO_KEYS)[number])) return undefined
  if (!(target instanceof HTMLElement) || target.getAttribute("role") !== "radio") return undefined
  const items = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')).filter(
    (item) => item.closest('[role="radiogroup"]') === scope,
  )
  const index = items.indexOf(target as HTMLButtonElement)
  if (index < 0 || items.length === 0) return undefined
  const next =
    key === "Home"
      ? 0
      : key === "End"
        ? items.length - 1
        : key === "ArrowDown" || key === "ArrowRight"
          ? (index + 1) % items.length
          : (index <= 0 ? items.length : index) - 1
  return items[next]
}

export function focusModelRadio(event: KeyboardEvent) {
  const scope = event.currentTarget
  if (!(scope instanceof HTMLElement)) return
  const item = modelRadioNavigationTarget(scope, event.target, event.key)
  if (!item) return
  event.preventDefault()
  event.stopPropagation()
  item.focus()
}

const providerIcon = (id: string) => {
  const alias = id === "meta" ? "llama" : id === "openai-codex" ? "openai" : id
  return iconNames.includes(alias as IconName) ? (alias as IconName) : undefined
}

export const providerLabels: Record<string, string> = {
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  google: "Google",
  moonshotai: "Moonshot AI",
  openai: "OpenAI",
  qwen: "Qwen",
  xai: "xAI",
  zai: "Z.AI",
}

/** The access filter above a model list: All, then each kind of access that has a connected model. Hidden when
 * there is only one kind, since a filter with a single choice only takes space. */
export const RouteFilterChips: Component<{
  filters: readonly ModelFunding[]
  value: RouteFilter
  onChange: (filter: RouteFilter) => void
}> = (props) => (
  <Show when={props.filters.length}>
    <div class="model-settings-filters" role="radiogroup" aria-label="Access" data-model-route-filters>
      <For each={["All", ...props.filters] as RouteFilter[]}>
        {(filter) => (
          <button
            type="button"
            role="radio"
            data-model-route-filter={filter}
            aria-checked={props.value === filter}
            class="model-settings-filter"
            onClick={() => props.onChange(filter)}
          >
            {filter}
          </button>
        )}
      </For>
    </div>
  </Show>
)

export const ModelMark: Component<{ id: string; name: string }> = (props) => (
  <span class="model-settings-logo" aria-hidden="true">
    <Show when={providerIcon(props.id)} fallback={<span>{props.name.charAt(0).toUpperCase()}</span>}>
      {(icon) => <ProviderIcon id={icon()} />}
    </Show>
  </span>
)

export { modelSummary } from "@/context/model-catalog"
export { inferenceSource, inferenceSourceLabel } from "@/context/model-catalog"

type ModelOptionListProps = {
  id: string
  kind: "effort" | "route" | "context"
  title: string
  current: string
  options: Array<{ id: string; label: string }>
  compact?: boolean
  onSelect: (id: string) => void
  onDone?: () => void
}

export const ModelOptionList: Component<ModelOptionListProps> = (props) => {
  const [selected, setSelected] = createSignal(props.current)

  createEffect(() => setSelected(props.current))

  const select = (id: string) => {
    setSelected(id)
    props.onSelect(id)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const scope = event.currentTarget
    if (!(scope instanceof HTMLElement)) return
    const item = modelRadioNavigationTarget(scope, event.target, event.key)
    const value = item?.dataset.modelOptionId
    if (!item || !value) return
    event.preventDefault()
    event.stopPropagation()
    item.focus()
    select(value)
  }

  // Compact lists sit on a six-track grid with two tracks per option: three
  // to a row, and a short last row (5 → 3 + 2, 7 → 3 + 3 + 1) centres its
  // options instead of leaving a dead cell. Four options make two rows of two.
  const columns = () => (props.options.length === 4 ? 2 : Math.min(3, props.options.length))
  const placement = (index: number) => {
    const per = columns()
    const span = 6 / per
    const count = props.options.length
    const rest = count % per
    const lastRow = index >= count - rest
    if (!rest || !lastRow || rest === per) return { "grid-column": `span ${span}` }
    const offset = (6 - rest * span) / 2
    return { "grid-column": `${offset + (index - (count - rest)) * span + 1} / span ${span}` }
  }

  return (
    <div data-model-option-group={props.kind} data-model-options-compact={props.compact ? "" : undefined}>
      <div id={props.id} role="radiogroup" aria-label={props.title} class="flex flex-col" onKeyDown={onKeyDown}>
        <For each={props.options}>
          {(option, index) => (
            <button
              type="button"
              role="radio"
              data-model-option={props.kind}
              data-model-option-id={option.id}
              aria-checked={selected() === option.id}
              tabindex={selected() === option.id ? 0 : -1}
              class={row}
              style={props.compact ? placement(index()) : undefined}
              onClick={() => {
                select(option.id)
                props.onDone?.()
              }}
            >
              <span class="model-settings-setting">
                <span data-model-menu-label>{option.label}</span>
              </span>
              <Show when={!props.compact && selected() === option.id}>
                <Icon name="check" size="small" class="model-settings-check" aria-hidden="true" />
              </Show>
            </button>
          )}
        </For>
      </div>
    </div>
  )
}

type ModelPopoverSurfaceProps = {
  kind: "model" | "effort"
  view: "root" | "models" | "effort" | "profiles"
  accessory?: JSX.Element
  title: string
  close: () => void
  onBack?: () => void
  backLabel?: string
  initialFocus?: string
  contentRef?: (element: HTMLElement) => void
  onKeyDown?: JSX.EventHandlerUnion<HTMLDivElement, KeyboardEvent>
  notice?: string
  children: JSX.Element
}

export const ModelPopoverSurface: Component<ModelPopoverSurfaceProps> = (props) => {
  let content: HTMLElement | undefined

  return (
    <Kobalte.Portal>
      <div data-mobile-model-settings-overlay onPointerDown={props.close} />
      <Kobalte.Content
        ref={(element) => {
          content = element
          props.contentRef?.(element)
        }}
        role="dialog"
        data-model-settings-popover
        data-model-popover-kind={props.kind}
        data-model-settings-view={props.view}
        class="z-50 outline-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-strong focus-visible:outline-offset-2"
        onKeyDown={props.onKeyDown}
        onEscapeKeyDown={(event) => {
          if (props.view !== "profiles") return
          event.preventDefault()
          props.onBack?.()
        }}
        onOpenAutoFocus={(event) => {
          if (!props.initialFocus) return
          event.preventDefault()
          queueMicrotask(() => {
            const target = content?.querySelector<HTMLElement>(props.initialFocus!)
            target?.focus()
            target?.scrollIntoView({ block: "nearest" })
          })
        }}
      >
        <header class="model-settings-popover__header" data-model-popover-header>
          <Show when={props.onBack}>
            {(onBack) => (
              <IconButton
                type="button"
                icon="chevron-left"
                variant="ghost"
                class="model-settings-popover__back"
                data-model-menu-back={props.kind}
                aria-label={props.backLabel ?? "Back"}
                onClick={onBack()}
              />
            )}
          </Show>
          <Kobalte.Title class="model-settings-popover__title">{props.title}</Kobalte.Title>
          {props.accessory}
          <IconButton
            type="button"
            icon="close"
            variant="ghost"
            class="model-settings-popover__close"
            aria-label={`Close ${props.kind === "model" ? "model selector" : "model options"}`}
            onClick={props.close}
          />
        </header>
        <Show when={props.notice}>
          <p class="sr-only" aria-live="polite">
            {props.notice}
          </p>
        </Show>
        <div class="model-settings-popover__body" data-model-settings-layout>
          {props.children}
        </div>
      </Kobalte.Content>
    </Kobalte.Portal>
  )
}

type ModelEffortPanelProps = {
  current: string
  options: Array<{ id: string; label: string }>
  fast?: FastMode
  context?: { current: string; options: Array<{ id: string; label: string }> }
  /** What the route charges, present once its pricing is known. */
  rates?: RouteRates
  onEffortSelect: (id: string) => void
  onTierSelect: (id: "standard" | "fast") => void
  onContextSelect?: (id: string) => void
  unavailable?: { loading: boolean; error: boolean; refresh: () => void }
}

export const ModelEffortPanel: Component<ModelEffortPanelProps> = (props) => {
  // The first pricing tier is the step a long prompt pays; a context cap at
  // or below its threshold means the step is never reached.
  const cap = () => {
    const value = Number(props.context?.current)
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  const step = () => {
    const tier = props.rates?.tiers[0]
    if (!tier || !props.context || props.context.options.length < 2) return
    const limit = cap()
    if (limit !== undefined && limit <= tier.threshold) return
    return tier
  }
  return (
    <div data-model-effort-panel>
      <Show when={props.unavailable}>
        {(unavailable) => (
          <section
            class="model-settings-option-section model-settings-options-unavailable"
            aria-label={props.options.length > 0 ? "Current rates unavailable" : "Model options unavailable"}
          >
            <p>
              {props.options.length > 0
                ? "Current Ace rates have not loaded. Verified effort choices are still available."
                : "Model options and current rates aren’t available yet for this Ace workspace."}
            </p>
            <Show when={unavailable().error}>
              <p role="alert">Could not refresh model options. Try again.</p>
            </Show>
            <Button
              type="button"
              variant="secondary"
              data-model-options-refresh
              disabled={unavailable().loading}
              onClick={() => unavailable().refresh()}
            >
              {unavailable().loading ? "Refreshing…" : "Refresh options"}
            </Button>
          </section>
        )}
      </Show>
      <Show when={props.options.length > 0}>
        <section
          class="model-settings-option-section"
          aria-label={
            props.options.some((option) => option.id.endsWith("-tokens")) ? "Thinking budget" : "Reasoning effort"
          }
        >
          <div class="model-settings-heading">
            {props.options.some((option) => option.id.endsWith("-tokens")) ? "Thinking budget" : "Effort"}
          </div>
          <ModelOptionList
            id="model-effort-options"
            kind="effort"
            title={
              props.options.some((option) => option.id.endsWith("-tokens")) ? "Thinking budget" : "Reasoning effort"
            }
            current={props.current}
            options={props.options}
            compact
            onSelect={props.onEffortSelect}
          />
        </section>
      </Show>
      <Show when={props.fast}>
        {(fast) => (
          <section class="model-settings-option-section model-settings-speed-section" aria-label="Fast mode">
            <div class="model-settings-heading">Speed</div>
            <div data-model-fast-toggle data-disabled={fast().offered ? undefined : "true"}>
              <Switch
                checked={fast().active}
                disabled={!fast().offered}
                onChange={(checked) => props.onTierSelect(checked ? "fast" : "standard")}
              >
                <span class="model-settings-fast-label">Fast mode</span>
              </Switch>
            </div>
            <Show when={fast().note}>
              {(note) => (
                <p class="model-settings-consequence" data-model-fast-note>
                  {note()}
                </p>
              )}
            </Show>
          </section>
        )}
      </Show>
      <Show when={props.context && props.context.options.length > 1 ? props.context : undefined}>
        {(context) => (
          <section class="model-settings-option-section" aria-label="Context window">
            <div class="model-settings-heading">Context window</div>
            <ModelOptionList
              id="model-context-options"
              kind="context"
              title="Context window"
              current={context().current}
              options={context().options}
              compact
              onSelect={(id) => props.onContextSelect?.(id)}
            />
          </section>
        )}
      </Show>
      {/* The selected Wallet or provider rate follows Fast and context choices. */}
      <Show when={props.rates}>
        {(rates) => {
          const effective = () => (props.fast?.active && rates().fast ? rates().fast! : rates().standard)
          const maximum = () => (props.fast?.active && rates().fast ? rates().fastMaximum : rates().maximum)
          return (
            <section
              class="model-settings-option-section model-settings-rate-section"
              aria-label="Rate"
              data-maximum={maximum() ? "true" : undefined}
            >
              <div
                class="model-settings-rate"
                data-model-rate
                title={rateBasis(rates(), Boolean(props.fast?.active && rates().fast))}
              >
                <span class="model-settings-heading">Rate</span>
                <span class="model-settings-rate-value">
                  {rateLine(effective(), maximum())}
                  <span class="model-settings-unit"> /1M tokens</span>
                </span>
              </div>
              <Show when={step()}>
                {(tier) => (
                  <div class="model-settings-rate model-settings-rate--step" data-model-rate-step>
                    <span class="model-settings-heading">Past {modelContext(tier().threshold)}</span>
                    <span class="model-settings-rate-value">
                      {rateLine(props.fast?.active && tier().fast ? tier().fast! : tier().standard, maximum())}
                      <span class="model-settings-unit"> /1M tokens</span>
                    </span>
                  </div>
                )}
              </Show>
            </section>
          )
        }}
      </Show>
    </div>
  )
}

type ModelEffortPopoverProps = ModelEffortPanelProps & {
  value: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  modal?: boolean
}

export const ModelEffortPopover: Component<ModelEffortPopoverProps> = (props) => {
  const [internalOpen, setInternalOpen] = createSignal(false)
  let trigger: HTMLButtonElement | undefined
  let content: HTMLElement | undefined
  const open = () => props.open ?? internalOpen()
  const setOpen = (next: boolean) => {
    setInternalOpen(next)
    props.onOpenChange?.(next)
    if (!next)
      queueMicrotask(() => {
        const active = document.activeElement
        if (active !== document.body && active instanceof HTMLElement && !content?.contains(active)) return
        trigger?.focus({ preventScroll: true })
      })
  }

  const compact = () =>
    props.options.length > 0 && (props.current === "standard" || props.current === "default") && !props.unavailable

  return (
    <Kobalte open={open()} onOpenChange={setOpen} modal={props.modal} placement="top-end" gutter={12}>
      <Kobalte.Trigger
        ref={trigger}
        type="button"
        data-model-effort-chip
        data-compact={compact() || undefined}
        title={props.options.length ? `Model options · ${props.value}` : "Model options"}
        aria-label={
          props.options.length > 0
            ? `Reasoning effort: ${props.value}.${props.fast?.active ? " Fast mode on." : ""}${props.unavailable ? " Current rates unavailable." : ""} Reasoning options`
            : props.unavailable
              ? "Model options unavailable. Refresh model options"
              : props.fast
                ? `Fast mode: ${props.fast.active ? "on" : "off"}. Model options`
                : `Context window: ${props.context?.options.find((option) => option.id === props.context?.current)?.label ?? "Default"}. Model options`
        }
      >
        <strong>
          {props.options.length > 0 ? props.value : props.unavailable ? "Options" : props.fast ? "Fast" : "Context"}
        </strong>
        <Show when={props.fast?.active && props.options.length > 0}>
          <span data-model-fast-indicator aria-hidden="true">
            Fast
          </span>
        </Show>
        <Icon name={compact() ? "sliders" : "chevron-down"} size="small" aria-hidden="true" />
      </Kobalte.Trigger>
      <ModelPopoverSurface
        kind="effort"
        view="effort"
        title="Model options"
        close={() => setOpen(false)}
        initialFocus={
          props.options.length > 0
            ? '[data-model-option="effort"][aria-checked="true"]'
            : props.unavailable
              ? "[data-model-options-refresh]"
              : props.fast
                ? '[data-model-fast-toggle] [data-slot="switch-input"]'
                : '[data-model-option="context"][aria-checked="true"]'
        }
        contentRef={(element) => (content = element)}
      >
        <ModelEffortPanel
          current={props.current}
          options={props.options}
          fast={props.fast}
          context={props.context}
          rates={props.rates}
          onEffortSelect={props.onEffortSelect}
          onTierSelect={props.onTierSelect}
          onContextSelect={props.onContextSelect}
          unavailable={props.unavailable}
        />
      </ModelPopoverSurface>
    </Kobalte>
  )
}

type AccountProvider = ProviderProfilesData["path"]["providerID"]

function createAccountSelection(connection: () => { id: string; source?: string } | undefined, onSelected: () => void) {
  const sync = useSync()
  const global = useGlobalSync()
  const [profiles, setProfiles] = createSignal<ProviderProfile[]>([])
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const active = createMemo(() => profiles().find((item) => item.active))
  const busy = createMemo(
    () => profiles().length > 0 && Object.values(sync.data.session_status).some((status) => status.type !== "idle"),
  )
  const provider = createMemo<AccountProvider | undefined>(() => {
    const route = connection()
    if (route?.id === "openai-codex" && (route.source === "custom" || route.source === "config")) return route.id
    if (route?.id === "anthropic" && route.source === "api") return route.id
  })
  const client = createMemo(() => (provider() ? useSDK().client : undefined))
  const name = () => (provider() === "openai-codex" ? "ChatGPT account" : "Anthropic key")
  let revision = 0

  const load = async () => {
    const request = ++revision
    const providerID = provider()
    const api = client()?.provider
    if (!providerID || !api?.profiles) return
    const response = await api.profiles({ providerID }).catch(() => undefined)
    if (request !== revision) return
    const type = providerID === "anthropic" ? "api" : "oauth"
    const list = Array.isArray(response?.data)
      ? response.data.filter(
          (item) => item?.type === type && typeof item.id === "string" && typeof item.label === "string",
        )
      : []
    setProfiles(list)
    return list.find((item) => item.active)
  }

  createEffect(() => {
    setProfiles([])
    setError()
    if (!provider()) return
    void load()
    onCleanup(
      global.onProvidersRefreshed(() => {
        if (!saving()) void load()
      }),
    )
    onCleanup(() => revision++)
  })

  const select = async (profile: ProviderProfile) => {
    const providerID = provider()
    const sdk = client()
    if (!providerID || !sdk || saving() || busy() || !profiles().includes(profile)) return
    if (!sdk.provider.activateProfile || !sdk.session?.status)
      return setError("Switching is unavailable on this server.")
    if (profile.active) return onSelected()
    setSaving(true)
    setError()
    try {
      // The event stream can lag behind a request just submitted from another tab.
      const status = await sdk.session.status().catch(() => undefined)
      if (!profiles().includes(profile) || sdk !== client()) return
      if (!status?.data) return setError("Couldn’t check for active requests. Try again.")
      if (busy() || Object.values(status.data).some((item) => item.type !== "idle")) {
        return setError("Wait for active requests to finish before switching.")
      }
      const changed = await sdk.provider.activateProfile({ providerID, profileID: profile.id }).catch(() => undefined)
      const refreshed =
        changed?.data === true &&
        (await global.refreshProviders().then(
          () => true,
          () => false,
        ))
      if (provider() !== providerID || client() !== sdk) return
      const selected = await load()
      if (!selected || provider() !== providerID || client() !== sdk) return
      if (changed?.data !== true) return setError("Couldn’t switch. Check your connection in Models.")
      if (!refreshed) return setError("Switched. Reopen Models to refresh the list.")
      if (selected.id !== profile.id) return setError("The active account changed. Check your selection.")
      onSelected()
    } finally {
      setSaving(false)
    }
  }
  return { active, profiles, provider, name, busy, saving, error, select }
}

export const ModelSettingsPopover: Component<{
  trigger?: "label" | "icon"
  onReady?: (openCatalog: () => void) => void
}> = (props) => {
  const local = useLocal()
  const sync = useSync()
  const globalSync = useGlobalSync()
  const dialog = useDialog()
  const mobile = createMediaQuery("(max-width: 719px)")
  const [open, setOpen] = createSignal(false)
  const [effortOpen, setEffortOpen] = createSignal(false)
  const [view, setView] = createSignal<"root" | "models" | "profiles">("root")
  const [query, setQuery] = createSignal("")
  const [catalogQuery, setCatalogQuery] = createSignal("")
  const [catalogReady, setCatalogReady] = createSignal(false)
  const [catalogLimit, setCatalogLimit] = createSignal(CATALOG_FIRST_CHUNK)
  const [quickFocus, setQuickFocus] = createSignal("")
  const [catalogFocus, setCatalogFocus] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [options, setOptions] = createStore({ loading: false, error: false })
  const optionRequests = { revision: 0 }
  const refs = { content: undefined as HTMLElement | undefined }
  const current = createMemo(() => local.model.current())
  const exact = (model: NonNullable<ReturnType<typeof current>>) => `${model.provider.id}/${model.id}`
  const recent = createMemo(() =>
    local.model.recent().filter((model): model is NonNullable<typeof model> => Boolean(model)),
  )
  const available = createMemo(() =>
    local.model.list().filter((model) => local.model.visible({ providerID: model.provider.id, modelID: model.id })),
  )
  const allChoices = createMemo(() =>
    groupModelRoutes({
      models: local.model.list(),
      current: current() ? { providerID: current()!.provider.id, modelID: current()!.id } : undefined,
      recent: recent().map((model) => ({ providerID: model.provider.id, modelID: model.id })),
    }),
  )
  const billing = () => sync.data.config.billing?.llm
  const visibleChoices = createMemo(() => {
    const visible = new Set(available().map((model) => exact(model)))
    return allChoices().filter((choice) => choice.routes.some((model) => visible.has(exact(model))))
  })
  // The access filter (Subscription, Wallet, Your key, Local) is remembered across menus and restarts. A saved
  // filter whose access is no longer connected reads as All.
  const savedFilter = () => (local.model.routeFilter?.get() ?? "All") as RouteFilter
  const filters = createMemo(() => routeFilters(visibleChoices(), billing()))
  const routeFilter = createMemo<RouteFilter>(() =>
    savedFilter() !== "All" && filters().includes(savedFilter() as Exclude<RouteFilter, "All">) ? savedFilter() : "All",
  )
  const choices = createMemo(() => filterModelRoutes(visibleChoices(), routeFilter(), billing()))
  const chosenRoute = (choice: ReturnType<typeof choices>[number]) => {
    const selected = current()
    return chosenModelRoute({
      choice,
      current: selected ? { providerID: selected.provider.id, modelID: selected.id } : undefined,
      configured: parseModelRoute(sync.data.config.model),
      billing: sync.data.config.billing?.llm,
    })
  }
  const choiceFor = (model: NonNullable<ReturnType<typeof current>>) =>
    choices().find((choice) => choice.key === logicalModelKey(model.provider.id, model.id))
  const pinnedChoice = (choice: ReturnType<typeof choices>[number]) =>
    choice.routes.some((model) => local.model.pin.has({ providerID: model.provider.id, modelID: model.id }))
  const roster = createMemo(() => composerModelRoster(local.model.list(), sync.data.config.billing?.llm))
  const quick = createMemo(() => {
    const pinned = local.model
      .pinned()
      .filter((model): model is NonNullable<typeof model> => Boolean(model))
      .flatMap((model) => choiceFor(model)?.model ?? [])
    const selected = current() ? choiceFor(current()!)?.model : undefined
    // Under an access filter the short list is every model on that access: the roster only orders it.
    if (routeFilter() !== "All") return choices()
    const models = curateQuickModels({
      roster: roster(),
      pinned,
      current: selected,
      available: choices().map((choice) => choice.model),
    })
    return models.flatMap((model) => choiceFor(model) ?? [])
  })
  const hiddenChoiceKeys = createMemo(
    () =>
      new Set(
        allChoices()
          .filter((choice) =>
            choice.routes.every((model) => !local.model.visible({ providerID: model.provider.id, modelID: model.id })),
          )
          .map((choice) => choice.key),
      ),
  )
  const pinnedChoiceKeys = createMemo(() =>
    local.model
      .pinned()
      .filter((model): model is NonNullable<typeof model> => Boolean(model))
      .flatMap((model) => choiceFor(model)?.key ?? []),
  )
  const quickRows = createMemo(() =>
    curateQuickModelRows(quick(), {
      roster: roster(),
      pinned: pinnedChoiceKeys(),
      hidden: hiddenChoiceKeys(),
      placeholders: routeFilter() === "All",
    }),
  )
  const catalog = createMemo(() => {
    const value = catalogQuery().trim().toLowerCase()
    return choices()
      .filter((choice) => {
        if (!value) return true
        return choice.routes.some((model) => {
          const provider = displayProviderForModel(model.provider, model.id).name
          return `${model.name} ${model.id} ${provider}`.toLowerCase().includes(value)
        })
      })
      .sort((a, b) => a.model.name.localeCompare(b.model.name))
  })
  const groups = createMemo(() => {
    const map = new Map<string, ReturnType<typeof catalog>>()
    for (const choice of catalog()) {
      // The route a click selects decides the section, so ChatGPT subscription rows keep their own.
      const label = modelGroupLabel(catalogGroup(chosenRoute(choice), pinnedChoice(choice)))
      map.set(label, [...(map.get(label) ?? []), choice])
    }
    return [...map.entries()].sort(
      ([left], [right]) => modelGroupLabelRank(left) - modelGroupLabelRank(right) || left.localeCompare(right),
    )
  })
  const choiceName = (choice: ReturnType<typeof choices>[number]) =>
    modelDisplayName(choice.model.name, choice.model.provider.id, choice.model.id)
  const visibleGroups = createMemo(() => (catalogReady() ? takeCatalogGroups(groups(), catalogLimit()) : []))
  const currentChoiceKey = createMemo(() => {
    const model = current()
    return model ? logicalModelKey(model.provider.id, model.id) : undefined
  })
  const quickTab = createMemo(() =>
    modelRadioTabKey(
      quick().map((choice) => choice.key),
      roster().some((model) => model.key === currentChoiceKey()) ? currentChoiceKey() : undefined,
      quickFocus(),
    ),
  )
  const catalogTab = createMemo(() =>
    modelRadioTabKey(
      visibleGroups().flatMap((group) => group[1].map((choice) => choice.key)),
      currentChoiceKey(),
      catalogFocus(),
    ),
  )

  let prepareFrame = 0
  let searchTimer = 0

  const finishCatalog = () => {
    catalog()
    groups()
    setCatalogReady(true)
  }

  const prepareCatalog = () => {
    if (catalogReady() || prepareFrame) return
    // Warm the derived catalog immediately after the lightweight menu paints.
    // Opening More models then becomes an instant view change, not a second
    // loading interaction.
    prepareFrame = requestAnimationFrame(() => {
      prepareFrame = 0
      finishCatalog()
    })
  }

  createEffect(() => {
    if (open()) {
      prepareCatalog()
      return
    }
    window.clearTimeout(searchTimer)
    if (prepareFrame) cancelAnimationFrame(prepareFrame)
    prepareFrame = 0
  })

  createEffect(() => {
    if (view() !== "models" || !catalogReady()) return
    catalogQuery()
    const total = catalog().length
    setCatalogLimit(Math.min(CATALOG_FIRST_CHUNK, total))
  })

  const searchCatalog = (value: string) => {
    setQuery(value)
    window.clearTimeout(searchTimer)
    // Keep keystrokes immediate, then do the catalog-wide filter once the
    // short burst settles. This is state deferral, not visible animation.
    searchTimer = window.setTimeout(() => setCatalogQuery(value), 70)
  }

  onCleanup(() => {
    if (prepareFrame) cancelAnimationFrame(prepareFrame)
    window.clearTimeout(searchTimer)
  })

  const resetMenu = () => {
    window.clearTimeout(searchTimer)
    if (prepareFrame) cancelAnimationFrame(prepareFrame)
    prepareFrame = 0
    setView("root")
    setQuery("")
    setCatalogQuery("")
    setQuickFocus("")
    setCatalogFocus("")
  }

  const close = () => {
    setOpen(false)
    resetMenu()
    composerOverlays.close("model")
  }

  // The composer footer holds four menus; the group is what makes opening one
  // close the rest, whichever of them the person reaches for next.
  registerOverlay(composerOverlays, "model", close)
  registerOverlay(composerOverlays, "effort", () => setEffortOpen(false))

  const control = createMemo(() =>
    modelControl({
      name: current() ? modelDisplayName(current()!.name, current()!.provider.id, current()!.id) : "Select model",
      variants: local.model.variant.list(),
      modes: local.model.tier.list(),
      currentEffort: local.model.variant.current(),
      currentSpeed: local.model.tier.current(),
      advanced: [],
    }),
  )
  const fast = createMemo(() => {
    return exactRouteFastMode(current(), local.model.tier.current(), local.model.list())
  })
  // The rate table is the route's own price list; a subscription has none.
  const rates = createMemo(() => {
    const model = current()
    if (!model) return
    const access =
      inferenceSource({
        providerID: model.provider.id,
        credential: model.provider.source,
        billing: sync.data.config.billing?.llm,
      }) ?? (model.provider.id.startsWith("synsci") ? "managed" : "byok")
    return routeRates({
      access,
      pricing: model.pricing,
      cost: model.cost,
      fast: model.modes?.fast?.cost,
      fastPricing: model.modes?.fast?.pricing,
    })
  })
  const unavailable = createMemo(() => current()?.provider.source === "managed" && !current()?.pricing)
  const optionsKey = createMemo(() => `${sync.data.project ?? ""}/${current()?.provider.id}/${current()?.id}`)
  createEffect(() => {
    optionsKey()
    optionRequests.revision++
    setOptions({ loading: false, error: false })
  })
  const refreshOptions = async () => {
    if (options.loading) return
    const key = optionsKey()
    const revision = ++optionRequests.revision
    setOptions({ loading: true, error: false })
    // The user asked: skip the server's pricing cache and failure cooldown.
    const failed = await globalSync.refreshProviders({ force: true }).then(
      () => false,
      () => true,
    )
    if (key !== optionsKey() || revision !== optionRequests.revision) return
    setOptions({ loading: false, error: failed })
  }

  createEffect(() => {
    const value = control()
    const updates = [
      value.reset.effort ? `Effort reset to ${value.effort?.value ?? "Standard"}.` : undefined,
      value.reset.speed ? `Speed reset to ${value.speed?.value ?? "Standard"}.` : undefined,
    ].filter((message): message is string => Boolean(message))
    if (updates.length > 0) setNotice(updates.join(" "))
    if (value.reset.effort) local.model.variant.set(value.reset.effort)
    if (value.reset.speed) local.model.tier.set(value.reset.speed)
  })

  const focus = (selector: string, reset = false) =>
    queueMicrotask(() => {
      if (reset && refs.content) refs.content.scrollTop = 0
      refs.content?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
    })

  const backFromAccounts = () => {
    if (view() !== "profiles") return
    setView("root")
    focus(".model-settings-account")
  }
  const accounts = createAccountSelection(() => (open() ? current()?.provider : undefined), backFromAccounts)
  const showAccounts = () => {
    setView("profiles")
    focus('[role="menuitemradio"][aria-checked="true"]')
  }
  createEffect(() => {
    if (view() === "profiles" && !accounts.active()) setView("root")
  })

  // A logical model can be served by a key and by the Wallet at once; the row names the one a click selects.
  const funding = (choice: ReturnType<typeof choices>[number]) => {
    const route = chosenRoute(choice)
    return modelFunding({
      providerID: route.provider.id,
      credential: route.provider.source,
      billing: sync.data.config.billing?.llm,
    })
  }
  const byline = (choice: ReturnType<typeof choices>[number], facts: string) =>
    [funding(choice), facts].filter(Boolean).join(" · ")

  const selectChoice = (choice: ReturnType<typeof choices>[number]) => {
    const model = chosenRoute(choice)
    local.model.set({ providerID: model.provider.id, modelID: model.id }, { recent: true })
    close()
  }

  const choose = () => {
    window.clearTimeout(searchTimer)
    setQuery("")
    setCatalogQuery("")
    setCatalogLimit(CATALOG_FIRST_CHUNK)
    if (!catalogReady()) {
      if (prepareFrame) cancelAnimationFrame(prepareFrame)
      prepareFrame = 0
      finishCatalog()
    }
    setView("models")
    focus("[data-model-catalog-search]", true)
  }

  props.onReady?.(() => {
    setOpen(true)
    composerOverlays.open("model")
    choose()
  })

  const manage = () => {
    close()
    queueMicrotask(() => dialog.show(() => <DialogSettings initial="models" />))
  }

  const onMenuKeyDown = (event: KeyboardEvent) => {
    if (view() === "profiles" && event.key === "ArrowLeft") {
      event.preventDefault()
      backFromAccounts()
      return
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (target instanceof HTMLInputElement) return
    if (target.matches("[data-model-menu-back]") || target.closest('[role="radiogroup"]')) return
    const scope = target.closest<HTMLElement>("[data-model-menu-scope]") ?? refs.content
    if (!scope) return
    const items = Array.from(scope.querySelectorAll<HTMLElement>("[data-model-menu-item]:not([disabled])"))
    if (items.length === 0) return
    const index = items.indexOf(target)
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (Math.max(index, -1) + 1) % items.length
            : (index <= 0 ? items.length : index) - 1
    event.preventDefault()
    items[next]?.focus()
  }

  return (
    <div data-model-control-group={props.trigger ?? "label"}>
      <Kobalte
        open={open()}
        onOpenChange={(next) => {
          if (!next) return close()
          setOpen(true)
          composerOverlays.open("model")
        }}
        modal={mobile()}
        placement="top-end"
        gutter={12}
      >
        <Kobalte.Trigger
          as={Button}
          type="button"
          data-model-settings-trigger
          data-model-settings-trigger-style={props.trigger ?? "label"}
          variant="ghost"
          class={
            props.trigger === "icon"
              ? "model-settings-trigger--icon size-9 shrink-0"
              : "model-settings-trigger--label min-w-0"
          }
          aria-label={`Model: ${control().trigger}`}
        >
          <Show
            when={props.trigger === "icon"}
            fallback={
              <>
                <Show when={current()}>
                  {(model) => {
                    const provider = () => displayProviderForModel(model().provider, model().id)
                    return <ModelMark id={provider().id} name={provider().name} />
                  }}
                </Show>
                <span class="truncate">{control().trigger}</span>
                <Icon name="chevron-down" size="small" class="shrink-0 text-text-weak" />
              </>
            }
          >
            <Icon name="sliders" />
          </Show>
        </Kobalte.Trigger>
        <ModelPopoverSurface
          kind="model"
          view={view()}
          title={view() === "profiles" ? accounts.name() : view() === "models" ? "All models" : "Models"}
          accessory={
            <Show when={view() === "root" && accounts.active()}>
              {(profile) => {
                const label = () => (
                  <>
                    <ModelMark id={accounts.provider()!} name={accounts.name()} />
                    <span class="truncate">{profile().label}</span>
                    <ProfileLimits mode="current" usage={profile().usage} />
                  </>
                )
                const title = () => `${accounts.name()} · ${profile().label}`
                return (
                  <Show
                    when={accounts.profiles().length > 1}
                    fallback={
                      <span class="model-settings-account" title={title()}>
                        {label()}
                      </span>
                    }
                  >
                    <button
                      type="button"
                      class="model-settings-account"
                      aria-haspopup="menu"
                      aria-label={`Switch ${accounts.name()}, current: ${profile().label}`}
                      title={title()}
                      onClick={showAccounts}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowDown" && event.key !== "ArrowRight") return
                        event.preventDefault()
                        event.stopPropagation()
                        showAccounts()
                      }}
                    >
                      {label()}
                      <Icon name="chevron-down" size="small" aria-hidden="true" />
                    </button>
                  </Show>
                )
              }}
            </Show>
          }
          close={close}
          onBack={
            view() === "profiles"
              ? backFromAccounts
              : view() === "models"
                ? () => {
                    setView("root")
                    focus('[data-model-quick][role="radio"][aria-checked="true"], [data-model-menu-row="model"]', true)
                  }
                : undefined
          }
          backLabel="Back to model shortcuts"
          initialFocus='[data-model-quick][role="radio"][aria-checked="true"], [data-model-menu-row="model"]'
          contentRef={(element) => (refs.content = element)}
          onKeyDown={onMenuKeyDown}
          notice={notice()}
        >
          <Show when={view() === "profiles"}>
            <div class="model-settings-accounts">
              <div role="menu" aria-label={accounts.name()} aria-busy={accounts.saving()} data-model-menu-scope>
                <For each={accounts.profiles()}>
                  {(profile) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      class={row}
                      data-model-menu-item
                      aria-checked={profile.active}
                      aria-disabled={accounts.saving() || accounts.busy()}
                      tabindex={profile.active ? 0 : -1}
                      onClick={() => void accounts.select(profile)}
                    >
                      <span class="truncate">{profile.label}</span>
                      <ProfileLimits mode="menu" usage={profile.usage} />
                      <Show when={profile.active}>
                        <Icon name="check" size="small" class="model-settings-check" aria-hidden="true" />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
              <p role="status">
                {accounts.saving()
                  ? "Switching…"
                  : accounts.busy()
                    ? "Wait for active requests to finish before switching."
                    : `Applies to future ${accounts.provider() === "anthropic" ? "Anthropic API" : "ChatGPT"} requests on this server.`}
              </p>
              <Show when={accounts.error()}>
                <p role="alert">{accounts.error()}</p>
              </Show>
            </div>
          </Show>
          <Show when={view() === "root"}>
            <div class="model-settings-primary">
              <div data-model-menu-scope class="flex flex-col">
                <RouteFilterChips
                  filters={filters()}
                  value={routeFilter()}
                  onChange={(filter) => local.model.routeFilter?.set(filter)}
                />
                <div
                  class="model-settings-models"
                  role="radiogroup"
                  aria-label="Model"
                  aria-orientation="vertical"
                  onKeyDown={focusModelRadio}
                >
                  <For each={quickRows()}>
                    {(entry) => {
                      if (entry.kind === "unavailable") {
                        const model = entry.model
                        const provider = () => ({
                          id: model.provider,
                          name: providerLabels[model.provider] ?? model.provider,
                        })
                        // No connected provider serves this model yet. The row
                        // leads to the connection settings instead of dead-ending.
                        return (
                          <button
                            type="button"
                            data-model-menu-item
                            data-model-quick
                            data-model-unavailable
                            class={`${row} model-settings-unavailable`}
                            aria-label={`${model.label}, ${provider().name} not connected. Connect a provider`}
                            onClick={manage}
                          >
                            <ModelMark id={provider().id} name={provider().name} />
                            <span class="model-settings-model">
                              <strong>{model.label}</strong>
                              <small>{`${provider().name} · Connect to use`}</small>
                            </span>
                            <span aria-hidden="true" data-model-menu-value>
                              ›
                            </span>
                          </button>
                        )
                      }

                      const choice = entry.choice
                      const model = choice.model
                      const provider = () => displayProviderForModel(model.provider, model.id)
                      const selected = () =>
                        choice.routes.some((route) => current() && exact(route) === exact(current()!))
                      return (
                        <button
                          type="button"
                          role="radio"
                          data-model-menu-item
                          data-model-quick
                          data-model-choice={choice.key}
                          data-model-routes={choice.routes.length}
                          aria-checked={selected()}
                          tabindex={quickTab() === choice.key ? 0 : -1}
                          data-model-funding={funding(choice)}
                          aria-label={[choiceName(choice), provider().name, funding(choice)].filter(Boolean).join(", ")}
                          class={row}
                          onFocus={() => setQuickFocus(choice.key)}
                          onClick={() => selectChoice(choice)}
                        >
                          <ModelMark id={provider().id} name={provider().name} />
                          <span class="model-settings-model">
                            <strong>{choiceName(choice)}</strong>
                            <small>
                              {byline(choice, `${provider().name} · ${modelContext(model.limit.context)} context`)}
                            </small>
                          </span>
                          <Show when={selected()}>
                            <Icon name="check" size="small" class="model-settings-check" aria-hidden="true" />
                          </Show>
                        </button>
                      )
                    }}
                  </For>
                </div>
                <div class="model-settings-divider" />
                <button
                  type="button"
                  data-model-menu-item
                  data-model-menu-row="model"
                  class={`${row} model-settings-more`}
                  onClick={choose}
                >
                  <span class="model-settings-setting">
                    <span data-model-menu-label>More models</span>
                    <small>Browse models from your connected providers.</small>
                  </span>
                  <span aria-hidden="true" data-model-menu-value>
                    ›
                  </span>
                </button>
                <button type="button" data-model-menu-item class={`${row} model-settings-manage`} onClick={manage}>
                  <span class="model-settings-setting">
                    <span data-model-menu-label>Manage models</span>
                    <small>Choose which models appear here.</small>
                  </span>
                  <span aria-hidden="true" data-model-menu-value>
                    ›
                  </span>
                </button>
              </div>
            </div>
          </Show>

          <Show when={view() === "models"}>
            <div class="model-settings-secondary">
              <div data-model-menu-scope class="model-settings-browser">
                <RouteFilterChips
                  filters={filters()}
                  value={routeFilter()}
                  onChange={(filter) => local.model.routeFilter?.set(filter)}
                />
                <label class="model-settings-search">
                  <Icon name="magnifying-glass" size="small" aria-hidden="true" />
                  <input
                    data-model-catalog-search
                    type="search"
                    value={query()}
                    onInput={(event) => searchCatalog(event.currentTarget.value)}
                    placeholder="Find a model or provider"
                    aria-label="Find a model or provider"
                  />
                </label>
                <div
                  class="model-settings-catalog"
                  role="radiogroup"
                  aria-label="Available models"
                  aria-orientation="vertical"
                  onKeyDown={focusModelRadio}
                >
                  <Show when={catalogReady()} fallback={<p class="model-settings-empty">Loading models…</p>}>
                    <For each={visibleGroups()}>
                      {(group) => (
                        <section class="model-settings-group" aria-label={group[0]}>
                          <p class="model-settings-heading">{group[0]}</p>
                          <For each={group[1]}>
                            {(choice) => {
                              const model = choice.model
                              const provider = () => displayProviderForModel(model.provider, model.id)
                              const selected = () =>
                                choice.routes.some((route) => current() && exact(route) === exact(current()!))
                              return (
                                <button
                                  type="button"
                                  role="radio"
                                  data-model-menu-item
                                  data-model-catalog-item
                                  data-model-choice={choice.key}
                                  data-model-routes={choice.routes.length}
                                  aria-checked={selected()}
                                  tabindex={catalogTab() === choice.key ? 0 : -1}
                                  data-model-funding={funding(choice)}
                                  aria-label={[
                                    choiceName(choice),
                                    provider().name,
                                    `${modelContext(model.limit.context)} context`,
                                    funding(choice),
                                  ]
                                    .filter(Boolean)
                                    .join(", ")}
                                  class={row}
                                  onFocus={() => setCatalogFocus(choice.key)}
                                  onClick={() => selectChoice(choice)}
                                >
                                  <ModelMark id={provider().id} name={provider().name} />
                                  <span class="model-settings-model">
                                    <strong>{choiceName(choice)}</strong>
                                    <small>
                                      {byline(
                                        choice,
                                        modelSummary({
                                          reasoning: model.capabilities.reasoning,
                                          context: model.limit.context,
                                          provider: provider().name,
                                        }),
                                      )}
                                    </small>
                                  </span>
                                  <Show when={selected()}>
                                    <Icon name="check" size="small" class="model-settings-check" aria-hidden="true" />
                                  </Show>
                                </button>
                              )
                            }}
                          </For>
                        </section>
                      )}
                    </For>
                    <Show when={catalog().length === 0}>
                      <p class="model-settings-empty">
                        {query().trim()
                          ? `No models match “${query()}”.`
                          : "No models are connected yet. Add a provider key, sign in, or connect a local model under Manage models."}
                      </p>
                    </Show>
                    <Show when={catalogLimit() < catalog().length}>
                      <div class="model-settings-catalog-progress">
                        <span>
                          Showing {catalogLimit()} of {catalog().length}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setCatalogLimit((current) => Math.min(catalog().length, current + CATALOG_CHUNK))
                          }
                        >
                          Show more
                        </button>
                      </div>
                    </Show>
                  </Show>
                </div>
                <div class="model-settings-divider" />
                <button type="button" data-model-menu-item class={`${row} model-settings-manage`} onClick={manage}>
                  <span class="model-settings-setting">
                    <span data-model-menu-label>Manage models</span>
                    <small>Choose which connected models appear here.</small>
                  </span>
                  <span aria-hidden="true" data-model-menu-value>
                    ›
                  </span>
                </button>
              </div>
            </div>
          </Show>
        </ModelPopoverSurface>
      </Kobalte>
      <Show
        when={
          props.trigger !== "icon" &&
          (control().effort || fast() || local.model.context.list().length > 1 || unavailable())
        }
      >
        <ModelEffortPopover
          value={control().effort?.value ?? "Fast"}
          current={control().effort?.current.id ?? "standard"}
          options={control().effort?.options ?? []}
          fast={fast()}
          rates={rates()}
          unavailable={
            unavailable()
              ? { loading: options.loading, error: options.error, refresh: () => void refreshOptions() }
              : undefined
          }
          context={{
            current: String(local.model.context.current()),
            // The options are sizes; the segmented control already says
            // "choose one", so "cap" and "Full" only added words.
            options: local.model.context.list().map((value) => ({
              id: String(value),
              label: modelContext(value),
            })),
          }}
          open={effortOpen()}
          onOpenChange={(next) => {
            setEffortOpen(next)
            if (next) composerOverlays.open("effort")
            else composerOverlays.close("effort")
          }}
          modal={mobile()}
          onEffortSelect={(id) => local.model.variant.set(id)}
          onTierSelect={(id) => local.model.tier.set(id)}
          onContextSelect={(id) => local.model.context.set(Number(id))}
        />
      </Show>
    </div>
  )
}
