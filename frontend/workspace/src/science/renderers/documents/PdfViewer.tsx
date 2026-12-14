import { Show, onCleanup, onMount } from "solid-js"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { Icon } from "@synsci/ui/icon"
import { showToast } from "@synsci/ui/toast"
import { downloadBlob } from "@/artifacts/bytes"
import { ViewerControls } from "@/atlas/file-chrome"
import { createStore } from "solid-js/store"
import type { ArtifactRenderProps } from "../registry"
import { ensurePdfWorker } from "./pdfjs-worker"
import { PdfNotes } from "./PdfNotes"
import "./PdfViewer.css"

/**
 * `pdf` renderer — rasterizes PDF pages to <canvas> with pdfjs-dist.
 *
 * The document and worker remain lazy-loaded. Page canvases are rerendered at
 * the requested scale, and fit-width mode observes the actual preview viewport
 * so a PDF follows the resizable inspector rather than the browser window.
 */

interface PdfData {
  url?: string
  bytes?: ArrayBuffer | Uint8Array
  base64?: string
  scale: number
  maxPages: number
}

type Zoom = "fit" | number

interface PdfViewState {
  error?: string
  status: string
  pages?: { total: number; shown: number; rendered: number }
  zoom: Zoom
  currentPage: number
  rendering: boolean
  fitScale: number
  generation: number
  fingerprint?: string
  thumbnails: boolean
}

const ZOOM_LEVELS = [0.35, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5]

function decodeBase64(input: string): Uint8Array {
  const comma = input.indexOf(",")
  const raw = input.startsWith("data:") && comma !== -1 ? input.slice(comma + 1) : input
  const bin = atob(raw.trim())
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function normalize(data: unknown): PdfData {
  const base: Pick<PdfData, "scale" | "maxPages"> = { scale: 1.35, maxPages: 12 }
  if (typeof data === "string") {
    if (data.startsWith("data:")) return { ...base, bytes: decodeBase64(data) }
    return { ...base, url: data }
  }
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>
    const scale = typeof d.scale === "number" && d.scale > 0 ? d.scale : base.scale
    const maxPages = typeof d.maxPages === "number" && d.maxPages >= 1 ? Math.floor(d.maxPages) : base.maxPages
    if (typeof d.url === "string") return { url: d.url, scale, maxPages }
    if (d.bytes instanceof Uint8Array || d.bytes instanceof ArrayBuffer) return { bytes: d.bytes, scale, maxPages }
    if (d.data instanceof Uint8Array || d.data instanceof ArrayBuffer)
      return { bytes: d.data as ArrayBuffer | Uint8Array, scale, maxPages }
    if (typeof d.base64 === "string") return { base64: d.base64, scale, maxPages }
  }
  return { ...base }
}

interface PdfViewport {
  width: number
  height: number
}
interface PdfPage {
  streamTextContent(): ReadableStream
  getViewport(opts: { scale: number }): PdfViewport
  render(opts: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewport }): {
    promise: Promise<void>
    cancel(): void
  }
}
interface PdfDoc {
  fingerprints: string[]
  numPages: number
  getPage(n: number): Promise<PdfPage>
  getData(): Promise<Uint8Array<ArrayBuffer>>
}
interface PdfLoadingTask {
  promise: Promise<PdfDoc>
  destroy(): Promise<void>
}
interface PdfLib {
  TextLayer: new (args: { viewport: PdfViewport; container: HTMLElement; textContentSource: ReadableStream }) => {
    render(): Promise<void>
    update(opts: { viewport: PdfViewport }): void
    cancel(): void
  }
  getDocument(src: Record<string, unknown>): PdfLoadingTask
  GlobalWorkerOptions: { workerSrc: string }
}

export function PdfViewer(props: ArtifactRenderProps & { noteScope?: string }) {
  let shell!: HTMLElement
  let viewport!: HTMLDivElement
  let host!: HTMLDivElement
  let thumbHost!: HTMLElement
  const cfg = normalize(props.data)
  const hasSource = Boolean(cfg.url || cfg.bytes || cfg.base64)
  const [view, setView] = createStore<PdfViewState>({
    status: hasSource ? "Loading PDF…" : "",
    zoom: "fit",
    currentPage: 1,
    rendering: false,
    fitScale: 1,
    generation: 0,
    thumbnails: false,
  })

  let requestRender = () => {}
  let goToPage = (_page: number) => {}

  let doc: PdfDoc | undefined
  const zoom = () => (view.zoom === "fit" ? view.fitScale : view.zoom)
  const zoomLabel = () => Math.round(zoom() * 100) + "%"
  const setZoom = (value?: Zoom) => {
    if (value === undefined || value === view.zoom) return
    setView("zoom", value)
    requestRender()
  }
  const step = (direction: -1 | 1) =>
    direction > 0
      ? ZOOM_LEVELS.find((level) => level > zoom() + 0.01)
      : ZOOM_LEVELS.findLast((level) => level < zoom() - 0.01)
  const enterPage = (input: HTMLInputElement) => {
    const page = input.valueAsNumber
    if (Number.isInteger(page)) goToPage(page)
    input.value = String(view.currentPage)
  }
  const download = async () => {
    if (!doc) return
    const data = await doc.getData().catch(() => undefined)
    if (!doc) return
    if (!data) return showToast({ title: "Couldn’t download this PDF" })
    downloadBlob("document.pdf", new Blob([data], { type: "application/pdf" }))
  }

  onMount(() => {
    let loadingTask: PdfLoadingTask | undefined
    let library: PdfLib
    let disposed = false
    let renderVersion = 0
    let renderFrame = 0
    let scrollFrame = 0
    let lastWidth = 0
    const layers = new Map<number, { node: HTMLDivElement; text: InstanceType<PdfLib["TextLayer"]> }>()
    let pageNodes: HTMLElement[] = []
    let thumbNodes: HTMLButtonElement[] = []
    let tasks: Array<{ cancel(): void }> = []

    const cancelTasks = () => {
      for (const task of tasks) {
        try {
          task.cancel()
        } catch {
          // A task may already be complete.
        }
      }
      tasks = []
    }

    const dispose = () => {
      cancelTasks()
      try {
        void loadingTask?.destroy?.().catch?.(() => {
          // Ignore teardown races from pdfjs.
        })
      } catch {
        // Cleanup must never throw into Solid's owner disposal.
      }
    }

    const renderPages = async (version: number) => {
      if (!doc || disposed || !host) return
      cancelTasks()
      setView({ rendering: true, error: undefined })
      const total = doc.numPages
      const shown = Math.min(total, cfg.maxPages)
      const source = doc
      // Lay out the preview before rasterizing. Jumps and scroll restoration
      // can then target a later sheet even while earlier pages are drawing.
      const pages = await Promise.all(Array.from({ length: shown }, (_, index) => source.getPage(index + 1)))
      if (disposed || version !== renderVersion) return
      if (!viewport.clientWidth) {
        setView("rendering", false)
        return
      }
      const anchor = pageNodes[view.currentPage - 1]
      const style = getComputedStyle(viewport)
      const padding = parseFloat(style.paddingTop)
      const offset = anchor
        ? Math.max(0, viewport.scrollTop + padding - anchor.offsetTop) / Math.max(1, anchor.offsetHeight)
        : 0
      const available = Math.max(
        1,
        viewport.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      )
      const thumbWidth = thumbHost.clientWidth - 18
      const dpr = window.devicePixelRatio || 1
      cancelAnimationFrame(scrollFrame)
      host.replaceChildren()
      thumbHost.replaceChildren()
      pageNodes = []
      thumbNodes = []
      setView({ pages: { total, shown, rendered: 0 }, generation: version })

      const layouts = pages.map((page, index) => {
        const n = index + 1
        const natural = page.getViewport({ scale: 1 })
        const fitScale = Math.min(2.5, available / Math.max(1, natural.width))
        const scale = view.zoom === "fit" ? fitScale : (view.zoom as number)
        const size = page.getViewport({ scale })

        const frame = document.createElement("section")
        frame.className = "pdf-viewer-page"
        frame.dataset.page = String(n)
        frame.dataset.fitScale = String(fitScale)
        frame.setAttribute("role", "group")
        frame.setAttribute("aria-label", `Page ${n} of ${total}`)

        const canvas = document.createElement("canvas")
        canvas.width = Math.max(1, Math.floor(size.width * dpr))
        canvas.height = Math.max(1, Math.floor(size.height * dpr))
        canvas.style.width = `${Math.floor(size.width)}px`
        canvas.style.height = `${Math.floor(size.height)}px`
        canvas.setAttribute("aria-label", `Rendered PDF page ${n}`)

        const sheet = document.createElement("div")
        sheet.className = "pdf-viewer-sheet"
        const layer = layers.get(index)?.node ?? document.createElement("div")
        layer.className = "pdf-viewer-text"
        layer.style.setProperty("--total-scale-factor", String(scale))
        sheet.append(canvas, layer)
        frame.append(sheet)
        host.appendChild(frame)
        pageNodes.push(frame)

        if (view.thumbnails) {
          const thumb = document.createElement("button")
          thumb.type = "button"
          thumb.className = "pdf-viewer-thumbnail"
          thumb.dataset.page = String(n)
          thumb.setAttribute("aria-label", `Go to page ${n}`)
          thumb.addEventListener("click", () => goToPage(n))

          const thumbScale = Math.min(0.28, Math.max(1, thumbWidth) / Math.max(1, natural.width))
          const thumbSize = page.getViewport({ scale: thumbScale })
          const thumbCanvas = document.createElement("canvas")
          thumbCanvas.width = Math.max(1, Math.floor(thumbSize.width * dpr))
          thumbCanvas.height = Math.max(1, Math.floor(thumbSize.height * dpr))
          thumbCanvas.style.width = `${Math.floor(thumbSize.width)}px`
          thumbCanvas.style.height = `${Math.floor(thumbSize.height)}px`

          const thumbLabel = document.createElement("span")
          thumbLabel.textContent = String(n)
          thumb.append(thumbCanvas, thumbLabel)
          thumbHost.appendChild(thumb)
          thumbNodes.push(thumb)

          return { page, size, canvas, layer, thumb: { canvas: thumbCanvas, size: thumbSize } }
        }
        return { page, size, canvas, layer }
      })

      place(view.currentPage, offset)
      if (view.zoom === "fit") viewport.scrollLeft = 0
      for (const [index, layout] of layouts.entries()) {
        if (disposed || version !== renderVersion) return
        const { page, size, canvas, layer } = layout
        let thumbTask: { promise: Promise<void>; cancel(): void } | undefined
        if (layout.thumb) {
          const thumbContext = layout.thumb.canvas.getContext("2d")
          if (thumbContext) {
            if (dpr !== 1) thumbContext.scale(dpr, dpr)
            thumbTask = page.render({ canvasContext: thumbContext, viewport: layout.thumb.size })
            tasks.push(thumbTask)
          }
        }

        const context = canvas.getContext("2d")
        if (!context) throw new Error("The page canvas is unavailable.")
        if (dpr !== 1) context.scale(dpr, dpr)
        const task = page.render({ canvasContext: context, viewport: size })
        tasks.push(task)
        // A resize changes glyph measurements, but the text on each page stays the same.
        const typeset = async () => {
          const cached = layers.get(index)
          if (cached) return cached.text.update({ viewport: size })
          const text = new library.TextLayer({
            container: layer,
            viewport: size,
            textContentSource: page.streamTextContent(),
          })
          tasks.push(text)
          await text.render()
          if (!disposed && version === renderVersion) layers.set(index, { node: layer, text })
        }
        await Promise.all([
          task.promise,
          thumbTask?.promise,
          typeset().catch(() => {
            if (disposed || version !== renderVersion) return
            layers.delete(index)
            layer.remove()
          }),
        ])
        if (disposed || version !== renderVersion) return
        tasks = []
        setView("pages", { total, shown, rendered: index + 1 })
      }
      setView("rendering", false)
    }

    requestRender = () => {
      if (disposed) return
      cancelAnimationFrame(renderFrame)
      renderFrame = requestAnimationFrame(() => {
        if (!viewport.clientWidth) return
        const version = ++renderVersion
        void renderPages(version).catch((error: unknown) => {
          if (disposed || version !== renderVersion) return
          setView({ rendering: false, error: error instanceof Error ? error.message : String(error) })
        })
      })
    }

    const setCurrentPage = (page: number) => {
      setView({ currentPage: page, fitScale: Number(pageNodes[page - 1]?.dataset.fitScale ?? 1) })
      for (const [index, node] of thumbNodes.entries()) {
        if (index + 1 === page) node.setAttribute("aria-current", "page")
        else node.removeAttribute("aria-current")
      }
      const thumb = thumbNodes[page - 1]
      if (!thumb || !thumbHost) return
      if (thumb.offsetTop < thumbHost.scrollTop) thumbHost.scrollTop = thumb.offsetTop
      else if (thumb.offsetTop + thumb.offsetHeight > thumbHost.scrollTop + thumbHost.clientHeight)
        thumbHost.scrollTop = thumb.offsetTop + thumb.offsetHeight - thumbHost.clientHeight
    }

    const place = (page: number, offset = 0) => {
      const count = view.pages?.shown ?? 1
      const next = Math.max(1, Math.min(count, page))
      const target = pageNodes[next - 1]
      setCurrentPage(next)
      if (!target) return
      const padding = parseFloat(getComputedStyle(viewport).paddingTop)
      viewport.scrollTop = Math.max(0, target.offsetTop - padding + target.offsetHeight * offset)
    }
    goToPage = place

    const onScroll = () => {
      cancelAnimationFrame(scrollFrame)
      scrollFrame = requestAnimationFrame(() => {
        const top = viewport.scrollTop
        const end = top + viewport.clientHeight
        const active = pageNodes[view.currentPage - 1]
        // A short final page may share the viewport with its predecessor.
        // Keep an explicitly selected page while it is wholly visible.
        if (active && active.offsetTop >= top - 1 && active.offsetTop + active.offsetHeight <= end + 1) return
        const last = end >= viewport.scrollHeight - 1
        const current = last
          ? pageNodes.length
          : pageNodes.findIndex((node) => node.offsetTop + node.offsetHeight > top + 24) + 1
        if (current > 0 && current !== view.currentPage) setCurrentPage(current)
      })
    }
    viewport.addEventListener("scroll", onScroll, { passive: true })

    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(([entry]) => {
            const width = Math.floor(entry?.contentRect.width ?? 0)
            if (width === lastWidth) return
            const revealed = !lastWidth && width > 0
            lastWidth = width
            if (width && (revealed || view.zoom === "fit" || view.thumbnails)) requestRender()
          })
    observer?.observe(shell)

    if (hasSource) {
      ;(async () => {
        try {
          const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as PdfLib
          library = pdfjs
          ensurePdfWorker(pdfjs.GlobalWorkerOptions)

          const src: Record<string, unknown> = cfg.url
            ? { url: cfg.url }
            : { data: cfg.bytes ?? decodeBase64(cfg.base64 ?? "") }
          loadingTask = pdfjs.getDocument(src)
          const loaded = await loadingTask.promise
          if (disposed) {
            dispose()
            return
          }
          doc = loaded
          setView({
            status: "",
            fingerprint: loaded.fingerprints.filter(Boolean).join("-"),
            pages: { total: loaded.numPages, shown: Math.min(loaded.numPages, cfg.maxPages), rendered: 0 },
          })
          requestRender()
        } catch (cause) {
          if (disposed) return
          setView({
            status: "",
            rendering: false,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      })()
    }

    onCleanup(() => {
      disposed = true
      doc = undefined
      requestRender = () => {}
      goToPage = () => {}
      observer?.disconnect()
      viewport.removeEventListener("scroll", onScroll)
      cancelAnimationFrame(renderFrame)
      cancelAnimationFrame(scrollFrame)
      dispose()
    })
  })

  return (
    <section
      ref={shell}
      class="pdf-viewer"
      data-component="science-pdf"
      data-annotations={props.noteScope && view.fingerprint ? "" : undefined}
      style={{ height: props.height ? `${props.height}px` : undefined }}
    >
      <ViewerControls
        fallback={(controls) => (
          <header class="pdf-viewer-toolbar" data-slot="pdf-header">
            {controls}
            <Show when={view.pages}>
              {(pages) => (
                <DropdownMenu placement="bottom-end" gutter={4}>
                  <DropdownMenu.Trigger class="pdf-tool" aria-label="PDF options" title="PDF options">
                    <Icon name="more-horizontal" size="small" />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content aria-label="PDF options">
                      <DropdownMenu.Item onSelect={() => setZoom(1)}>Actual size</DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => setZoom("fit")}>Fit page width</DropdownMenu.Item>
                      <Show when={pages().shown > 1}>
                        <DropdownMenu.Item onSelect={() => goToPage(1)}>First page</DropdownMenu.Item>
                        <DropdownMenu.Item onSelect={() => goToPage(pages().shown)}>
                          Last preview page
                        </DropdownMenu.Item>
                      </Show>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item onSelect={() => void download()}>Download PDF</DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu>
              )}
            </Show>
          </header>
        )}
      >
        <Show when={view.pages}>
          {(count) => (
            <div class="pdf-tools" role="group" aria-label="PDF controls">
              <Show when={count().shown > 1}>
                <button
                  type="button"
                  class="pdf-tool"
                  aria-label="Page thumbnails"
                  title="Page thumbnails"
                  aria-pressed={view.thumbnails}
                  onClick={() => {
                    setView("thumbnails", (open) => !open)
                    requestRender()
                  }}
                >
                  <Icon name="layout-left" size="small" />
                </button>
              </Show>
              <button
                type="button"
                class="pdf-tool"
                title="Previous page"
                aria-label="Previous page"
                disabled={view.currentPage <= 1}
                onClick={() => goToPage(view.currentPage - 1)}
              >
                <Icon name="chevron-left" size="small" />
              </button>
              <span class="sr-only" role="status">
                Page {view.currentPage} of {count().shown}
              </span>
              <input
                class="pdf-page-number"
                aria-label="Page number"
                type="number"
                inputMode="numeric"
                min="1"
                max={count().shown}
                value={view.currentPage}
                disabled={count().shown < 2}
                onFocus={(event) => event.currentTarget.select()}
                onBlur={(event) => enterPage(event.currentTarget)}
                onKeyDown={(event) => {
                  if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return
                  event.preventDefault()
                  event.stopPropagation()
                  if (event.key === "Escape") event.currentTarget.value = String(view.currentPage)
                  event.currentTarget.blur()
                }}
              />
              <span class="pdf-page-count" aria-hidden="true">
                / {count().shown}
              </span>
              <button
                type="button"
                class="pdf-tool"
                title="Next page"
                aria-label="Next page"
                disabled={view.currentPage >= count().shown}
                onClick={() => goToPage(view.currentPage + 1)}
              >
                <Icon name="chevron-right" size="small" />
              </button>
              <span class="pdf-divider" aria-hidden="true" />
              <button
                type="button"
                class="pdf-tool"
                aria-label="Zoom out"
                title="Zoom out"
                disabled={step(-1) === undefined}
                onClick={() => setZoom(step(-1))}
              >
                <Icon name="dash" size="small" />
              </button>
              <button
                type="button"
                class="pdf-tool pdf-fit"
                aria-label={view.zoom === "fit" ? "Fit page width selected" : "Fit page width"}
                title={view.zoom === "fit" ? "Fit page width · " + zoomLabel() : "Fit page width"}
                aria-pressed={view.zoom === "fit"}
                onClick={() => setZoom("fit")}
              >
                {view.zoom === "fit" ? "Fit" : zoomLabel()}
              </button>
              <button
                type="button"
                class="pdf-tool"
                aria-label="Zoom in"
                title="Zoom in"
                disabled={step(1) === undefined}
                onClick={() => setZoom(step(1))}
              >
                <Icon name="plus" size="small" />
              </button>
            </div>
          )}
        </Show>
      </ViewerControls>

      <div class="pdf-viewer-workspace">
        <Show when={view.rendering && view.pages}>
          {(count) => (
            <div
              class="pdf-viewer-rendering"
              role="status"
              style={{ width: Math.round((100 * count().rendered) / count().shown) + "%" }}
            >
              <span class="sr-only">
                Rendering {count().rendered} of {count().shown}
              </span>
            </div>
          )}
        </Show>
        <nav
          ref={thumbHost}
          class="pdf-viewer-thumbnails"
          classList={{ "is-visible": view.thumbnails }}
          aria-label="PDF page thumbnails"
          aria-hidden={!view.thumbnails}
        />
        <div
          ref={viewport}
          class="atlas-scroll pdf-viewer-body"
          data-slot="pdf-body"
          role="region"
          aria-label="PDF pages"
          tabindex="0"
        >
          <Show when={!hasSource}>
            <div class="pdf-viewer-message" data-slot="pdf-empty">
              No PDF to preview.
            </div>
          </Show>
          <Show when={view.status}>
            <div class="pdf-viewer-message" role="status" aria-live="polite">
              {view.status}
            </div>
          </Show>
          <Show when={view.error}>
            {(message) => (
              <div class="pdf-viewer-error" data-slot="pdf-error" role="alert">
                <strong>Couldn’t render this PDF</strong>
                <span>{message()}</span>
              </div>
            )}
          </Show>
          <div ref={host} class="pdf-viewer-pages" data-slot="pdf-pages" />
          <Show when={view.pages && view.pages.shown < view.pages.total && view.pages}>
            {(pages) => (
              <div class="pdf-viewer-cap-note">
                Showing the first {pages().shown} of {pages().total} pages. Download the PDF to read the rest.
              </div>
            )}
          </Show>
        </div>
        <Show keyed when={props.noteScope && view.fingerprint && JSON.stringify([props.noteScope, view.fingerprint])}>
          {(storage) => (
            <PdfNotes host={host} storage={storage} rendered={view.pages?.rendered ?? 0} generation={view.generation} />
          )}
        </Show>
      </div>
    </section>
  )
}
