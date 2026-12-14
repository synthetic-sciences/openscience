import { createEffect, createMemo, createSignal, on, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import {
  IconAlertCircle,
  IconExpand,
  IconChevronLeft,
  IconSearch,
  IconChevronRight,
  IconRefresh,
  IconShield,
  IconStar,
  IconStarFilled,
  IconPlus,
  IconX,
} from "@/atlas/shared/Icon"
import { BrowserMenu } from "./BrowserMenu"
import type { PaneKey } from "./VisualPane"
import { bridgeError, type WebAction, type WebTab } from "./bridge"

/**
 * A website tab's address bar: back, forward, reload, the address and the
 * signed-in badge. Read-only while the agent drives; under the person's
 * control it browses like a normal browser, and the shell's refusal of an
 * address shows underneath.
 */
export function WebChrome(props: {
  tab: WebTab
  locked: boolean
  canZoom?: boolean
  saved?: boolean
  savedPersistent?: boolean
  web: (action: WebAction, args: Record<string, unknown>) => Promise<unknown>
  /** The person just opened this tab: put the cursor in the address bar. */
  focus?: boolean
  onFocused?: () => void
  t?: (key: PaneKey) => string
  onFind?: () => void
  finding?: boolean
  active?: boolean
  profile?: string
  receiving?: boolean
  newTab?: JSX.Element
  menu?: JSX.Element
}): JSX.Element {
  let address: HTMLInputElement | undefined
  createEffect(() => {
    if (!props.focus || props.locked) return
    queueMicrotask(() => {
      address?.focus()
      address?.select()
      props.onFocused?.()
    })
  })
  const display = () => (props.tab.url === "about:blank" ? "" : props.tab.url)
  const [chrome, setChrome] = createStore<{ draft: string; error?: string }>({ draft: display() })
  // A delayed refusal belongs to the submitted address, even if the tab hasn't moved yet.
  let revision = 0
  const edit = (draft: string) => {
    revision++
    setChrome({ draft, error: undefined })
  }
  createEffect(
    // A new page, another tab, or the agent taking or leaving the wheel: the bar starts from the tab's address.
    on([() => props.tab.id, () => props.tab.url, () => props.locked], () => edit(display()), { defer: true }),
  )

  const [zoomOpen, setZoomOpen] = createSignal(false)
  let zoomRow: HTMLDivElement | undefined
  const closeZoom = () => {
    setZoomOpen(false)
    address?.closest(".visual-pane__web")?.querySelector<HTMLButtonElement>(".browser-menu-trigger")?.focus()
  }
  const zoomable = createMemo(
    () =>
      props.canZoom &&
      !props.locked &&
      props.tab.loaded &&
      !props.tab.loading &&
      !props.tab.loadError &&
      props.tab.zoom !== undefined &&
      /^https?:/i.test(props.tab.url),
  )
  createEffect(on([zoomable, () => props.tab.id, () => props.tab.url], () => setZoomOpen(false)))
  const send = (action: WebAction, args: Record<string, unknown> = {}) => {
    if (props.locked || (action === "zoom" && !zoomable())) return
    if (action === "back" && !props.tab.canGoBack) return
    if (action === "forward" && !props.tab.canGoForward) return
    setChrome("error", undefined)
    const request = ++revision
    props.web(action, { tab: props.tab.id, ...args }).catch((error) => {
      if (request === revision) setChrome("error", bridgeError(error))
    })
  }
  const secure = () =>
    !props.tab.loadError && !props.tab.loading && chrome.draft === props.tab.url && /^https:/i.test(props.tab.url)

  return (
    <div class="visual-pane__web" data-component="web-chrome" aria-busy={Boolean(props.tab.loading)}>
      <div class="visual-pane__web-row" role="toolbar" aria-label="Address bar">
        <button
          type="button"
          class="visual-pane__icon-button"
          aria-label="Back"
          disabled={props.locked || !props.tab.canGoBack}
          onClick={() => send("back")}
        >
          <IconChevronLeft size={16} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          class="visual-pane__icon-button"
          aria-label="Forward"
          disabled={props.locked || !props.tab.canGoForward}
          onClick={() => send("forward")}
        >
          <IconChevronRight size={16} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          class="visual-pane__icon-button"
          aria-label="Reload"
          disabled={props.locked || !!props.tab.loading || !!props.tab.loadError || !display()}
          onClick={() => send("reload")}
        >
          <IconRefresh size={16} strokeWidth={1.5} />
        </button>
        <label data-focus-frame="" class="visual-pane__address" data-readonly={props.locked ? "true" : undefined}>
          <Show when={!display()}>
            <span class="visual-pane__lock" aria-hidden="true">
              <IconSearch size={15} />
            </span>
          </Show>
          <Show when={secure()}>
            <span class="visual-pane__lock" role="img" aria-label="Secure connection" title="Secure connection (https)">
              <IconShield size={12} />
            </span>
          </Show>
          <input
            ref={address}
            type="text"
            aria-label="Address"
            placeholder={props.t?.("visual.empty.search") ?? "Search Google or enter a URL"}
            aria-keyshortcuts="Control+L Meta+L"
            data-browser-address=""
            enterkeyhint="go"
            autoCapitalize="off"
            onFocus={(event) => event.currentTarget.select()}
            spellcheck={false}
            autocomplete="off"
            readOnly={props.locked}
            value={props.locked ? display() : chrome.draft}
            title={props.locked ? "The agent is using this tab" : undefined}
            onInput={(event) => edit(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing) return
              if (event.key === "Escape") {
                if (chrome.draft === display() && !chrome.error) return
                event.preventDefault()
                event.stopPropagation()
                edit(display())
                event.currentTarget.select()
                return
              }
              if (event.key !== "Enter") return
              event.preventDefault()
              const url = chrome.draft.trim()
              if (url) send("navigate", { url })
            }}
          />
        </label>
        <Show when={props.tab.signedIn}>
          <span class="visual-pane__badge" role="img" title="Signed in" aria-label="Signed in">
            <span class="sr-only">Signed in</span>
          </span>
        </Show>
        {props.newTab}
        <BrowserMenu scope={props.tab.id} active={props.active} profile={props.profile} busy={props.receiving}>
          <div class="browser-menu-group">
            <Show when={props.tab.saveable !== undefined && props.tab.url && props.tab.url !== "about:blank"}>
              <button
                type="button"

                aria-label="Save page in this conversation"
                aria-pressed={Boolean(props.saved)}
                disabled={
                  props.locked ||
                  !!props.tab.loading ||
                  !!props.tab.loadError ||
                  chrome.draft !== props.tab.url ||
                  (!props.tab.saveable && !props.saved)
                }
                title={
                  props.saved
                    ? "Remove saved page"
                    : !props.tab.saveable
                      ? "Use an HTTPS page without sign-in details or URL parameters"
                      : props.savedPersistent
                        ? "Save in this conversation on this device"
                        : "Save until the app closes"
                }
                onClick={() => send(props.saved ? "remove_page" : "save_page", { url: props.tab.url })}
              >
                <Show when={props.saved} fallback={<IconStar size={16} strokeWidth={1.5} />}>
                  <IconStarFilled size={16} strokeWidth={1.5} />
                </Show>
                {props.saved ? "Remove saved page" : "Save page"}
              </button>
            </Show>
            <Show when={props.onFind}>
              <button
                type="button"

                aria-label={props.t?.("visual.control.find") ?? "Find in page"}
                title={props.t?.("visual.control.find") ?? "Find in page"}
                aria-expanded={Boolean(props.finding)}
                aria-keyshortcuts="Control+F Meta+F"
                disabled={
                  props.locked || !props.tab.loaded || !display() || !!props.tab.loading || !!props.tab.loadError
                }
                onClick={() => props.onFind?.()}
              >
                <IconSearch size={16} />
                {props.t?.("visual.control.find") ?? "Find in page"}
              </button>
            </Show>
            <Show when={zoomable()}>
              <button
                type="button"

                aria-expanded={zoomOpen()}
                aria-label={(props.t?.("visual.control.zoom") ?? "Page zoom") + " " + props.tab.zoom + "%"}
                title={props.t?.("visual.control.zoom") ?? "Page zoom"}
                onClick={() => {
                  setZoomOpen(!zoomOpen())
                  queueMicrotask(() => zoomRow?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus())
                }}
              >
                <IconExpand size={16} />
                {props.t?.("visual.control.zoom") ?? "Page zoom"}
                <span>{props.tab.zoom}%</span>
              </button>
            </Show>
          </div>
          {props.menu}
        </BrowserMenu>
      </div>
      {/* Keep the native view attached. An overlapping menu would hide the page being resized. */}
      <Show when={zoomOpen() && zoomable()}>
        <div
          ref={zoomRow}
          class="visual-pane__zoom-row"
          role="group"
          aria-label={props.t?.("visual.control.zoom") ?? "Page zoom"}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return
            event.stopPropagation()
            closeZoom()
          }}
        >
          <span>{props.t?.("visual.control.zoom") ?? "Page zoom"}</span>
          <button
            type="button"
            class="visual-pane__icon-button"
            aria-label={props.t?.("visual.control.zoomOut") ?? "Zoom out"}
            disabled={(props.tab.zoom ?? 100) <= 50}
            onClick={() => send("zoom", { direction: "out" })}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path stroke="currentColor" stroke-linecap="round" stroke-width="1.5" d="M3 8h10" />
            </svg>
          </button>
          <button
            type="button"
            class="visual-pane__button"
            disabled={props.tab.zoom === 100}
            title={props.t?.("visual.control.actualSize") ?? "Actual size"}
            aria-label={props.t?.("visual.control.actualSize") ?? "Actual size"}
            onClick={() => send("zoom", { direction: "reset" })}
          >
            {props.tab.zoom}%
          </button>
          <button
            type="button"
            class="visual-pane__icon-button"
            aria-label={props.t?.("visual.control.zoomIn") ?? "Zoom in"}
            disabled={(props.tab.zoom ?? 100) >= 200}
            onClick={() => send("zoom", { direction: "in" })}
          >
            <IconPlus size={16} />
          </button>
          <button
            type="button"
            class="visual-pane__icon-button"
            aria-label={props.t?.("visual.control.closeZoom") ?? "Close zoom"}
            onClick={closeZoom}
          >
            <IconX size={15} />
          </button>
        </div>
      </Show>
      <Show when={props.tab.loading}>
        <div class="visual-pane__progress" role="progressbar" aria-label="Loading page" />
      </Show>
      <Show when={!props.tab.loading && props.tab.loadError && !chrome.error}>
        <div class="visual-pane__failure">
          <IconAlertCircle size={18} />
          <div role="alert">
            <strong>{props.t?.("visual.control.failed") ?? "Page couldn’t load"}</strong>
            <p>{props.tab.loadError}</p>
          </div>
          <Show when={props.tab.canRetry}>
            <button class="visual-pane__button" type="button" disabled={props.locked} onClick={() => send("retry")}>
              {props.t?.("visual.control.retry") ?? "Try again"}
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!props.tab.loading && !props.tab.loadError && (props.tab.httpStatus ?? 0) >= 400}>
        <p role="status" class="visual-pane__message">
          This site responded with HTTP {props.tab.httpStatus}.
        </p>
      </Show>
      <Show when={chrome.error}>
        {(error) => (
          <p class="visual-pane__web-error" role="alert">
            {error()}
          </p>
        )}
      </Show>
    </div>
  )
}
