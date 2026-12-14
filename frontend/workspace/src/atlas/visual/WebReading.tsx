import { createSignal, For, onMount, Show } from "solid-js"
import type { VisualState } from "./bridge"
import "./WebReading.css"

type Reading = NonNullable<VisualState["reading"]>

// Holds at most two bounded, plain-text excerpts. They are deliberately
// ephemeral: neither page content nor the pair belongs in session history.
export function createReading() {
  const [pages, setPages] = createSignal<Reading[]>([])
  const open = () => pages().length === 2 || pages()[0]?.kind === "reader"
  const clear = () => setPages([])
  const update = (state: VisualState, active: boolean, page?: Reading) => {
    const web = state.web
    const tab = web.tabs.find((item) => item.id === web.active)
    if (
      !active ||
      state.control !== "person" ||
      state.busy ||
      state.shownElsewhere ||
      state.view !== "web" ||
      web.handover ||
      web.waiting ||
      !tab ||
      tab.signedIn ||
      pages().some((page) => !web.tabs.some((item) => item.id === page.tab && !item.signedIn))
    ) {
      clear()
      return
    }
    const source = pages().at(-1)
    const ready = tab.loaded && !tab.loading && !tab.loadError
    if ((open() || source?.kind === "notice") && (!ready || source?.tab !== tab.id || source.url !== tab.url)) clear()

    if (!page || !page.text || !ready || page.tab !== tab.id || page.url !== tab.url) return
    const first = pages()[0]
    if (page.kind === "compare" && first?.kind === "compare" && first.url !== page.url) {
      setPages([first, page])
    } else setPages([page])
  }
  return { pages, open, clear, update }
}

export function WebReading(props: { pages: Reading[]; close: () => void }) {
  const [size, setSize] = createSignal(17)
  const title = () => (props.pages.length === 2 ? "Compare selections" : "Reader view")
  let section!: HTMLElement
  onMount(() => queueMicrotask(() => section.isConnected && section.focus({ preventScroll: true })))
  return (
    <section
      class="web-reading"
      aria-label={title()}
      tabIndex={-1}
      ref={section}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        props.close()
      }}
    >
      <header>
        <strong>{title()}</strong>
        <button
          type="button"
          class="visual-pane__button"
          disabled={size() <= 13}
          aria-label="Decrease text size"
          onClick={() => setSize((n) => n - 2)}
        >
          A−
        </button>
        <button
          type="button"
          class="visual-pane__button"
          disabled={size() >= 25}
          aria-label="Increase text size"
          onClick={() => setSize((n) => n + 2)}
        >
          A+
        </button>
        <button type="button" class="visual-pane__button" onClick={props.close}>
          Back to page
        </button>
      </header>
      <div class="web-reading__pages" style={{ "font-size": size() + "px" }}>
        <For each={props.pages}>
          {(page) => (
            <article tabIndex={0} aria-label={page.title || page.url} data-quote-source={page.url}>
              <div>
                <bdi>{page.url}</bdi>
                <Show when={page.title}>
                  <h2 dir="auto">{page.title}</h2>
                </Show>
                <p dir="auto">{page.text}</p>
                <Show when={page.truncated}>
                  <small>Long article shortened. Return to the page to continue.</small>
                </Show>
              </div>
            </article>
          )}
        </For>
      </div>
    </section>
  )
}
