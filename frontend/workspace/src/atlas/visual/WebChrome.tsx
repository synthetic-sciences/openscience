import { createEffect, on, Show, type JSX } from "solid-js"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { createStore } from "solid-js/store"
import {
  IconAlertCircle,
  IconChevronLeft,
  IconSearch,
  IconChevronRight,
  IconRefresh,
  IconShield,
  IconStar,
  IconStarFilled,
} from "@/atlas/shared/Icon"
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
  createEffect(
    // A new page, another tab, or the agent taking or leaving the wheel: the bar starts from the tab's address.
    on(
      [() => props.tab.id, () => props.tab.url, () => props.locked],
      () => setChrome({ draft: display(), error: undefined }),
      { defer: true },
    ),
  )

  const zoomable = () =>
    props.canZoom &&
    !props.locked &&
    props.tab.loaded &&
    !props.tab.loading &&
    !props.tab.loadError &&
    props.tab.zoom !== undefined &&
    /^https?:/i.test(props.tab.url)
  const send = (action: WebAction, args: Record<string, unknown> = {}) => {
    if (props.locked || (action === "zoom" && !zoomable())) return
    if (action === "back" && !props.tab.canGoBack) return
    if (action === "forward" && !props.tab.canGoForward) return
    setChrome("error", undefined)
    const tab = props.tab.id
    const url = props.tab.url
    props.web(action, { tab, ...args }).catch((error) => {
      if (tab === props.tab.id && url === props.tab.url) setChrome("error", bridgeError(error))
    })
  }
  const secure = () =>
    !props.tab.loadError && !props.tab.loading && chrome.draft === props.tab.url && /^https:/i.test(props.tab.url)

  return (
    <div class="visual-pane__web" data-component="web-chrome" aria-busy={Boolean(props.tab.loading)}>
      <div class="visual-pane__web-row">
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
        <label class="visual-pane__address" data-readonly={props.locked ? "true" : undefined}>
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
            onInput={(event) => setChrome({ draft: event.currentTarget.value, error: undefined })}
            onKeyDown={(event) => {
              if (event.key === "Escape") return setChrome({ draft: display(), error: undefined })
              if (event.key !== "Enter" || event.isComposing) return
              event.preventDefault()
              const url = chrome.draft.trim()
              if (url) send("navigate", { url })
            }}
          />
        </label>
        <Show when={props.tab.saveable !== undefined && props.tab.url && props.tab.url !== "about:blank"}>
          <button
            type="button"
            class="visual-pane__icon-button"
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
          </button>
        </Show>
        <Show when={props.onFind}>
          <button
            type="button"
            class="visual-pane__icon-button"
            data-browser-find=""
            aria-label={props.t?.("visual.control.find") ?? "Find in page"}
            title={props.t?.("visual.control.find") ?? "Find in page"}
            aria-expanded={Boolean(props.finding)}
            aria-keyshortcuts="Control+F Meta+F"
            disabled={props.locked || !props.tab.loaded || !display() || !!props.tab.loading || !!props.tab.loadError}
            onClick={() => props.onFind?.()}
          >
            <IconSearch size={16} />
          </button>
        </Show>
        <Show when={zoomable()}>
          <DropdownMenu placement="bottom-end" gutter={6}>
            <DropdownMenu.Trigger
              class="visual-pane__button visual-pane__zoom"
              aria-label={(props.t?.("visual.control.zoom") ?? "Page zoom") + " " + props.tab.zoom + "%"}
              title={props.t?.("visual.control.zoom") ?? "Page zoom"}
            >
              {props.tab.zoom}%
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content>
                <DropdownMenu.Item
                  disabled={props.tab.zoom! >= 200}
                  closeOnSelect={false}
                  onSelect={() => send("zoom", { direction: "in" })}
                >
                  <DropdownMenu.ItemLabel>{props.t?.("visual.control.zoomIn") ?? "Zoom in"}</DropdownMenu.ItemLabel>
                  <span aria-hidden="true">+</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  disabled={props.tab.zoom! <= 50}
                  closeOnSelect={false}
                  onSelect={() => send("zoom", { direction: "out" })}
                >
                  <DropdownMenu.ItemLabel>{props.t?.("visual.control.zoomOut") ?? "Zoom out"}</DropdownMenu.ItemLabel>
                  <span aria-hidden="true">−</span>
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item
                  disabled={props.tab.zoom === 100}
                  onSelect={() => send("zoom", { direction: "reset" })}
                >
                  <DropdownMenu.ItemLabel>
                    {props.t?.("visual.control.actualSize") ?? "Actual size"}
                  </DropdownMenu.ItemLabel>
                  <span aria-hidden="true">100%</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu>
        </Show>
        <Show when={props.tab.signedIn}>
          <span class="visual-pane__badge">Signed in</span>
        </Show>
      </div>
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
