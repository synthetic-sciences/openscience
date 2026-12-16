import { Button } from "@synsci/ui/button"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { EmptyState, PanelBody, PanelHeader, PanelScroll, RowCopy, Section } from "./_shared"
import { useSettingsNav } from "./nav"
import {
  actionableScientificCapabilities,
  capabilityNote,
  capabilityState,
  hostedToolDescription,
  scientificCapabilityTarget,
  type ScientificCapabilityRecord,
  type ScientificToolsResponse,
} from "./scientific-tools-state"
import { loadScientificTools, setupScientificTool } from "./scientific-tools-loader"
import "./scientific-tools.css"
import { ScientificToolLogo } from "./ScientificToolLogo"

export default function ScientificTools() {
  const server = useServer()
  const platform = usePlatform()
  const navigate = useSettingsNav()
  const [state, setState] = createSignal<ScientificToolsResponse>()
  const [problem, setProblem] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [installing, setInstalling] = createSignal<string>()
  const fetchFn = () => platform.fetch ?? fetch
  let revision = 0

  async function load(refresh = false) {
    const request = ++revision
    setLoading(true)
    if (!refresh) setProblem("")
    try {
      const result = await loadScientificTools(server.url, fetchFn(), refresh)
      if (request !== revision) return
      setState(result)
      setProblem("")
    } catch (error) {
      if (request !== revision) return
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      if (request === revision) setLoading(false)
    }
  }

  async function install(record: ScientificCapabilityRecord) {
    setInstalling(record.id)
    setProblem("")
    setNotice("")
    try {
      await setupScientificTool(server.url, fetchFn(), record.id)
      await load(true)
      setNotice(`${record.name} is ready.`)
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setInstalling(undefined)
    }
  }

  onMount(() => {
    // Settings keeps Tools mounted while the user edits a credential in another panel.
    const refresh = () => void load()
    window.addEventListener("openscience:credentials-changed", refresh)
    onCleanup(() => {
      revision++
      window.removeEventListener("openscience:credentials-changed", refresh)
    })
    void load()
  })

  const records = createMemo(() => actionableScientificCapabilities(state()?.capabilities ?? []))
  const local = createMemo(() => records().filter((record) => scientificCapabilityTarget(record) === "local"))
  const hosted = createMemo(() =>
    records().filter((record) => {
      const target = scientificCapabilityTarget(record)
      return target === "nvidia" || target === "modal"
    }),
  )

  return (
    <PanelScroll>
      <div class="scientific-tools-panel">
        <PanelHeader title="Tools" />
        <PanelBody>
          <Show when={problem()}>
            <div class="settings-alert" data-tone="critical" role="alert">
              <span>{problem()}</span>
              <Show when={!state()}>
                <Button
                  size="small"
                  variant="secondary"
                  class="settings-panel-action"
                  disabled={loading()}
                  onClick={() => void load(true)}
                >
                  Retry
                </Button>
              </Show>
            </div>
          </Show>

          <Show when={notice()}>
            <div class="scientific-tools-notice" role="status" aria-live="polite">
              {notice()}
            </div>
          </Show>

          <Show when={loading() && !state()}>
            <div class="settings-panel-loading__rows" role="status" aria-label="Loading tools">
              <span />
              <span />
              <span />
            </div>
          </Show>

          <Show when={state()}>
            <Show
              when={records().length > 0}
              fallback={<EmptyState title="No local runtime or supported connection is available on this device." />}
            >
              <Show when={local().length > 0}>
                <Section
                  id="scientific-tools-local"
                  title="Local science"
                  description="All local tools share one Python environment."
                >
                  <div class="settings-card scientific-tools-list" role="list">
                    <For each={local()}>
                      {(record) => (
                        <CapabilityRow
                          record={record}
                          busy={Boolean(installing())}
                          active={installing() === record.id}
                          onAction={() => void install(record)}
                          onOpenSource={() => platform.openLink(record.source.reference)}
                        />
                      )}
                    </For>
                  </div>
                </Section>
              </Show>

              <Show when={hosted().length > 0}>
                <Section
                  id="scientific-tools-connected"
                  title="Connected science"
                  description={hostedToolDescription(hosted())}
                >
                  <div class="settings-card scientific-tools-list" role="list">
                    <For each={hosted()}>
                      {(record) => {
                        const target = () => scientificCapabilityTarget(record)
                        return (
                          <CapabilityRow
                            record={record}
                            busy={false}
                            active={false}
                            onAction={() =>
                              target() === "modal"
                                ? navigate("compute", "compute-sandboxes")
                                : navigate("credentials", "nvidia-credential")
                            }
                            onOpenSource={() => platform.openLink(record.source.reference)}
                          />
                        )
                      }}
                    </For>
                  </div>
                </Section>
              </Show>
            </Show>
          </Show>
        </PanelBody>
      </div>
    </PanelScroll>
  )
}

function CapabilityRow(props: {
  record: ScientificCapabilityRecord
  busy: boolean
  active: boolean
  onAction: () => void
  onOpenSource: () => void
}) {
  const status = () => capabilityState(props.record)
  const target = () => scientificCapabilityTarget(props.record)
  const actionLabel = () => {
    if (props.active) return "Installing…"
    if (status().action === "setup") return status().tone === "warning" ? "Repair" : "Install"
    if (status().action === "credentials") return status().tone === "warning" ? "Review" : "Connect"
    if (status().action === "compute") return status().tone === "warning" ? "Review" : "Connect Modal"
    return undefined
  }
  const note = () => capabilityNote(props.record)
  return (
    <article class="settings-row settings-row--grammar scientific-tool-row" data-target={target()} role="listitem">
      <span class="settings-row-logo">
        <ScientificToolLogo id={props.record.id} name={props.record.name} hosted={target() === "nvidia"} />
      </span>
      <RowCopy
        title={props.record.name}
        description={
          <>
            {categoryLabel(props.record.category)} · {props.record.summary}
            <Show when={note()}>{(text) => <> {text()}</>}</Show>{" "}
            <button
              type="button"
              class="settings-inline-link"
              aria-label={`Open ${props.record.name} source`}
              onClick={props.onOpenSource}
            >
              Source
            </button>
          </>
        }
      />
      <span class="settings-row-status scientific-tool-status" data-tone={status().tone}>
        {status().label}
      </span>
      <Show when={actionLabel()}>
        {(label) => (
          <div class="settings-row-control">
            <Button
              class="scientific-tool-action"
              size="small"
              variant="secondary"
              disabled={props.busy}
              onClick={props.onAction}
            >
              {label()}
            </Button>
          </div>
        )}
      </Show>
    </article>
  )
}

function categoryLabel(value: string) {
  const label = value.replaceAll("_", " ")
  return label.charAt(0).toUpperCase() + label.slice(1)
}
