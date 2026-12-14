import { createMemo, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { showToast } from "@synsci/ui/toast"

type Box = { left: number; top: number; width: number; height: number }
type Highlight = { page: number; text: string; note: string; boxes: Box[] }

function load(key: string): Highlight[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(value)) return []
    return value.filter(
      (item): item is Highlight =>
        Number.isInteger(item?.page) &&
        typeof item.text === "string" &&
        typeof item.note === "string" &&
        Array.isArray(item.boxes) &&
        item.boxes.length > 0 &&
        item.boxes.every((box: Box) => box && [box.left, box.top, box.width, box.height].every(Number.isFinite)),
    )
  } catch {
    return []
  }
}

export function PdfNotes(props: { host: HTMLElement; storage: string; rendered: number; generation: number }) {
  const key = "openscience.pdf-notes.v1:" + props.storage
  const [state, set] = createStore<{ items: Highlight[]; draft?: Highlight; index?: number; note: string }>({
    items: load(key),
    note: "",
  })
  const change = (items: Highlight[]) => {
    try {
      localStorage.setItem(key, JSON.stringify(items))
    } catch {
      showToast({ title: "Couldn’t save highlights on this device" })
      return
    }
    set({ items, draft: undefined })
  }
  const edit = (draft: Highlight, index?: number) => set({ draft, index, note: draft.note })
  onMount(() => {
    const select = (event: Event) => {
      if (!(event instanceof CustomEvent) || !(event.detail instanceof Range) || !(event.target instanceof HTMLElement))
        return
      const range = event.detail
      const paper = event.target.querySelector(".pdf-viewer-sheet")
      if (!paper?.contains(range.commonAncestorContainer)) return
      const rect = paper.getBoundingClientRect()
      const boxes = Array.from(range.getClientRects())
        .filter((box) => box.width > 0 && box.height > 0)
        .map((box) => ({
          left: (100 * (box.left - rect.left)) / rect.width,
          top: (100 * (box.top - rect.top)) / rect.height,
          width: (100 * box.width) / rect.width,
          height: (100 * box.height) / rect.height,
        }))
      if (!boxes.length || boxes.length > 500 || range.toString().length > 16000)
        return showToast({ title: "Select a shorter passage on this page" })
      edit({ text: range.toString(), page: Number(event.target.dataset.page), note: "", boxes })
    }
    props.host.addEventListener("openscience:annotate", select)
    onCleanup(() => props.host.removeEventListener("openscience:annotate", select))
  })
  const sheet = (page: number) => {
    if (!props.generation || page > props.rendered) return
    return props.host.querySelector<HTMLElement>('[data-page="' + page + '"] .pdf-viewer-sheet')
  }
  // Highlights on the same line can share their text position, but each
  // note needs a separate target. Reserve room below for the remaining pins.
  const pins = createMemo(() => {
    const pages = new Map<number, number[]>()
    const positions = new Map<number, { top: string; right: string }>()
    const top = (index: number) => state.items[index].boxes[0].top
    state.items.forEach((item, index) => {
      const group = pages.get(item.page)
      if (group) group.push(index)
      else pages.set(item.page, [index])
    })
    for (const [page, indices] of pages) {
      const canvas = sheet(page)?.querySelector("canvas")
      if (!canvas) continue
      const height = parseFloat(canvas.style.height) || canvas.clientHeight
      const step = 22
      const rows = Math.max(1, Math.floor(height / step))
      indices.sort((a, b) => top(a) - top(b))
      let next = 0
      indices.forEach((index, order) => {
        const row = order % rows
        const column = Math.floor(order / rows)
        const remaining = Math.min(rows - row, indices.length - order)
        const desired = Math.min((top(index) / 100) * height, height - remaining * step)
        const y = Math.max(row === 0 ? 0 : next, desired)
        positions.set(index, { top: y + "px", right: 2 + column * step + "px" })
        next = y + step
      })
    }
    return positions
  })
  return (
    <>
      <For each={state.items}>
        {(item, index) => (
          <Show keyed when={sheet(item.page)}>
            {(node) => (
              <Portal mount={node}>
                <For each={item.boxes}>
                  {(box) => (
                    <span
                      class="pdf-mark"
                      style={{
                        left: box.left + "%",
                        top: box.top + "%",
                        width: box.width + "%",
                        height: box.height + "%",
                      }}
                    />
                  )}
                </For>
                <button
                  class="pdf-note-pin"
                  type="button"
                  aria-label={`Edit highlight on page ${item.page}, note ${index() + 1}`}
                  title={item.note || item.text}
                  style={pins().get(index())}
                  onClick={() => edit(item, index())}
                >
                  {index() + 1}
                </button>
              </Portal>
            )}
          </Show>
        )}
      </For>
      <Show keyed when={state.draft}>
        {(draft) => (
          <div
            class="pdf-note-editor"
            role="group"
            aria-label="Highlight note"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation()
                set("draft", undefined)
              }
            }}
          >
            <span>Page {draft.page} · Local note</span>
            <blockquote>{draft.text}</blockquote>
            <textarea
              maxLength={3000}
              aria-label="Note"
              placeholder="Add a note (optional)"
              value={state.note}
              onInput={(event) => set("note", event.currentTarget.value)}
              ref={(el) => queueMicrotask(() => el.focus({ preventScroll: true }))}
            />
            <div>
              <Show when={state.index !== undefined}>
                <button type="button" onClick={() => change(state.items.filter((_, i) => i !== state.index))}>
                  Remove
                </button>
              </Show>
              <button type="button" onClick={() => set("draft", undefined)}>
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const items = state.items.slice()
                  items[state.index ?? items.length] = { ...draft, note: state.note.trim() }
                  change(items)
                }}
              >
                Save highlight
              </button>
            </div>
          </div>
        )}
      </Show>
    </>
  )
}
