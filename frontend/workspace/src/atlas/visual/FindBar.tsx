import { createSignal, onCleanup, Show } from "solid-js"
import { IconChevronLeft, IconChevronRight, IconX } from "@/atlas/shared/Icon"
import type { PaneKey } from "./VisualPane"
import type { VisualBridge, VisualState } from "./bridge"

export function FindBar(props: {
  t: (key: PaneKey) => string
  ref: (input: HTMLInputElement) => void
  session: string
  tab: string
  bridge: VisualBridge
  count?: VisualState["find"]
  clear: () => void
  close: () => void
}) {
  // Capture the owner of this transient input. A project switch can change the props before disposal.
  const session = props.session
  const tab = props.tab
  const [query, setQuery] = createSignal("")
  const [failed, setFailed] = createSignal(false)
  const find = (text: string, direction?: "previous" | "next") => {
    if (!direction && query() === text) return
    if (!direction) props.clear()
    setQuery(text)
    setFailed(false)
    void props.bridge.web(session, "find", { tab, text, ...(direction ? { direction } : {}) }).catch(() => {
      if (query() === text) setFailed(true)
    })
  }
  const next = (reverse = false) => {
    if (query()) find(query(), reverse ? "previous" : "next")
  }
  onCleanup(() => {
    void props.bridge.web(session, "stop_find", { tab }).catch(() => undefined)
  })
  return (
    <div class="visual-pane__find" role="search" aria-label={props.t("visual.control.find")}>
      <label data-focus-frame="">
        <input
          ref={props.ref}
          type="text"
          placeholder={props.t("visual.control.find")}
          aria-label={props.t("visual.control.find")}
          maxLength={2048}
          spellcheck={false}
          autocomplete="off"
          autoCapitalize="off"
          onCompositionEnd={(event) => find(event.currentTarget.value)}
          onInput={(event) => {
            if (!event.isComposing) find(event.currentTarget.value)
          }}
          onKeyDown={(event) => {
            if (event.isComposing || (event.key !== "Escape" && event.key !== "Enter")) return
            event.preventDefault()
            event.stopPropagation()
            if (event.key === "Escape") return props.close()
            next(event.shiftKey)
          }}
        />
        <span role="status">
          <Show when={query()}>
            {failed()
              ? props.t("visual.control.unavailable")
              : props.count
                ? props.count.matches === 0 && props.count.final
                  ? props.t("visual.control.noMatch")
                  : [props.count.active, props.count.matches].join(" / ")
                : "…"}
          </Show>
        </span>
      </label>
      <button
        type="button"
        class="visual-pane__icon-button"
        aria-label={props.t("visual.control.previous")}
        disabled={!query()}
        onClick={() => next(true)}
      >
        <IconChevronLeft size={16} />
      </button>
      <button
        type="button"
        class="visual-pane__icon-button"
        aria-label={props.t("visual.control.next")}
        disabled={!query()}
        onClick={() => next()}
      >
        <IconChevronRight size={16} />
      </button>
      <button
        type="button"
        class="visual-pane__icon-button"
        aria-label={props.t("visual.control.closeFind")}
        onClick={() => props.close()}
      >
        <IconX size={16} />
      </button>
    </div>
  )
}
