import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
  useContext,
  type ParentProps,
} from "solid-js"
import { createStore } from "solid-js/store"
import type { Study, StudyOverview } from "@synsci/sdk/v2/client"
import { useSDK } from "@/context/sdk"
import { uiStore } from "../store/ui"
import { IconExpand, IconLayoutGrid, IconX } from "../shared/Icon"
import { formatValue } from "./MetricChart"
import "./StudyMonitor.css"

const Monitor = createContext<{
  pin: (study: Study) => void
  restore: () => string | undefined
}>()

export function useStudyMonitor() {
  return useContext(Monitor)
}

// The inspector can unmount when hidden. Keep the pin with the project, above
// the inspector gate, and consume the requested study once its pane is ready.
export function StudyMonitorProvider(props: ParentProps) {
  const sdk = useSDK()
  const scope = createMemo(() => JSON.stringify([sdk.url, sdk.scope, sdk.directory]))
  const [state, set] = createStore<{ scope?: string; pin?: Study; restore?: string }>({})
  createEffect(() => {
    if (scope() !== state.scope) set({ scope: scope(), pin: undefined, restore: undefined })
  })
  const monitor = {
    pin(study: Study) {
      set({ pin: study, restore: undefined })
      uiStore.closeContext()
    },
    restore() {
      const id = state.restore
      if (id) set("restore", undefined)
      return id
    },
  }

  return (
    <Monitor.Provider value={monitor}>
      {props.children}
      <Show when={state.scope === scope() && state.pin} keyed>
        {(study) => (
          <StudyMonitor
            study={study}
            close={() => set("pin", undefined)}
            expand={() => {
              set({ pin: undefined, restore: study.id })
              uiStore.openContext("autoresearch")
            }}
          />
        )}
      </Show>
    </Monitor.Provider>
  )
}

const corners = ["top-right", "top-left", "bottom-left", "bottom-right"]

function StudyMonitor(props: { study: Study; close: () => void; expand: () => void }) {
  const sdk = useSDK()
  const [corner, move] = createSignal(0)
  const [state, set] = createStore<{ latest?: StudyOverview; stale: boolean }>({ stale: false })
  const study = () => state.latest?.study ?? props.study
  const score = () => state.latest?.best?.headline ?? state.latest?.baseline?.headline
  const running = () => state.latest?.runs.filter((run) => run.status === "running").length ?? 0
  const controller = new AbortController()
  const id = props.study.id
  const pending: { timer?: ReturnType<typeof setTimeout>; fetching?: boolean; again?: boolean } = {}
  const refresh = async () => {
    if (pending.fetching) {
      pending.again = true
      return
    }
    pending.fetching = true
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
    const overview = await sdk
      .request(`/experiments/studies/${encodeURIComponent(id)}`, { signal })
      .then((response) => (response.ok ? (response.json() as Promise<StudyOverview>) : undefined))
      .catch(() => undefined)
    if (controller.signal.aborted) return
    if (overview?.study?.id === id && overview.study.projectID === props.study.projectID)
      set({ latest: overview, stale: false })
    else set("stale", true)
    pending.fetching = false
    if (pending.again) queue()
  }
  const queue = () => {
    if (pending.timer) return
    pending.timer = setTimeout(() => {
      pending.timer = undefined
      pending.again = false
      void refresh()
    }, 500)
  }
  const runs = sdk.event.on("experiment.run.updated", (event) => {
    if (event.properties.run.studyID === id) queue()
  })
  const studies = sdk.event.on("experiment.study.updated", (event) => {
    if (event.properties.study.id === id) queue()
  })
  const fallback = setInterval(() => {
    if (!document.hidden && (state.stale || study().status === "running" || study().status === "paused")) void refresh()
  }, 15000)
  const resume = () => {
    if (!document.hidden) queue()
  }
  document.addEventListener("visibilitychange", resume)
  onCleanup(() => {
    controller.abort()
    clearTimeout(pending.timer)
    clearInterval(fallback)
    document.removeEventListener("visibilitychange", resume)
    runs()
    studies()
  })
  void refresh()

  return (
    <aside class="study-monitor" data-corner={corners[corner()]} aria-label="Experiment monitor">
      <header>
        <strong title={study().name}>{study().name}</strong>
        <button
          type="button"
          title="Move to next corner"
          aria-label="Move to next corner"
          onClick={() => move((i) => (i + 1) % corners.length)}
        >
          <IconLayoutGrid />
        </button>
        <button type="button" title="Open study" aria-label="Open study" onClick={props.expand}>
          <IconExpand />
        </button>
        <button type="button" title="Close monitor" aria-label="Close monitor" onClick={props.close}>
          <IconX />
        </button>
      </header>
      <div class="study-monitor__score">
        <b>{score() == null ? "—" : formatValue(score()!)}</b>
        <span title={study().metric}>
          {state.latest?.best?.headline != null ? "Best" : state.latest?.baseline?.headline != null ? "Baseline" : ""}{" "}
          {study().metric}
        </span>
      </div>
      <footer role="status">
        <Show
          when={!state.stale}
          fallback={
            <>
              Updates unavailable{" "}
              <button type="button" onClick={() => void refresh()}>
                Retry
              </button>
            </>
          }
        >
          <span data-status={study().status}>{study().status.charAt(0).toUpperCase() + study().status.slice(1)}</span>
          <Show when={state.latest} fallback="Updating…">
            {(overview) => (
              <span>
                {running()} live · {overview().runs.length} {overview().runs.length === 1 ? "run" : "runs"}
              </span>
            )}
          </Show>
        </Show>
      </footer>
    </aside>
  )
}
