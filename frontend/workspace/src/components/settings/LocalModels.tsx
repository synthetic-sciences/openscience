// Local models settings panel — add an Ollama / LM Studio / OpenAI-compatible
// endpoint running on this machine. The server (routes/settings/local.ts) does
// the localhost probing/listing the browser can't do cross-origin, and writes
// the provider config block.
import { Component, For, Show, createEffect, createMemo, createResource, createSignal, type JSX } from "solid-js"
import { Button } from "@synsci/ui/button"
import { Checkbox } from "@synsci/ui/checkbox"
import { Switch } from "@synsci/ui/switch"
import { showToast } from "@synsci/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { usePlatform } from "@/context/platform"
import { productPreferences } from "@/context/product-preferences"
import { useModels } from "@/context/models"
import { settingsApi } from "./api"
import { prepareOllamaModels, selectableLocalModels } from "./local-model-selection"
import { Card, PanelBody, PanelHeader, PanelScroll, RowCopy, Section, steady } from "./_shared"

interface Detected {
  id: string
  name: string
  baseURL: string
  models: string[]
}
interface Configured {
  id: string
  name: string
  baseURL: string
  models: string[]
  runtime?: string
}
interface Runtime {
  id: string
  name: string
  baseURL: string
  installed: boolean
  running: boolean
  models: string[]
  install: string
  serveHint: string
}

type Source = Pick<Detected, "id" | "name" | "baseURL" | "models">

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const LocalModels: Component = () => {
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const platform = usePlatform()
  const fetchFn = platform.fetch ?? fetch

  const copyCommand = (command: string) => {
    if (!navigator.clipboard) {
      showToast({ title: "Couldn't copy command", description: "Clipboard access is unavailable." })
      return
    }
    return navigator.clipboard.writeText(command).then(
      () => showToast({ title: "Command copied", description: command }),
      (error) => showToast({ title: "Couldn't copy command", description: message(error) }),
    )
  }
  const call = <T,>(path: string, init?: RequestInit) =>
    settingsApi<T>(sdk.url, fetchFn, `/settings/local${path}`, init)

  const [detected, { refetch: refetchDetected }] = steady(
    createResource(() => call<{ detected: Detected[] }>("/detect").then((r) => r.detected)),
  )
  const [configured, { refetch: refetchConfigured }] = steady(
    createResource(() => call<{ providers: Configured[] }>("").then((r) => r.providers)),
  )
  const [status, { refetch: refetchStatus }] = steady(
    createResource(() => call<{ runtimes: Runtime[] }>("/status").then((r) => r.runtimes)),
  )
  const [preferences, { mutate: setPreferences }] = steady(
    createResource(() => settingsApi<{ show_local_models: boolean }>(sdk.url, fetchFn, "/settings/preferences")),
  )
  createEffect(() => {
    const value = preferences()?.show_local_models
    if (value !== undefined) productPreferences.sync({ show_local_models: value })
  })
  const discoveries = createMemo(
    () => detected()?.filter((item) => !status()?.some((runtime) => runtime.id === item.id && runtime.running)) ?? [],
  )
  const refetch = () => {
    refetchDetected()
    refetchConfigured()
    refetchStatus()
  }

  // Load failures and action failures surface inline, like Models, instead of
  // disappearing into a toast.
  const [error, setError] = createSignal<string>()
  const problem = () => error() ?? [detected, configured, status].find((resource) => resource.error)?.error
  const recover = () => {
    setError(undefined)
    refetch()
  }

  const models = useModels()
  const [busy, setBusy] = createSignal(false)
  const [context, setContext] = createSignal("32768")
  // The picker only surfaces a curated frontier set by default. A model the
  // user just added by hand must show up there, or the add looks like a no-op.
  const reveal = (providerID: string, added: string[]) => {
    for (const modelID of added) models.setVisibility({ providerID, modelID }, true)
  }
  const contextTokens = () => {
    const tokens = Number(context())
    if (!Number.isInteger(tokens) || tokens < 1_024 || tokens > 2_097_152) {
      throw new Error("Context must be an integer between 1,024 and 2,097,152 tokens.")
    }
    return tokens
  }
  const guard = async (fn: () => Promise<unknown>, failure: string) => {
    setBusy(true)
    setError(undefined)
    try {
      await fn()
      refetch()
    } catch (err) {
      setError(`${failure}. ${message(err)}`)
    }
    setBusy(false)
  }

  const isOllama = (id: string | undefined, url: string) => {
    if (id === "ollama") return true
    try {
      return new URL(url).port === "11434"
    } catch {
      return false
    }
  }
  const register = async (input: { url: string; models: string[]; id?: string; name?: string; key?: string }) => {
    const ollama = isOllama(input.id, input.url)
    const tokens = contextTokens()
    const prepared = ollama
      ? await prepareOllamaModels(input.models, (model) =>
          call<{ model: string }>("/context", {
            method: "POST",
            body: JSON.stringify({ url: input.url, model, context: tokens }),
          }).then((result) => result.model),
        )
      : { models: input.models, aliases: {}, tuned: true }
    const result = await call<{ id: string; baseURL: string; models: string[] }>("", {
      method: "POST",
      body: JSON.stringify({
        url: input.url,
        id: input.id,
        name: input.name,
        key: input.key,
        models: prepared.models,
        aliases: prepared.aliases,
        contextLimit: tokens,
        runtime: ollama ? "ollama" : undefined,
        merge: true,
      }),
    })
    return { ...result, tuned: prepared.tuned }
  }

  const [choice, setChoice] = createSignal<Source>()
  const [chosen, setChosen] = createSignal<Set<string>>(new Set<string>())
  const choose = (source: Source) => {
    setChoice({ ...source, models: selectableLocalModels(source.models) })
    setChosen(new Set<string>())
  }
  const toggleChoice = (model: string) => {
    const next = new Set(chosen())
    next.has(model) ? next.delete(model) : next.add(model)
    setChosen(next)
  }
  const addChoice = () =>
    guard(async () => {
      const source = choice()
      if (!source) return
      const models = source.models.filter((model) => chosen().has(model))
      if (!models.length) throw new Error("Select at least one model.")
      const result = await register({
        url: source.baseURL,
        id: source.id,
        name: `${source.name} (local)`,
        models,
      })
      await sync.refreshProviders()
      reveal(result.id, models)
      showToast({
        variant: "success",
        title: models.length === 1 ? "Model added" : "Models added",
        description: result.tuned
          ? `${models.length} model(s) are now available in the model picker.`
          : `${models.length} model(s) are now available in the model picker. Restart the local server to enable custom Ollama context tuning.`,
      })
      setChoice(undefined)
      setChosen(new Set<string>())
    }, "Couldn't add local models")

  const removeProvider = (id: string) =>
    guard(async () => {
      await call(`/${encodeURIComponent(id)}`, { method: "DELETE" })
      await sync.refreshProviders()
    }, "Couldn't remove the provider")

  const [visibilityBusy, setVisibilityBusy] = createSignal(false)
  const setVisibility = (visible: boolean) => {
    if (visibilityBusy()) return
    const previous = productPreferences.localModels()
    productPreferences.sync({ show_local_models: visible })
    setVisibilityBusy(true)
    void settingsApi<{ show_local_models: boolean }>(sdk.url, fetchFn, "/settings/preferences", {
      method: "PATCH",
      body: JSON.stringify({ show_local_models: visible }),
    })
      .then((value) => {
        setPreferences(value)
        productPreferences.sync(value)
      })
      .catch((cause) => {
        productPreferences.sync({ show_local_models: previous })
        setError(`Couldn't update model visibility. ${message(cause)}`)
      })
      .finally(() => setVisibilityBusy(false))
  }

  // ── Start a runtime for the user (host it) ──
  const [starting, setStarting] = createSignal<string>()
  const startRuntime = async (rt: Runtime) => {
    setStarting(rt.id)
    setError(undefined)
    try {
      const r = await call<{
        id: string
        running: boolean
        installed?: boolean
        install?: string
        models?: string[]
      }>("/start", { method: "POST", body: JSON.stringify({ id: rt.id }) })
      if (r.installed === false) {
        showToast({ title: `${rt.name} isn't installed`, description: `Install it, then start it here.` })
        window.open(r.install ?? rt.install, "_blank", "noopener")
      } else if (r.running && r.models?.length) {
        choose({ ...rt, models: r.models })
        showToast({ title: `${rt.name} is running`, description: "Choose which models to add." })
      } else if (r.running) {
        showToast({ title: `${rt.name} is running`, description: "No models yet — pull one below, then rescan." })
      } else {
        setError(`Couldn't start ${rt.name}. The server didn't come up in time.`)
      }
      refetch()
    } catch (err) {
      setError(`Couldn't start ${rt.name}. ${message(err)}`)
    }
    setStarting(undefined)
  }

  // ── Pull a model ──
  const [pullName, setPullName] = createSignal("")
  const pull = () => {
    const m = pullName().trim()
    if (!m) return
    void copyCommand(`ollama pull ${m}`)
  }

  // ── Custom endpoint flow ──
  const [url, setUrl] = createSignal("")
  const [key, setKey] = createSignal("")
  const [found, setFound] = createSignal<string[]>([])
  const [selected, setSelected] = createSignal<Set<string>>(new Set<string>())
  const [listedUrl, setListedUrl] = createSignal("")
  const [sshOpen, setSshOpen] = createSignal(false)
  const [directOpen, setDirectOpen] = createSignal(false)
  const [sshHost, setSshHost] = createSignal("")
  const [sshRemotePort, setSshRemotePort] = createSignal("11434")
  const [sshLocalPort, setSshLocalPort] = createSignal("12434")
  const [sshKey, setSshKey] = createSignal("")

  const connectSSH = () =>
    guard(async () => {
      const remotePort = Number(sshRemotePort())
      const localPort = Number(sshLocalPort())
      if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65_535) {
        throw new Error("Remote port must be between 1 and 65,535.")
      }
      if (!Number.isInteger(localPort) || localPort < 1_024 || localPort > 65_535) {
        throw new Error("Local port must be between 1,024 and 65,535.")
      }
      const contextLimit = contextTokens()
      const result = await call<{ id: string; models: string[] }>("/ssh", {
        method: "POST",
        body: JSON.stringify({
          host: sshHost().trim(),
          remotePort,
          localPort,
          key: sshKey().trim() || undefined,
          contextLimit,
        }),
      })
      await sync.refreshProviders()
      reveal(result.id, result.models)
      showToast({
        variant: "success",
        title: "SSH models connected",
        description: `${result.models.length} model(s) are now available in the model picker through the encrypted tunnel.`,
      })
    }, "Couldn't connect the SSH model host")

  const listCustom = () =>
    guard(async () => {
      const r = await call<{ baseURL: string; models: string[]; error?: string }>("/models", {
        method: "POST",
        body: JSON.stringify({ url: url().trim(), key: key().trim() || undefined }),
      })
      if (r.error || !r.models.length) {
        showToast({ title: "No models found", description: r.error ?? "The endpoint returned no models." })
      }
      setFound(r.models)
      setSelected(new Set(r.models))
      setListedUrl(r.baseURL)
    }, "Couldn't reach the endpoint")

  const toggle = (m: string) => {
    const next = new Set(selected())
    next.has(m) ? next.delete(m) : next.add(m)
    setSelected(next)
  }

  const addCustom = () =>
    guard(async () => {
      const models = [...selected()]
      if (!models.length) throw new Error("Select at least one model.")
      const result = await register({ url: url().trim(), key: key().trim() || undefined, models })
      await sync.refreshProviders()
      reveal(result.id, models)
      showToast({
        variant: "success",
        title: models.length === 1 ? "Model added" : "Models added",
        description: `${models.length} model(s) are now available in the model picker.`,
      })
      setUrl("")
      setKey("")
      setFound([])
      setSelected(new Set<string>())
      setListedUrl("")
    }, "Couldn't add local models")

  const runtimeDetail = (rt: Runtime) => {
    if (!rt.installed) return `Not installed · ${rt.serveHint}`
    if (rt.running) return `Running · ${rt.models.length} ${rt.models.length === 1 ? "model" : "models"}`
    return "Installed · not running"
  }

  return (
    <PanelScroll>
      <PanelHeader
        title="Local models"
        description="Run models on this machine or connect a self-hosted OpenAI-compatible server on your own GPU."
      />
      <PanelBody>
        <Show when={problem()}>
          {(value) => (
            <div role="alert" class="settings-alert" data-tone="critical">
              <span>{String(value())}</span>
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action"
                disabled={busy()}
                onClick={recover}
              >
                Retry
              </Button>
            </div>
          )}
        </Show>

        <Section
          title="Catalog"
          description="Models you add here appear in the model picker alongside your connected providers."
        >
          <Card>
            <div class="settings-row">
              <RowCopy
                title="Show local models in Models"
                description="Hide locally hosted models from the catalog without removing them."
              />
              <Switch
                hideLabel
                checked={productPreferences.localModels()}
                disabled={visibilityBusy() || preferences.loading}
                onChange={setVisibility}
              >
                Show local models in Models
              </Switch>
            </div>
          </Card>
        </Section>

        {/* ── Run locally (host it for the user) ── */}
        <Section title="Run a model locally" description="OpenScience starts and hosts a runtime for you.">
          <Card>
            <Show
              when={!status.loading}
              fallback={
                <div class="settings-panel-loading__rows" role="status" aria-label="Loading local runtimes">
                  <span />
                  <span />
                </div>
              }
            >
              <For
                each={status()}
                fallback={
                  <p class="settings-card-empty" role="status">
                    No supported local runtime was found on this machine.
                  </p>
                }
              >
                {(rt) => (
                  <div class="settings-row">
                    <RowCopy title={rt.name} description={runtimeDetail(rt)} />
                    <div class="ml-auto flex max-w-full shrink-0 items-center gap-2">
                      <Show
                        when={rt.installed}
                        fallback={
                          <Button
                            size="small"
                            variant="secondary"
                            class="settings-panel-action"
                            onClick={() => window.open(rt.install, "_blank", "noopener")}
                          >
                            Install
                          </Button>
                        }
                      >
                        <Show
                          when={rt.running}
                          fallback={
                            <Button
                              size="small"
                              variant="primary"
                              class="settings-panel-action"
                              disabled={busy() || !!starting()}
                              onClick={() => startRuntime(rt)}
                            >
                              {starting() === rt.id ? "Starting…" : "Start"}
                            </Button>
                          }
                        >
                          <Button
                            size="small"
                            variant="primary"
                            class="settings-panel-action"
                            disabled={busy() || rt.models.length === 0}
                            onClick={() => choose(rt)}
                          >
                            Choose models
                          </Button>
                        </Show>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </Card>
        </Section>

        {/* ── Pull a model (Ollama) ── */}
        <Section title="Pull a model" description="Copy an ollama pull command, then run it in your terminal.">
          <Card>
            <div class="settings-row">
              <RowCopy
                title="Pull a model"
                description="Type a name from the Ollama library, such as llama3.1, qwen2.5-coder or phi3."
              />
              <div class="ml-auto flex max-w-full shrink-0 items-center gap-2">
                <input
                  class="settings-field w-44 min-w-0"
                  aria-label="Model to pull with Ollama"
                  placeholder="llama3.1"
                  value={pullName()}
                  onInput={(e) => setPullName(e.currentTarget.value)}
                  onKeyDown={(e) => e.key === "Enter" && pull()}
                />
                <Button
                  size="small"
                  variant="secondary"
                  class="settings-panel-action shrink-0"
                  disabled={!pullName().trim()}
                  onClick={pull}
                >
                  Copy command
                </Button>
              </div>
            </div>
            <div class="settings-row">
              <RowCopy
                title="Start Ollama"
                description="Copies ollama serve. Run it first if the server isn't up yet."
              />
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action ml-auto shrink-0"
                aria-label="Copy ollama serve command"
                onClick={() => void copyCommand("ollama serve")}
              >
                Copy command
              </Button>
            </div>
          </Card>
        </Section>

        {/* ── Detected runtimes ── */}
        <Section title="Detected on this machine" description="Servers already running here that OpenScience can use.">
          <Card>
            <div class="settings-row">
              <RowCopy
                title="Scan for servers"
                description="Looks for Ollama, LM Studio and other OpenAI-compatible servers on this machine."
              />
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action ml-auto shrink-0"
                disabled={busy()}
                onClick={refetch}
              >
                Rescan
              </Button>
            </div>
            <Show
              when={!detected.loading && !status.loading}
              fallback={
                <div class="settings-panel-loading__rows" role="status" aria-label="Scanning for local servers">
                  <span />
                  <span />
                </div>
              }
            >
              <For
                each={discoveries()}
                fallback={
                  <p class="settings-card-empty" role="status">
                    Nothing running yet. Start a server such as ollama serve, then rescan or add an endpoint below.
                  </p>
                }
              >
                {(d) => (
                  <div class="settings-row">
                    <RowCopy title={d.name} description={`${d.baseURL} · ${d.models.length} model(s)`} />
                    <Button
                      size="small"
                      variant="primary"
                      class="settings-panel-action ml-auto shrink-0"
                      disabled={busy()}
                      onClick={() => choose(d)}
                    >
                      Choose models
                    </Button>
                  </div>
                )}
              </For>
            </Show>
          </Card>
        </Section>

        <Show when={choice()}>
          {(source) => (
            <Section
              title={`Choose ${source().name} models`}
              description="Only the models you select appear in Models."
            >
              <div class="settings-card settings-form-card" aria-label={`Choose ${source().name} models`}>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-12-regular text-text-weak">
                    {chosen().size} of {source().models.length} selected
                  </span>
                  <div class="flex items-center gap-2">
                    <Button
                      size="small"
                      variant="ghost"
                      class="settings-panel-action settings-panel-action--quiet"
                      disabled={chosen().size === source().models.length}
                      onClick={() => setChosen(new Set(source().models))}
                    >
                      Select all
                    </Button>
                    <Button
                      size="small"
                      variant="ghost"
                      class="settings-panel-action settings-panel-action--quiet"
                      disabled={chosen().size === 0}
                      onClick={() => setChosen(new Set<string>())}
                    >
                      Clear
                    </Button>
                  </div>
                </div>
                <div class="flex max-h-52 flex-col gap-1 overflow-y-auto">
                  <For each={source().models}>
                    {(model) => (
                      <Checkbox checked={chosen().has(model)} onChange={() => toggleChoice(model)}>
                        <span class="min-w-0 truncate text-12-regular">{model}</span>
                      </Checkbox>
                    )}
                  </For>
                </div>
                <ContextField
                  value={context()}
                  onInput={setContext}
                  description={
                    isOllama(source().id, source().baseURL)
                      ? "Applied to the selected models as a tuned Ollama alias. Larger windows use more memory; the alias stays out of the catalog."
                      : "How much context OpenScience may send to these models. Match the server's configured window; this does not change the server itself."
                  }
                />
                <div class="flex justify-end gap-2">
                  <Button
                    size="small"
                    variant="secondary"
                    class="settings-panel-action"
                    disabled={busy()}
                    onClick={() => setChoice(undefined)}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="small"
                    variant="primary"
                    class="settings-panel-action"
                    disabled={busy() || chosen().size === 0}
                    onClick={addChoice}
                  >
                    Add {chosen().size} selected
                  </Button>
                </div>
              </div>
            </Section>
          )}
        </Show>

        <Section
          title="Connect over SSH"
          description="Open an encrypted local-forward to a model server on a remote GPU. The host must already work with your SSH config and keys."
        >
          <Card>
            <div class="settings-row">
              <RowCopy
                title="Remote GPU over SSH"
                description="Tunnel a model server on a host from your SSH config into this machine."
              />
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action ml-auto shrink-0"
                aria-expanded={sshOpen()}
                onClick={() => setSshOpen((value) => !value)}
              >
                {sshOpen() ? "Cancel" : "Connect"}
              </Button>
            </div>
          </Card>
          <Show when={sshOpen()}>
            <div class="settings-card settings-form-card">
              <div class="settings-form-grid">
                <Field
                  label="SSH host"
                  span="full"
                  placeholder="research-gpu or user@gpu.example.org"
                  value={sshHost()}
                  onInput={setSshHost}
                />
                <Field
                  label="Remote model port"
                  type="number"
                  min="1"
                  max="65535"
                  placeholder="11434"
                  value={sshRemotePort()}
                  onInput={setSshRemotePort}
                />
                <Field
                  label="Local tunnel port"
                  type="number"
                  min="1024"
                  max="65535"
                  placeholder="12434"
                  value={sshLocalPort()}
                  onInput={setSshLocalPort}
                />
                <Field
                  label="Endpoint key (optional)"
                  span="full"
                  type="password"
                  placeholder="Only if the remote model server requires one"
                  value={sshKey()}
                  onInput={setSshKey}
                />
              </div>
              <ContextField
                value={context()}
                onInput={setContext}
                description="How much context OpenScience may send to the remote models. Match the server's configured window."
              />
              <div class="flex justify-end">
                <Button
                  size="small"
                  variant="primary"
                  class="settings-panel-action"
                  disabled={busy() || !sshHost().trim()}
                  onClick={connectSSH}
                >
                  Connect models
                </Button>
              </div>
            </div>
          </Show>
        </Section>

        {/* ── Custom endpoint ── */}
        <Section
          title="Direct endpoint"
          description="Connect a local, LAN, VPN, or HTTPS OpenAI-compatible endpoint directly."
        >
          <Card>
            <div class="settings-row">
              <RowCopy
                title="OpenAI-compatible endpoint"
                description="A URL on this machine, your LAN or VPN, or over HTTPS."
              />
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action ml-auto shrink-0"
                aria-expanded={directOpen()}
                onClick={() => setDirectOpen((value) => !value)}
              >
                {directOpen() ? "Cancel" : "Connect"}
              </Button>
            </div>
          </Card>
          <Show when={directOpen()}>
            <div class="settings-card settings-form-card">
              <div class="settings-form-grid">
                <Field
                  label="Endpoint URL"
                  span="full"
                  inputMode="url"
                  placeholder="http://localhost:11434/v1"
                  value={url()}
                  onInput={setUrl}
                />
                <Field
                  label="API key (optional)"
                  span="full"
                  type="password"
                  placeholder="Most local servers need none"
                  value={key()}
                  onInput={setKey}
                />
              </div>
              <div class="flex flex-wrap justify-end gap-2">
                <Button
                  size="small"
                  variant="secondary"
                  class="settings-panel-action"
                  disabled={busy() || !url().trim()}
                  onClick={listCustom}
                >
                  List models
                </Button>
                <Show when={found().length > 0}>
                  <Button
                    size="small"
                    variant="primary"
                    class="settings-panel-action"
                    disabled={busy() || selected().size === 0}
                    onClick={addCustom}
                  >
                    Add {selected().size} selected
                  </Button>
                </Show>
              </div>
              <Show when={found().length > 0}>
                <div class="flex flex-col gap-1">
                  <span class="text-12-regular text-text-weak">{listedUrl()}</span>
                  <For each={found()}>
                    {(m) => (
                      <Checkbox checked={selected().has(m)} onChange={() => toggle(m)}>
                        <span class="min-w-0 truncate text-12-regular">{m}</span>
                      </Checkbox>
                    )}
                  </For>
                </div>
                <ContextField
                  value={context()}
                  onInput={setContext}
                  description={
                    isOllama(undefined, listedUrl())
                      ? "Applied to the selected models as a tuned Ollama alias. Larger windows use more memory."
                      : "How much context OpenScience may send to these models. Match the server's configured window; this does not change the server itself."
                  }
                />
              </Show>
            </div>
          </Show>
        </Section>

        {/* ── Configured ── */}
        <Section
          title="Configured"
          description={
            configured()?.length
              ? `${configured()?.length} local or self-hosted provider${configured()?.length === 1 ? "" : "s"} in the catalog.`
              : "Local and self-hosted providers you have added."
          }
        >
          <Card>
            <Show
              when={!configured.loading}
              fallback={
                <div class="settings-panel-loading__rows" role="status" aria-label="Loading configured providers">
                  <span />
                </div>
              }
            >
              <For
                each={configured()}
                fallback={
                  <p class="settings-card-empty" role="status">
                    No local or self-hosted providers yet.
                  </p>
                }
              >
                {(p) => (
                  <div class="settings-row">
                    <RowCopy
                      title={p.id}
                      description={`${p.baseURL} · ${p.models.length} model(s)${p.runtime?.startsWith("ssh:") ? " · SSH tunnel" : ""}`}
                    />
                    <Button
                      size="small"
                      variant="ghost"
                      icon="trash"
                      class="settings-panel-action settings-panel-action--danger-quiet ml-auto shrink-0"
                      disabled={busy()}
                      onClick={() => removeProvider(p.id)}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </For>
            </Show>
          </Card>
        </Section>
      </PanelBody>
    </PanelScroll>
  )
}

export default LocalModels

const Field: Component<{
  label: string
  value: string
  placeholder: string
  onInput: (value: string) => void
  span?: "full"
  type?: JSX.InputHTMLAttributes<HTMLInputElement>["type"]
  inputMode?: JSX.InputHTMLAttributes<HTMLInputElement>["inputMode"]
  min?: string
  max?: string
}> = (props) => (
  <label class="flex min-w-0 flex-col gap-1.5" data-span={props.span}>
    <span class="text-12-medium text-text-strong">{props.label}</span>
    <input
      class="settings-field"
      type={props.type}
      inputMode={props.inputMode}
      min={props.min}
      max={props.max}
      autocomplete={props.type === "password" ? "off" : undefined}
      value={props.value}
      placeholder={props.placeholder}
      onInput={(event) => props.onInput(event.currentTarget.value)}
    />
  </label>
)

// Every local endpoint records a context window; without one, OpenScience
// assumes 32k and compacts long research sessions far too early on servers
// that allow much more.
const ContextField: Component<{ value: string; description: string; onInput: (value: string) => void }> = (props) => (
  <div class="settings-row">
    <RowCopy title="Context window" description={props.description} />
    <div class="ml-auto flex shrink-0 items-center gap-2">
      <input
        class="settings-field w-32 text-right"
        type="number"
        min="1024"
        max="2097152"
        step="1024"
        aria-label="Context window in tokens"
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <span class="text-12-regular text-text-weak">tokens</span>
    </div>
  </div>
)
