import { createEffect, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { IconEdit, IconMessageSquare } from "@/atlas/shared/Icon"
import { showToast } from "@synsci/ui/toast"
import "./SelectionTools.css"

type Excerpt = {
  text: string
  range: Range
  page?: HTMLElement
  pane: HTMLElement
  x: number
  y: number
  below: boolean
}

function element(node: Node) {
  return node instanceof HTMLElement ? node : node.parentElement
}

function position(range: Range) {
  const rect = range.getBoundingClientRect()
  if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > window.innerHeight) return
  const below = rect.top < 52
  const x = Math.max(100, Math.min(window.innerWidth - 100, rect.left + rect.width / 2))
  const y = below ? Math.min(window.innerHeight - 48, rect.bottom + 7) : rect.top - 7
  return { x, y, below }
}

export function excerpt(area: string, selection: Selection | null): Excerpt | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const start = element(range.startContainer)
  const end = element(range.endContainer)
  const pane = start?.closest<HTMLElement>(area)
  if (!start || !end || !pane || !pane.contains(end)) return
  const ignore =
    "input, textarea, select, button, [contenteditable=true]:not(.cm-content), [aria-hidden=true], [hidden], .xterm, .selection-tools"
  if (start.closest(ignore) || end.closest(ignore)) return
  const anchor = position(range)
  if (!anchor) return
  const pdf = start.closest<HTMLElement>(".pdf-viewer-page")
  const last = end.closest<HTMLElement>(".pdf-viewer-page")
  const file = start.closest<HTMLElement>("[data-quote-source]")?.dataset.quoteSource
  const page = pdf && pdf === last && pdf.closest("[data-annotations]") ? pdf : undefined
  const where = pdf ? "p. " + pdf.dataset.page + (last && last !== pdf ? "–" + last.dataset.page : "") : ""
  const label = [file, where].filter(Boolean).join(", ")
  const text = selection.toString().trim()
  if (!text) return
  return { text: label ? label + "\n" + text : text, range: range.cloneRange(), pane, page, ...anchor }
}

export function SelectionTools(props: { area: string; owner: string; ask: (text: string) => boolean }) {
  const [state, set] = createStore<{ picked?: Excerpt }>({})
  const clear = () => set("picked", undefined)
  createEffect(on(() => props.owner, clear))
  // Images, new lines of streamed text and font changes can move a range
  // without a selectionchange. Only observe layout while the tools are open.
  createEffect(
    on(
      () => state.picked?.range,
      (range) => {
        const pane = state.picked?.pane
        if (!range || !pane) return
        const refresh = () => {
          if (state.picked?.range !== range) return
          if (!pane.isConnected || !pane.contains(range.commonAncestorContainer)) return clear()
          const anchor = position(range)
          if (!anchor) return clear()
          set("picked", anchor)
        }
        const sizes = typeof ResizeObserver !== "undefined" ? new ResizeObserver(refresh) : undefined
        for (
          let node = element(range.commonAncestorContainer);
          node && pane.contains(node);
          node = node.parentElement
        ) {
          sizes?.observe(node)
        }
        const shifts = window.PerformanceObserver?.supportedEntryTypes?.includes("layout-shift")
          ? new PerformanceObserver(refresh)
          : undefined
        shifts?.observe({ type: "layout-shift" })
        pane.addEventListener("load", refresh, true)
        window.addEventListener("resize", refresh)
        onCleanup(() => {
          sizes?.disconnect()
          shifts?.disconnect()
          pane.removeEventListener("load", refresh, true)
          window.removeEventListener("resize", refresh)
        })
      },
    ),
  )
  onMount(() => {
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!document.activeElement?.closest(".selection-tools"))
          set("picked", excerpt(props.area, document.getSelection()))
      })
    }
    const dismiss = () => {
      cancelAnimationFrame(frame)
      clear()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !state.picked) return
      event.preventDefault()
      event.stopPropagation()
      dismiss()
    }
    document.addEventListener("selectionchange", update)
    document.addEventListener("keydown", key, true)
    document.addEventListener("scroll", dismiss, true)
    onCleanup(() => {
      cancelAnimationFrame(frame)
      document.removeEventListener("selectionchange", update)
      document.removeEventListener("keydown", key, true)
      document.removeEventListener("scroll", dismiss, true)
    })
  })
  function use(pick: Excerpt, note = false) {
    clear()
    if (!pick.pane.isConnected || !pick.pane.contains(pick.range.startContainer) || !pick.range.getClientRects().length)
      return
    if (note && pick.page) {
      pick.page.dispatchEvent(new CustomEvent("openscience:annotate", { bubbles: true, detail: pick.range }))
    } else if (pick.text.length > 16000) {
      return showToast({
        title: "Select a shorter passage",
        description: "Quotes can contain up to 16,000 characters.",
      })
    } else if (!props.ask(pick.text)) {
      return showToast({ title: "Return to the chat composer before adding a quote." })
    }
    document.getSelection()?.removeAllRanges()
  }
  return (
    <Show keyed when={state.picked}>
      {(pick) => (
        <Portal mount={pick.pane.closest<HTMLElement>(".session-right-pane") ?? document.body}>
          <div
            class="selection-tools"
            role="group"
            aria-label="Selected text"
            style={{
              left: pick.x + "px",
              top: pick.y + "px",
              transform: pick.below ? "translateX(-50%)" : "translate(-50%, -100%)",
            }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <button type="button" onClick={() => use(pick)}>
              <IconMessageSquare size={15} />
              Ask OpenScience
            </button>
            <Show when={pick.page}>
              <button
                type="button"
                aria-label="Highlight and add note"
                title="Highlight and add note"
                onClick={() => use(pick, true)}
              >
                <IconEdit size={16} />
              </button>
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  )
}
