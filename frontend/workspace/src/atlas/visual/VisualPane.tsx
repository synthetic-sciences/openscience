import { createEffect, For, on, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { IconDownload, IconX } from "@/atlas/shared/Icon"
import {
  bridgeError,
  occluded,
  relativeToProject,
  scaledRect,
  visualLabel,
  type VisualAction,
  type VisualBridge,
  type VisualExportKind,
  type VisualReport,
  type VisualState,
} from "./bridge"
import "./VisualPane.css"

const EXPORTS: { kind: VisualExportKind; label: string }[] = [
  { kind: "png", label: "PNG" },
  { kind: "svg", label: "SVG" },
  { kind: "webm", label: "WebM video" },
  { kind: "offline", label: "Offline copy" },
]

/**
 * The Visual tab: the conversation's page, which the desktop shell draws as a
 * native view over the placeholder below, with the chrome around it. The pane
 * reports where the placeholder is and whether anything of the workspace covers it.
 */
export function VisualPane(props: {
  bridge: VisualBridge
  sessionID: string
  directory?: string
  active: boolean
}): JSX.Element {
  const [pane, setPane] = createStore<{ state?: VisualState; message?: string }>({})
  let placeholder: HTMLDivElement | undefined
  let frame = 0
  let sent = ""

  const report = (value: VisualReport) => {
    const key = JSON.stringify(value)
    if (key === sent) return
    sent = key
    props.bridge.report(value)
  }
  const hidden = () => report({ sessionID: props.sessionID, visible: false, occluded: false })
  const measure = () => {
    frame = 0
    if (!props.active || !placeholder?.isConnected) return hidden()
    const box = placeholder.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return hidden()
    report({
      sessionID: props.sessionID,
      rect: scaledRect(box, props.bridge.zoomFactor()),
      visible: true,
      occluded: occluded(placeholder, box),
    })
  }
  // At most one report per frame, however many layout changes there were.
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(measure)
  }

  const stop = props.bridge.onState((state) => {
    if (state.sessionID === props.sessionID) setPane("state", reconcile(state))
  })
  createEffect(
    on(
      () => props.sessionID,
      () => setPane({ state: undefined, message: undefined }),
      { defer: true },
    ),
  )
  createEffect(on([() => props.active, () => props.sessionID], schedule))

  onMount(() => {
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule)
    if (placeholder) resize?.observe(placeholder)
    // Dialogs, menus and toasts are portalled into the body.
    const overlays = new MutationObserver(schedule)
    overlays.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "role", "data-expanded"],
    })
    window.addEventListener("resize", schedule)
    // A zoom change moves the device pixel ratio; the query is re-armed for the new one.
    let zoom: MediaQueryList | undefined
    const onZoom = () => {
      watchZoom()
      schedule()
    }
    const watchZoom = () => {
      zoom?.removeEventListener("change", onZoom)
      zoom = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
      zoom?.addEventListener("change", onZoom)
    }
    watchZoom()
    onCleanup(() => {
      resize?.disconnect()
      overlays.disconnect()
      window.removeEventListener("resize", schedule)
      zoom?.removeEventListener("change", onZoom)
    })
  })
  onCleanup(() => {
    stop()
    if (frame) cancelAnimationFrame(frame)
    hidden()
  })

  const tabs = () => pane.state?.tabs ?? []
  const active = () => pane.state?.active
  const control = () => pane.state?.control ?? "agent"
  // While the agent's command runs, the page is its: tabs wait (the person can still take over).
  const locked = () => control() === "agent" && Boolean(pane.state?.busy)
  const act = (action: VisualAction, file?: string) => {
    setPane("message", undefined)
    const request =
      file === undefined
        ? props.bridge.control(props.sessionID, action)
        : props.bridge.control(props.sessionID, action, file)
    request.catch((error) => setPane("message", bridgeError(error)))
  }

  return (
    <div class="visual-pane" data-component="visual-pane" data-control={control()}>
      <Show when={tabs().length > 0}>
        <div class="visual-pane__tabs" role="tablist" aria-label="Open visuals">
          <For each={tabs()}>
            {(file) => (
              <div class="visual-pane__tab" data-active={file === active() ? "true" : undefined}>
                <button
                  type="button"
                  role="tab"
                  class="visual-pane__tab-name"
                  aria-selected={file === active()}
                  disabled={locked()}
                  title={relativeToProject(props.directory, file)}
                  onClick={() => file !== active() && act("switch_tab", file)}
                >
                  {visualLabel(file)}
                </button>
                <button
                  type="button"
                  class="visual-pane__tab-close"
                  aria-label={`Close ${visualLabel(file)}`}
                  disabled={locked()}
                  onClick={() => act("close_tab", file)}
                >
                  <IconX size={12} strokeWidth={1.5} />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
      {/* Control shows while there is a page, and while the person holds it with none
          (closing the last tab must not leave them without Hand back). */}
      <Show when={tabs().length > 0 || control() === "person"}>
        <div class="visual-pane__bar">
          <span class="visual-pane__path" title={active()}>
            {active() ? relativeToProject(props.directory, active()!) : ""}
          </span>
          <Show when={tabs().length > 0}>
            <span class="visual-pane__label">Page written by the agent</span>
          </Show>
          <span class="visual-pane__indicator" data-control={control()}>
            {control() === "agent" ? "Agent driving" : "You're in control"}
          </span>
          <button
            type="button"
            class="visual-pane__button"
            onClick={() => act(control() === "agent" ? "take_over" : "hand_back")}
          >
            {control() === "agent" ? "Take over" : "Hand back"}
          </button>
          <Show when={tabs().length > 0}>
            <DropdownMenu placement="bottom-end">
              <DropdownMenu.Trigger class="visual-pane__button">
                <IconDownload size={16} strokeWidth={1.5} />
                Export
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content class="visual-pane__export-menu">
                  <For each={EXPORTS}>
                    {(item) => (
                      <DropdownMenu.Item onSelect={() => void exportVisual(item.kind, item.label)}>
                        <DropdownMenu.ItemLabel>{item.label}</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                    )}
                  </For>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu>
          </Show>
        </div>
      </Show>
      <Show when={pane.message}>
        {(message) => (
          <p class="visual-pane__message" role="status">
            {message()}
          </p>
        )}
      </Show>
      <div
        ref={placeholder}
        class="visual-pane__page"
        data-slot="visual-placeholder"
        aria-busy={pane.state?.busy ? "true" : undefined}
      >
        <Show when={pane.state?.shownElsewhere}>
          <p>Shown in another window</p>
        </Show>
        <Show when={!pane.state?.shownElsewhere && tabs().length === 0}>
          <p>Visuals the agent opens in this conversation appear here.</p>
        </Show>
      </div>
    </div>
  )

  async function exportVisual(kind: VisualExportKind, label: string) {
    setPane("message", undefined)
    try {
      const result = await props.bridge.exportAs(props.sessionID, kind)
      setPane(
        "message",
        result.ok
          ? `Saved ${label} to ${relativeToProject(props.directory, result.path)}`
          : `Couldn’t export ${label}: ${result.error}`,
      )
    } catch (error) {
      setPane("message", `Couldn’t export ${label}: ${bridgeError(error)}`)
    }
  }
}
