import { createEffect, on, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import {
  IconChevronLeft,
  IconChevronRight,
  IconRefresh,
  IconShield,
  IconStar,
  IconStarFilled,
} from "@/atlas/shared/Icon"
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
  saved?: boolean
  savedPersistent?: boolean
  web: (action: WebAction, args: Record<string, unknown>) => Promise<unknown>
  /** The person just opened this tab: put the cursor in the address bar. */
  focus?: boolean
  onFocused?: () => void
}): JSX.Element {
  let address: HTMLInputElement | undefined
  createEffect(() => {
    if (!props.focus || props.locked) return
    queueMicrotask(() => {
      address?.focus()
      props.onFocused?.()
    })
  })
  const [chrome, setChrome] = createStore<{ draft: string; error?: string }>({ draft: props.tab.url })
  createEffect(
    // A new page, another tab, or the agent taking or leaving the wheel: the bar starts from the tab's address.
    on(
      [() => props.tab.id, () => props.tab.url, () => props.locked],
      () => setChrome({ draft: props.tab.url, error: undefined }),
      { defer: true },
    ),
  )

  const send = (action: WebAction, args: Record<string, unknown> = {}) => {
    if (props.locked) return
    if (action === "back" && !props.tab.canGoBack) return
    if (action === "forward" && !props.tab.canGoForward) return
    setChrome("error", undefined)
    const tab = props.tab.id
    const url = props.tab.url
    props.web(action, { tab, ...args }).catch((error) => {
      if (tab === props.tab.id && url === props.tab.url) setChrome("error", bridgeError(error))
    })
  }
  const secure = () => chrome.draft === props.tab.url && /^https:/i.test(props.tab.url)

  return (
    <div class="visual-pane__web" data-component="web-chrome">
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
          disabled={props.locked}
          onClick={() => send("reload")}
        >
          <IconRefresh size={16} strokeWidth={1.5} />
        </button>
        <label class="visual-pane__address" data-readonly={props.locked ? "true" : undefined}>
          <Show when={secure()}>
            <span class="visual-pane__lock" role="img" aria-label="Secure connection" title="Secure connection (https)">
              <IconShield size={12} />
            </span>
          </Show>
          <input
            ref={address}
            type="text"
            aria-label="Address"
            placeholder="Search Google or enter a URL"
            autoCapitalize="off"
            onFocus={(event) => event.currentTarget.select()}
            spellcheck={false}
            autocomplete="off"
            readOnly={props.locked}
            value={props.locked ? props.tab.url : chrome.draft}
            title={props.locked ? "The agent is using this tab" : undefined}
            onInput={(event) => setChrome({ draft: event.currentTarget.value, error: undefined })}
            onKeyDown={(event) => {
              if (event.key === "Escape") return setChrome({ draft: props.tab.url, error: undefined })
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
            disabled={props.locked || chrome.draft !== props.tab.url || (!props.tab.saveable && !props.saved)}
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
        <Show when={props.tab.signedIn}>
          <span class="visual-pane__badge">Signed in</span>
        </Show>
      </div>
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
