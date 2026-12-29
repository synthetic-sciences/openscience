import type { Config } from "@synsci/sdk/v2/client"
import { Switch } from "@synsci/ui/switch"
import { SubagentDefaults } from "@synsci/util/subagents"
import { For, Show, createUniqueId, onCleanup, onMount, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { displayProviderForModel, modelContext } from "@/context/model-catalog"
import { Card, Row, RowCopy, Section } from "./_shared"
import { SettingsDraftsContext } from "./panel-stack"
import {
  WorkerLists,
  workerEntryKey,
  workerUsageLine,
  type RouteOption,
  type WorkerEntry,
  type WorkerRoute,
} from "./worker-lists"

const DEFAULT_WALLET_CAP = 5
const NEWER_MESSAGE = "Saved by a newer OpenScience; update to change these settings"

/** The server refuses to write over a worker.json saved by a newer version; the thrown body names it. */
const isNewerError = (error: unknown) => {
  try {
    return JSON.stringify(error)?.includes("saved by a newer version") ?? false
  } catch {
    return false
  }
}

type Settings = {
  enabled?: boolean
  usd?: number
  tokens?: number
  deadlineMs?: number
  usdIncrease?: number
  tokenIncrease?: number
  deep?: WorkerEntry[]
  fast?: WorkerEntry[]
  walletCap?: number
}

type Fields = {
  usd: string
  tokens: string
  minutes: string
  usdIncrease: string
  tokenIncrease: string
  walletCap: string
}

type Services = Pick<ReturnType<typeof useGlobalSDK>, "client"> & {
  sync?: Pick<ReturnType<typeof useGlobalSync>, "onProvidersRefreshed">
}

type CatalogProvider = {
  id: string
  name: string
  source: "env" | "config" | "custom" | "api" | "workspace" | "managed"
  models: Record<string, { id: string; name: string; status?: string; limit?: { context?: number } }>
}

/** The route the server resolved for one connected model, as worker selection checks it. */
export type ServerRoute = { providerID: string; modelID: string; route: WorkerRoute }

const FUNDING: Record<WorkerRoute, string> = {
  managed: "Wallet",
  byok: "Your key",
  chatgpt: "Subscription",
  subscription: "Subscription",
  local: "Local",
  custom: "Custom",
}

/** Pickable options: each connected model on the route the server reports for it. The browser never
 * infers a route; a model the server gave no route for is not offered. */
export function routeOptions(providers: CatalogProvider[], connected: string[], routes: ServerRoute[]): RouteOption[] {
  const resolved = new Map(routes.map((item) => [`${item.providerID}\0${item.modelID}`, item.route]))
  return providers
    .filter((provider) => connected.includes(provider.id))
    .flatMap((provider) =>
      Object.values(provider.models)
        .filter((model) => model.status !== "deprecated")
        .flatMap((model) => {
          const route = resolved.get(`${provider.id}\0${model.id}`)
          if (!route) return []
          const via = displayProviderForModel({ id: provider.id, name: provider.name }, model.id)
          const context = model.limit?.context
          return [
            {
              providerID: provider.id,
              modelID: model.id,
              route,
              label: model.name,
              byline: [FUNDING[route], via.name, context ? `${modelContext(context)} context` : undefined]
                .filter(Boolean)
                .join(" · "),
            },
          ]
        }),
    )
    .toSorted((a, b) => a.label.localeCompare(b.label) || a.byline.localeCompare(b.byline))
}

function createDraft() {
  const [state, setState] = createStore<{
    fields: Fields
    enabled: boolean
    messages: Messages
    deep: WorkerEntry[]
    fast: WorkerEntry[]
    /** Lists as last stored; the status route reports these, not unsaved edits. */
    stored: { deep: WorkerEntry[]; fast: WorkerEntry[]; messages: Messages }
    newer: boolean
    loaded: boolean
    loading: boolean
    saving: boolean
    saved: boolean
    /** An edit has not been saved yet: Save stands out until it is. */
    dirty: boolean
    error?: string
  }>({
    fields: {
      usd: SubagentDefaults.usd.toString(),
      tokens: SubagentDefaults.tokens.toString(),
      minutes: (SubagentDefaults.deadlineMs / 60000).toString(),
      usdIncrease: SubagentDefaults.usdIncrease.toString(),
      tokenIncrease: SubagentDefaults.tokenIncrease.toString(),
      walletCap: DEFAULT_WALLET_CAP.toString(),
    },
    enabled: SubagentDefaults.enabled,
    messages: { ...NO_MESSAGES },
    deep: [],
    fast: [],
    stored: { deep: [], fast: [], messages: { ...NO_MESSAGES } },
    newer: false,
    loaded: false,
    loading: false,
    saving: false,
    saved: false,
    dirty: false,
  })
  return { state, setState }
}

export type SubagentDraft = ReturnType<typeof createDraft>

const NO_MESSAGES = { to_subagent: false, to_parent: false, between_subagents: false }
type Messages = typeof NO_MESSAGES

const DIRECTIONS: { id: keyof Messages; title: string; description: string }[] = [
  {
    id: "to_subagent",
    title: "Main agent to subagents",
    description: "The main agent can correct a running subagent, or tell it what you changed.",
  },
  {
    id: "to_parent",
    title: "Subagents to main agent",
    description:
      "A subagent can ask a question or report a problem during its work. To get an answer before it ends, also switch on the first direction.",
  },
  {
    id: "between_subagents",
    title: "Between subagents",
    description: "Subagents of the same agent can share facts with each other.",
  },
]

export function Subagents(props: { services?: Services } = {}) {
  const sdk = props.services ?? useGlobalSDK()
  const sync = props.services ? props.services.sync : useGlobalSync()
  const drafts = useContext(SettingsDraftsContext)
  const previous = drafts?.subagents
  // A save can finish while General is unmounted. Reuse its live store only
  // while a change is pending, otherwise fetch fresh defaults from the server.
  const draft = previous?.state.dirty || previous?.state.saving ? previous : createDraft()
  const { state, setState } = draft
  const [models, setModels] = createStore<{
    catalog?: { all: CatalogProvider[]; connected: string[] }
    routes?: ServerRoute[]
    usage: Record<string, string>
    error?: string
  }>({ usage: {} })

  const apply = (config: Config & { subagents?: Settings }) => {
    const value = config.subagents
    setState("enabled", value?.enabled ?? SubagentDefaults.enabled)
    const messages: Messages = { ...NO_MESSAGES, ...config.experimental?.agent_messages }
    setState({
      messages: { ...messages },
      deep: value?.deep ?? [],
      fast: value?.fast ?? [],
      stored: { deep: value?.deep ?? [], fast: value?.fast ?? [], messages },
    })
    setState("fields", {
      usd: (value?.usd ?? SubagentDefaults.usd).toString(),
      tokens: (value?.tokens ?? SubagentDefaults.tokens).toString(),
      minutes: ((value?.deadlineMs ?? SubagentDefaults.deadlineMs) / 60000).toString(),
      usdIncrease: (value?.usdIncrease ?? SubagentDefaults.usdIncrease).toString(),
      tokenIncrease: (value?.tokenIncrease ?? SubagentDefaults.tokenIncrease).toString(),
      walletCap: (value?.walletCap ?? DEFAULT_WALLET_CAP).toString(),
    })
    setState("dirty", false)
  }

  const load = () => {
    if (state.loading) return
    setState({ loading: true, error: undefined })
    void sdk.client.global.config
      .get()
      .then((response) => {
        if (!response.data) throw new Error("Missing configuration")
        apply(response.data)
        setState("loaded", true)
        void loadUsage()
      })
      .catch(() => setState("error", "Subagent defaults could not be loaded. Please retry."))
      .finally(() => setState("loading", false))
  }

  /** A refresh can overtake an earlier request; only the latest reply of each kind is applied. */
  const latest = { options: 0, usage: 0 }

  const loadOptions = () => {
    const request = ++latest.options
    return sdk.client.provider
      .list()
      .then((response) => {
        if (request !== latest.options) return
        if (!response.data) throw new Error("Missing models")
        setModels({
          catalog: { all: response.data.all as unknown as CatalogProvider[], connected: response.data.connected },
          error: undefined,
        })
      })
      .catch(() => {
        if (request === latest.options)
          setModels("error", "Available models could not be loaded. Your saved lists are retained.")
      })
  }

  /** Subscription usage is a nicety: the lists work without it. */
  const loadUsage = () => {
    const request = ++latest.usage
    return sdk.client.worker
      .status()
      .then((response) => {
        if (request !== latest.usage) return
        setState("newer", response.data?.newer ?? false)
        if (response.data?.routes) setModels("routes", response.data.routes)
        const usage: Record<string, string> = {}
        for (const { role, entries } of response.data?.roles ?? []) {
          const saved = state.stored[role]
          if (saved.length !== entries.length) continue
          entries.forEach((status, index) => {
            const entry = saved[index]!
            if (entry.route !== null && entry.route !== status.route) return
            const line = workerUsageLine(status)
            if (line) usage[workerEntryKey({ ...entry, route: entry.route })] = line
          })
        }
        setModels("usage", usage)
      })
      .catch(() => {
        if (request === latest.usage) setModels("usage", {})
      })
  }

  onMount(() => {
    if (state.loaded) void loadUsage()
    else load()
    void loadOptions()
    const unsubscribe = sync?.onProvidersRefreshed(() => {
      void loadOptions()
      if (state.loaded) void loadUsage()
    })
    onCleanup(() => {
      unsubscribe?.()
      latest.usage++
      latest.options++
      if (drafts) drafts.subagents = state.dirty || state.saving ? draft : undefined
    })
  })

  /** Both halves are needed: the catalog names the models, the server says each one's route. */
  const options = (): RouteOption[] =>
    models.catalog && models.routes ? routeOptions(models.catalog.all, models.catalog.connected, models.routes) : []
  const optionsReady = () => models.catalog !== undefined && models.routes !== undefined

  const hasWallet = () => [...state.deep, ...state.fast].some((entry) => entry.route === "managed")

  const setList = (role: "deep" | "fast", entries: WorkerEntry[]) =>
    setState({ [role]: entries, saved: false, dirty: true, error: undefined })

  const edit = (key: keyof Fields, value: string) => {
    setState("fields", key, value)
    setState({ saved: false, dirty: true, error: undefined })
  }

  const save = () => {
    if (!state.loaded || state.saving || state.newer) return
    const fields = state.fields
    const entries = [
      { value: fields.usd, label: "Paid allowance", integer: false },
      { value: fields.tokens, label: "Subscription allowance", integer: true },
      { value: fields.usdIncrease, label: "USD increase amount", integer: false },
      { value: fields.tokenIncrease, label: "Token increase amount", integer: true },
      ...(hasWallet() ? [{ value: fields.walletCap, label: "Wallet spend cap", integer: false }] : []),
    ]
    const invalid = entries.find(
      (entry) =>
        entry.value.trim() !== "" &&
        (!Number.isFinite(Number(entry.value)) ||
          Number(entry.value) <= 0 ||
          (entry.integer && !Number.isSafeInteger(Number(entry.value)))),
    )
    if (invalid) {
      setState({
        saved: false,
        error: `${invalid.label} must be a positive ${invalid.integer ? "whole number within the supported range" : "number"}, or left blank to use the recommended default.`,
      })
      return
    }
    const deadlineMs = fields.minutes.trim() ? Number(fields.minutes) * 60000 : SubagentDefaults.deadlineMs
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
      setState({ saved: false, error: "Assignment deadline must be a positive number of minutes." })
      return
    }
    const settings: Settings = {
      enabled: state.enabled,
      usd: fields.usd.trim() ? Number(fields.usd) : SubagentDefaults.usd,
      tokens: fields.tokens.trim() ? Number(fields.tokens) : SubagentDefaults.tokens,
      deadlineMs,
      usdIncrease: fields.usdIncrease.trim() ? Number(fields.usdIncrease) : SubagentDefaults.usdIncrease,
      tokenIncrease: fields.tokenIncrease.trim() ? Number(fields.tokenIncrease) : SubagentDefaults.tokenIncrease,
      deep: state.deep,
      fast: state.fast,
      walletCap: fields.walletCap.trim() ? Number(fields.walletCap) : DEFAULT_WALLET_CAP,
    }
    const config: Config & { subagents: Settings } = {
      subagents: settings,
      ...(DIRECTIONS.some(({ id }) => state.messages[id] !== state.stored.messages[id])
        ? { experimental: { agent_messages: { ...state.messages } } }
        : {}),
    }
    setState({ saving: true, saved: false, error: undefined })
    void sdk.client.global.config
      .update({ config })
      .then((response) => {
        if (!response.data) throw new Error("Missing saved configuration")
        apply(response.data)
        setState("saved", true)
      })
      .catch((error) => {
        if (isNewerError(error)) return setState({ newer: true, error: undefined })
        setState("error", "Subagent defaults could not be saved. Your edits are kept; please retry.")
      })
      .finally(() => setState("saving", false))
  }

  const field = (key: Exclude<keyof Fields, "walletCap">, label: string, description: string, integer = false) => {
    const id = createUniqueId()
    const recommended = key === "minutes" ? SubagentDefaults.deadlineMs / 60000 : SubagentDefaults[key]
    return (
      <Row>
        <RowCopy
          title={label}
          description={
            <span id={id}>
              {description}
              <Show when={state.fields[key].trim() && Number(state.fields[key]) !== recommended}>
                {" "}
                Defaults to {recommended.toLocaleString("en-US")}.
              </Show>
            </span>
          }
        />
        <input
          aria-label={label}
          aria-describedby={id}
          class="settings-field w-32 max-w-full"
          type="text"
          inputmode={integer ? "numeric" : "decimal"}
          value={state.fields[key]}
          disabled={!state.loaded || state.saving || !state.enabled}
          placeholder={String(recommended)}
          onInput={(event) => edit(key, event.currentTarget.value)}
        />
      </Row>
    )
  }

  return (
    <>
      <Section
        id="subagent-defaults"
        title="Models"
        description="Workers try connected models in order, skipping those on cooldown or out of allowance. Active assignments keep their model and access route."
      >
        <div class="flex flex-col gap-4">
          <WorkerLists
            role="deep"
            entries={state.deep}
            options={options()}
            optionsReady={optionsReady()}
            borrows={state.fast.length > 0}
            usage={models.usage}
            disabled={!state.loaded || state.saving}
            onChange={(entries) => setList("deep", entries)}
          />
          <WorkerLists
            role="fast"
            entries={state.fast}
            options={options()}
            optionsReady={optionsReady()}
            borrows={state.deep.length > 0}
            usage={models.usage}
            disabled={!state.loaded || state.saving}
            onChange={(entries) => setList("fast", entries)}
          />
          <Show when={hasWallet()}>
            <div class="flex flex-wrap items-center gap-2 px-1 text-13-regular text-text-strong">
              <span>Wallet spend by workers: up to $</span>
              <input
                aria-label="Wallet spend cap (USD)"
                class="settings-field w-20 max-w-full"
                type="text"
                inputmode="decimal"
                value={state.fields.walletCap}
                disabled={!state.loaded || state.saving}
                placeholder={DEFAULT_WALLET_CAP.toString()}
                onInput={(event) => edit("walletCap", event.currentTarget.value)}
              />
              <span>per conversation</span>
            </div>
          </Show>
        </div>
      </Section>
      <Section
        id="subagent-limits"
        title="Limits"
        description="These limits apply across projects. They do not limit the main agent’s spending."
      >
        <Card>
          <Row>
            <RowCopy
              title="Enable bounded runs"
              description="When off, subagent allowances and deadlines are not enforced."
            />
            <Switch
              hideLabel
              checked={state.enabled}
              disabled={!state.loaded || state.saving}
              onChange={(enabled) => setState({ enabled, saved: false, dirty: true, error: undefined })}
            >
              Enable bounded runs
            </Switch>
          </Row>
          {field("usd", "Paid allowance (USD)", "Shared per conversation across paid API key and Ace calls.")}
          {field(
            "tokens",
            "Subscription allowance (tokens)",
            "Shared per conversation. This does not change your account quota or incur a dollar charge.",
            true,
          )}
          {field("minutes", "Assignment deadline (minutes)", "Includes time in the queue and waiting for approval.")}
          {field("usdIncrease", "USD increase amount", "Added to the paid allowance only with your approval.")}
          {field(
            "tokenIncrease",
            "Token increase amount",
            "Added to the subscription allowance only with your approval.",
            true,
          )}
        </Card>
        <p class="text-12-regular text-text-weak mt-3">
          Allowances cover model inference only. Search, compute and other paid tools have separate controls. On save,
          blank fields reset to recommended defaults and existing conversations keep their saved mode and limits.
        </p>
      </Section>
      <Section
        id="agent-messages"
        title="Messages between agents"
        description="Experimental. Let agents work together during a task. Each message can start model calls that you pay for."
      >
        <Card>
          <For each={DIRECTIONS}>
            {(direction) => (
              <Row>
                <RowCopy title={direction.title} description={direction.description} />
                <Switch
                  hideLabel
                  checked={state.messages[direction.id]}
                  disabled={!state.loaded || state.saving}
                  onChange={(on) => {
                    setState("messages", direction.id, on)
                    setState({ saved: false, dirty: true, error: undefined })
                  }}
                >
                  {direction.title}
                </Switch>
              </Row>
            )}
          </For>
        </Card>
      </Section>
      <div>
        <Show when={models.error}>
          <p class="text-12-regular text-text-weak mt-2">{models.error}</p>
        </Show>
        <Show when={state.newer}>
          <p role="alert" class="settings-alert text-12-regular mt-3" data-tone="critical">
            {NEWER_MESSAGE}
          </p>
        </Show>
        <Show when={state.error}>
          <p role="alert" class="settings-alert text-12-regular mt-3" data-tone="critical">
            {state.error}
          </p>
        </Show>
        <div class="flex flex-wrap items-center gap-3 mt-3">
          <Show
            when={state.loaded}
            fallback={
              <button type="button" class="settings-button" disabled={state.loading} onClick={load}>
                {state.loading ? "Loading subagent defaults…" : "Retry loading subagent defaults"}
              </button>
            }
          >
            <button
              type="button"
              class="settings-button"
              data-variant={state.dirty ? "primary" : undefined}
              disabled={state.saving || state.newer}
              onClick={save}
            >
              {state.saving ? "Saving…" : "Save subagent defaults"}
            </button>
          </Show>
          <Show when={state.dirty && !state.saving}>
            <p data-unsaved class="text-12-regular text-text-strong">
              Unsaved changes
            </p>
          </Show>
          <Show when={state.saved}>
            <p role="status" class="text-12-regular text-text-weak">
              Saved for new conversations and assignments.
            </p>
          </Show>
        </div>
      </div>
    </>
  )
}
