import { createSignal } from "solid-js"
import type { ContextTab } from "./store/ui"

interface Request {
  project: string
  session: string
  context: ContextTab
}

// The panel is lazy. A click can arrive before either the panel or its first field mounts.
// Automatic reveals from an agent must never take focus from the composer.
export const [workFocus, requestWorkFocus] = createSignal<Request>()

export function focusWorkTab(pane: HTMLElement, context: ContextTab) {
  const selector =
    context === "visual"
      ? '[data-component="visual-context"]:not([hidden]) [data-browser-address]'
      : context === "sidechat"
        ? "[data-side-chat-input]"
        : undefined
  const focusField = () => {
    if (!selector) return false
    const input = pane.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
    if (!input || input.disabled || input.readOnly) return false
    input.focus({ preventScroll: true })
    if (context === "visual") input.select()
    return document.activeElement === input
  }
  if (focusField()) return
  const active = pane.querySelector<HTMLElement>('[data-work-tab][aria-selected="true"]')
  active?.focus({ preventScroll: true })
  if (!selector || !active) return
  // Loading a browser or checking a side chat's owner can defer the field. Cancel
  // immediately if the user has already moved on to another control.
  const observer = new MutationObserver(() => {
    if (document.activeElement !== active || active.getAttribute("aria-selected") !== "true" || focusField()) stop()
  })
  const timeout = setTimeout(stop, 5000)
  function stop() {
    observer.disconnect()
    clearTimeout(timeout)
    active?.removeEventListener("blur", stop)
  }
  active.addEventListener("blur", stop)
  observer.observe(pane, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["hidden", "disabled", "readonly"],
  })
}
