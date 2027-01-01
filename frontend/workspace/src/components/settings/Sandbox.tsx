// Execution sandbox settings — the permission system decides *whether* the agent
// runs a shell command; it is not an isolation boundary. This panel turns on a
// real one: native containment that confines reads and writes to granted paths
// and denies network egress. The server
// (routes/settings/sandbox.ts) reports backend availability, persists the
// config, and runs the empirical self-test the browser can't. Mirrors the
// `openscience sandbox` CLI.
import { Component, For, Show, createMemo, createResource, createSignal, createUniqueId } from "solid-js"
import { Select } from "@synsci/ui/select"
import { Button } from "@synsci/ui/button"
import { Switch } from "@synsci/ui/switch"
import { Icon } from "@synsci/ui/icon"
import { showToast } from "@synsci/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { usePlatform } from "@/context/platform"
import { settingsApi } from "./api"
import { useSettingsNav } from "./nav"
import { networkChoice, networkChoices, networkSummary, type SandboxNetwork } from "./sandbox-network"
import { PanelBody, PanelHeader, PanelScroll, Section, steady } from "./_shared"
import "./preference-panels.css"
import "./sandbox.css"

interface SandboxConfig {
  enabled?: boolean
  network?: SandboxNetwork
  allowWrite?: string[]
  onUnavailable?: "warn" | "error" | "allow"
  requireProjectTrust?: boolean
}
interface Status {
  platform: string
  backend: "seatbelt" | "bubblewrap" | "mxc" | "none"
  available: boolean
  readIsolation?: "grant_only" | "unavailable"
  networkIsolation?: "deny_all" | "unavailable"
  tool?: string
  reason?: string
}
interface Payload {
  config: SandboxConfig
  status: Status
  /** Windows only: whether commands of the agent can start. */
  shell?: { ok: boolean; reason?: string }
  /** Windows only: what weakens the sandbox on this computer. */
  warning?: string
}
interface Check {
  name: string
  pass: boolean
  skipped?: boolean
  detail?: string
}
interface SelfTest {
  backend: string
  available: boolean
  checks: Check[]
  ok: boolean
}

type WriteKey = "enabled" | "trust" | "network" | "fallback" | "paths"
type PendingWrite = { body: SandboxConfig; key: WriteKey; failure: string }

const UNAVAILABLE_OPTS = [
  { value: "warn" as const, label: "Warn & run" },
  { value: "error" as const, label: "Refuse" },
  { value: "allow" as const, label: "Run silently" },
]

const Sandbox: Component = () => {
  const sdk = useGlobalSDK()
  const platform = usePlatform()
  const navigate = useSettingsNav()
  const fetchFn = platform.fetch ?? fetch
  const call = <T,>(path: string, init?: RequestInit) =>
    settingsApi<T>(sdk.url, fetchFn, `/settings/sandbox${path}`, init)

  const [data, { mutate, refetch }] = steady(createResource(() => call<Payload>("")))
  const [busyKeys, setBusyKeys] = createSignal<ReadonlySet<WriteKey>>(new Set())
  const [saving, setSaving] = createSignal(false)
  const [test, setTest] = createSignal<SelfTest>()
  const [testing, setTesting] = createSignal(false)
  const [settingUp, setSettingUp] = createSignal(false)
  const [newPath, setNewPath] = createSignal("")
  const [showBackendDetails, setShowBackendDetails] = createSignal(false)
  const [showPathEditor, setShowPathEditor] = createSignal(false)
  const [showTestDetails, setShowTestDetails] = createSignal(false)
  const backendDetailsId = `sandbox-backend-${createUniqueId()}`
  const pathEditorId = `sandbox-path-${createUniqueId()}`
  const testDetailsId = `sandbox-test-${createUniqueId()}`
  const writeQueue: PendingWrite[] = []
  let writeLoop: Promise<void> | undefined

  const config = (): SandboxConfig =>
    data()?.config ?? {
      enabled: true,
      network: "deny",
      allowWrite: [],
      onUnavailable: "error",
      requireProjectTrust: false,
    }
  const status = () => data()?.status
  /** Windows: no command can start until a Git Bash that works in the sandbox is there. */
  const needsShell = () => config().enabled !== false && data()?.shell?.ok === false
  const unavailable = () => data.loading || !!data.error
  const busy = (key: WriteKey) => busyKeys().has(key)
  const setKeyBusy = (key: WriteKey, value: boolean) => {
    setBusyKeys((current) => {
      const next = new Set(current)
      if (value) next.add(key)
      else next.delete(key)
      return next
    })
  }
  // Older running servers may omit the two explicit capability fields while
  // still reporting a supported native backend. Every backend has
  // fixed grant-only / deny-all semantics, so keep the UI truthful across the
  // rolling frontend/backend upgrade instead of labelling an active backend
  // unavailable or presenting its forced Deny policy as configurable.
  const nativeBackendActive = () => {
    const current = status()
    return !!current?.available && current.backend !== "none"
  }
  const grantOnlyEnforced = () => {
    const capability = status()?.readIsolation
    return capability === "grant_only" || (capability === undefined && nativeBackendActive())
  }
  const networkDenyEnforced = () => {
    const capability = status()?.networkIsolation
    return capability === "deny_all" || (capability === undefined && nativeBackendActive())
  }
  // Select takes a new list of options as a new choice. Without the memo, each
  // save makes a new list, and that saves again without end.
  const networkOptions = createMemo(() => networkChoices(networkDenyEnforced()))
  const network = () => networkChoice(config().network, networkDenyEnforced())
  const pendingConfig = (base: SandboxConfig) =>
    writeQueue.reduce((current, item) => ({ ...current, ...item.body }), base)

  const drainWrites = async () => {
    setSaving(true)
    while (writeQueue.length > 0) {
      const item = writeQueue.shift()!
      try {
        const confirmed = await call<Payload>("", { method: "PUT", body: JSON.stringify(item.body) })
        // The response confirms this write. Re-apply later optimistic edits so
        // an older response never makes another control appear to jump back.
        mutate({ ...confirmed, config: pendingConfig(confirmed.config) })
      } catch (err) {
        const abandoned = writeQueue.splice(0)
        for (const pending of abandoned) setKeyBusy(pending.key, false)
        showToast({ title: item.failure, description: err instanceof Error ? err.message : String(err) })
        void refetch()
        break
      } finally {
        setKeyBusy(item.key, false)
      }
    }
    setSaving(false)
    writeLoop = undefined
  }

  const patch = (body: SandboxConfig, key: WriteKey, failure: string) => {
    if (unavailable() || busy(key)) return
    const current = data()
    if (!current) return

    // Apply feedback immediately, but serialize server writes. Other controls
    // remain usable; only the preference being committed is temporarily held.
    mutate({ ...current, config: { ...current.config, ...body } })
    setKeyBusy(key, true)
    writeQueue.push({ body, key, failure })
    writeLoop ??= drainWrites()
  }

  const runTest = async () => {
    if (testing()) return
    setTesting(true)
    try {
      setTest(await call<SelfTest>("/test", { method: "POST" }))
    } catch (err) {
      showToast({ title: "Self-test failed to run", description: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const setUp = async () => {
    if (settingUp()) return
    setSettingUp(true)
    try {
      mutate(await call<Payload>("/setup", { method: "POST" }))
    } catch (err) {
      showToast({ title: "Git Bash was not set up", description: err instanceof Error ? err.message : String(err) })
    } finally {
      setSettingUp(false)
    }
  }

  const addPath = () => {
    const p = newPath().trim()
    if (!p) return
    if (!/^(\/|[a-z]:[\\/])/i.test(p)) {
      showToast({
        title: "Use an absolute path",
        description: "Extra writable paths must start with / or a drive, such as C:\\.",
      })
      return
    }
    const next = [...(config().allowWrite ?? [])]
    if (!next.includes(p)) next.push(p)
    setNewPath("")
    setShowPathEditor(false)
    patch({ allowWrite: next }, "paths", "Couldn't add the path")
  }
  const removePath = (p: string) =>
    patch({ allowWrite: (config().allowWrite ?? []).filter((x) => x !== p) }, "paths", "Couldn't remove the path")

  return (
    <PanelScroll>
      <div
        class="settings-preferences-panel settings-preferences-panel--sandbox"
        aria-busy={saving() ? "true" : undefined}
      >
        <PanelHeader title="Sandbox" />
        <PanelBody>
          <Show when={data.error}>
            <div class="settings-alert" data-tone="critical" role="alert">
              <span>Sandbox settings could not be loaded. {String(data.error)}</span>
              <Button
                size="small"
                variant="secondary"
                class="settings-panel-action"
                disabled={data.loading || saving()}
                onClick={() => void refetch()}
              >
                Retry
              </Button>
            </div>
          </Show>
          <Show
            when={!data.loading && !data.error}
            fallback={
              <Show when={data.loading}>
                <div class="settings-panel-loading__rows" role="status" aria-label="Loading sandbox settings">
                  <span />
                  <span />
                  <span />
                </div>
              </Show>
            }
          >
            <Show when={needsShell()}>
              <Section title="Git Bash">
                <div class="settings-card settings-preferences-card">
                  <div class="settings-row settings-sandbox-control-row" role="alert" data-tone="warning">
                    <div class="settings-row-copy">
                      <strong>Commands cannot start yet</strong>
                      <span>
                        They need a Git Bash that works in the sandbox. This downloads one of 70 MB, which only
                        OpenScience uses.
                      </span>
                    </div>
                    <Button size="small" variant="primary" disabled={settingUp()} onClick={setUp}>
                      {settingUp() ? "Setting up…" : "Set up"}
                    </Button>
                  </div>
                </div>
              </Section>
            </Show>

            <Show when={config().enabled !== false && data()?.warning}>
              {(warning) => (
                <Section title="Warning">
                  <div class="settings-card settings-preferences-card">
                    <div class="settings-row settings-sandbox-control-row" role="alert" data-tone="warning">
                      <div class="settings-row-copy">
                        <strong>The sandbox is weaker on this computer</strong>
                        <span>{warning()}</span>
                      </div>
                    </div>
                  </div>
                </Section>
              )}
            </Show>

            <Section
              title="Protection"
              description={
                <>
                  Permissions control which commands can run. The sandbox limits what they can access.
                  <span class="settings-sandbox-save-state" role="status" aria-live="polite">
                    {saving() ? " Saving…" : ""}
                  </span>
                </>
              }
            >
              <div class="settings-card settings-preferences-card">
                <div class="settings-row settings-sandbox-control-row settings-sandbox-enable-row">
                  <div class="settings-row-copy">
                    <strong>Sandbox agent commands</strong>
                    <span>
                      {config().enabled !== false
                        ? "On — reads and writes stay within the workspace and approved paths."
                        : "Off — trusted projects may run with your full user authority; untrusted projects remain blocked."}
                    </span>
                  </div>
                  <Switch
                    hideLabel
                    checked={config().enabled !== false}
                    disabled={busy("enabled") || unavailable()}
                    onChange={(checked) =>
                      patch({ enabled: checked }, "enabled", "Couldn't update the sandbox setting")
                    }
                  >
                    Sandbox agent commands
                  </Switch>
                </div>
                <Show
                  when={status()}
                  fallback={
                    <div class="settings-panel-loading__rows" role="status" aria-label="Checking native containment">
                      <span />
                    </div>
                  }
                >
                  {(s) => (
                    <>
                      <div class="settings-row settings-sandbox-status-row">
                        <span class="settings-row-copy">
                          <strong>Native containment</strong>
                          <span>
                            {s().available
                              ? `${s().backend} on ${s().platform}. `
                              : `No supported backend on ${s().platform}. `}
                            <button
                              type="button"
                              class="settings-inline-link"
                              aria-expanded={showBackendDetails()}
                              aria-controls={backendDetailsId}
                              onClick={() => setShowBackendDetails((value) => !value)}
                            >
                              {showBackendDetails() ? "Hide details" : "Details"}
                            </button>
                          </span>
                        </span>
                        <span
                          class="settings-preference-status"
                          data-tone={s().available && !needsShell() ? undefined : "warning"}
                        >
                          {!s().available ? "Unavailable" : needsShell() ? "Setup needed" : "Available"}
                        </span>
                      </div>
                      <Show when={showBackendDetails()}>
                        <div id={backendDetailsId} class="settings-sandbox-backend-details">
                          <dl>
                            <div>
                              <dt>Backend</dt>
                              <dd>{s().backend}</dd>
                            </div>
                            <div>
                              <dt>Platform</dt>
                              <dd>{s().platform}</dd>
                            </div>
                            <div>
                              <dt>Tool</dt>
                              <dd>{s().tool ?? "Not available"}</dd>
                            </div>
                            <div>
                              <dt>File access</dt>
                              <dd>
                                {grantOnlyEnforced()
                                  ? "Reads and writes are limited to the workspace and approved paths."
                                  : "Grant-only read isolation is unavailable."}
                              </dd>
                            </div>
                            <div>
                              <dt>Network</dt>
                              <dd>{networkSummary(network().value, networkDenyEnforced())}</dd>
                            </div>
                            <Show when={s().reason}>
                              <div>
                                <dt>Reason</dt>
                                <dd>{s().reason}</dd>
                              </div>
                            </Show>
                          </dl>
                        </div>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            </Section>

            <Show when={config().enabled !== false}>
              <Section title="Local command policy">
                <div class="settings-card settings-preferences-card">
                  <div class="settings-row settings-sandbox-control-row">
                    <div class="settings-row-copy">
                      <strong>Require project trust</strong>
                      <span>
                        {config().requireProjectTrust === true
                          ? "Every project must be trusted before the agent can run shell commands, kernels, or local jobs."
                          : "Sandboxed shell commands, kernels, and local jobs can run immediately. Remote jobs, kernel environment changes, project extensions, and unsandboxed execution still require trust."}
                      </span>
                    </div>
                    <Switch
                      hideLabel
                      checked={config().requireProjectTrust === true}
                      disabled={busy("trust") || unavailable()}
                      onChange={(checked) =>
                        patch({ requireProjectTrust: checked }, "trust", "Couldn't update the project trust policy")
                      }
                    >
                      Require project trust
                    </Switch>
                  </div>

                  <div class="settings-row settings-sandbox-control-row">
                    <div class="settings-row-copy">
                      <strong>Network access</strong>
                      <span>
                        {networkDenyEnforced()
                          ? networkSummary(network().value, true)
                          : "Allow permits outbound network access while loopback remains blocked."}
                        <Show when={network().value === "allowlist"}>
                          {" "}
                          <button type="button" class="settings-inline-link" onClick={() => navigate("network")}>
                            Edit hosts
                          </button>
                        </Show>
                      </span>
                    </div>
                    <Select
                      aria-label="Network access"
                      options={networkOptions()}
                      current={network()}
                      value={(o) => o.value}
                      label={(o) => o.label}
                      disabled={busy("network") || unavailable()}
                      onSelect={(o) => o && patch({ network: o.value }, "network", "Couldn't update network policy")}
                      variant="secondary"
                      size="small"
                      triggerVariant="settings"
                    />
                  </div>

                  <div class="settings-row settings-sandbox-control-row">
                    <div class="settings-row-copy">
                      <strong>Fallback behavior</strong>
                      <span>Choose what happens if filesystem isolation cannot start.</span>
                    </div>
                    <Select
                      aria-label="Fallback behavior"
                      options={UNAVAILABLE_OPTS}
                      current={UNAVAILABLE_OPTS.find((o) => o.value === (config().onUnavailable ?? "error"))}
                      value={(o) => o.value}
                      label={(o) => o.label}
                      disabled={busy("fallback") || unavailable()}
                      onSelect={(o) =>
                        o && patch({ onUnavailable: o.value }, "fallback", "Couldn't update fallback behavior")
                      }
                      variant="secondary"
                      size="small"
                      triggerVariant="settings"
                    />
                  </div>
                </div>
              </Section>

              <Section
                title="Extra writable paths"
                description="Absolute paths outside the workspace and temporary directories that the sandbox may modify."
              >
                <div class="settings-card settings-preferences-card">
                  <Show
                    when={(config().allowWrite ?? []).length > 0}
                    fallback={
                      <div class="settings-row settings-sandbox-control-row settings-sandbox-empty-paths">
                        <div class="settings-row-copy">
                          <strong>No extra paths approved</strong>
                        </div>
                        <button
                          type="button"
                          class="settings-preference-action"
                          aria-expanded={showPathEditor()}
                          aria-controls={pathEditorId}
                          disabled={busy("paths") || unavailable()}
                          onClick={() => setShowPathEditor((value) => !value)}
                        >
                          {showPathEditor() ? "Cancel" : "Add path"}
                        </button>
                      </div>
                    }
                  >
                    <For each={config().allowWrite ?? []}>
                      {(p) => (
                        <div class="settings-row settings-sandbox-path-row">
                          <span class="settings-sandbox-path" title={p}>
                            {p}
                          </span>
                          <button
                            type="button"
                            class="settings-preference-action"
                            data-variant="danger"
                            disabled={busy("paths")}
                            aria-label={`Remove writable path ${p}`}
                            onClick={() => removePath(p)}
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </For>
                  </Show>
                  <Show when={showPathEditor() || (config().allowWrite ?? []).length > 0}>
                    <div id={pathEditorId} class="settings-sandbox-path-editor">
                      <input
                        class="settings-field"
                        aria-label="Add writable path"
                        placeholder="/absolute/path"
                        value={newPath()}
                        disabled={busy("paths") || unavailable()}
                        onInput={(e) => setNewPath(e.currentTarget.value)}
                        onKeyDown={(e) => e.key === "Enter" && addPath()}
                      />
                      <Button
                        class="settings-panel-action settings-panel-action--quiet"
                        size="small"
                        variant="secondary"
                        disabled={busy("paths") || unavailable() || !newPath().trim()}
                        onClick={addPath}
                      >
                        Add
                      </Button>
                    </div>
                  </Show>
                </div>
              </Section>

              <Section title="Containment test">
                <div class="settings-card settings-preferences-card">
                  <div class="settings-row settings-sandbox-control-row settings-sandbox-test-row">
                    <div class="settings-row-copy">
                      <strong>File and network isolation</strong>
                      <span>Run sandboxed commands to check read, write and network restrictions.</span>
                    </div>
                    <Button
                      size="small"
                      variant="secondary"
                      disabled={testing() || unavailable() || !status()?.available}
                      onClick={runTest}
                    >
                      {testing() ? "Testing…" : "Run self-test"}
                    </Button>
                  </div>
                  <Show when={test()}>
                    {(t) => (
                      <div class="settings-sandbox-result" aria-live="polite">
                        <div class="settings-sandbox-result__summary" role="status">
                          <span class="settings-sandbox-result__dot" data-tone={t().ok ? "success" : "danger"} />
                          <span classList={{ "text-text-success": t().ok, "text-text-danger": !t().ok }}>
                            {t().ok ? "Containment verified." : "Containment failed — do not rely on the sandbox."}
                          </span>
                          <button
                            type="button"
                            class="settings-preference-action"
                            data-variant="quiet"
                            aria-expanded={showTestDetails()}
                            aria-controls={testDetailsId}
                            onClick={() => setShowTestDetails((value) => !value)}
                          >
                            {showTestDetails() ? "Hide checks" : `Show ${t().checks.length} checks`}
                          </button>
                        </div>
                        <Show when={showTestDetails()}>
                          <div id={testDetailsId} class="settings-sandbox-checks">
                            <For each={t().checks}>
                              {(c) => (
                                <div class="settings-sandbox-check">
                                  <Icon
                                    name={c.skipped ? "dash" : c.pass ? "check" : "close"}
                                    class={
                                      c.skipped ? "text-text-weak" : c.pass ? "text-text-success" : "text-text-danger"
                                    }
                                    size="small"
                                  />
                                  <span>{c.name}</span>
                                  <Show when={c.detail}>
                                    <code class="settings-sandbox-check__detail">{c.detail}</code>
                                  </Show>
                                </div>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>
              </Section>
            </Show>
          </Show>
        </PanelBody>
      </div>
    </PanelScroll>
  )
}

export default Sandbox
