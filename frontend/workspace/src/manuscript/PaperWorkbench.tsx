import { createResource, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { CodeEditor } from "@/atlas/CodeEditor"
import { fileErrorMessage, PDF_PREVIEW_LIMIT } from "@/atlas/file-viewer"
import { resolveArtifactPath } from "@/artifacts/context"
import type { useSDK } from "@/context/sdk"
import { PdfViewer } from "@/science/renderers/documents/PdfViewer"

type Diagnostic = { message: string; path?: string; line?: number }
type Location = { path: string; line: number; text: string }

export function PaperWorkbench(props: {
  request: ReturnType<typeof useSDK>["request"]
  directory: string
  path: string
  sessionID?: string
  text: string
  revision?: string
  dirty: boolean
  saving: boolean
  writable: boolean
  onChange: (text: string) => void
  onSave: () => void
  openFile: (path: string) => void
}): JSX.Element {
  const [support, { refetch }] = createResource(async () => {
    const response = await props.request("/file/publication/capabilities").catch(() => undefined)
    if (!response?.ok) return { available: false, message: "Could not check the server’s TeX installation." }
    const value = await response.json().catch(() => ({}))
    return value.native_tex as { available: boolean; message?: string } | undefined
  })
  const [pdf, setPdf] = createSignal<{ bytes: Uint8Array; revision: string | undefined }>()
  const [busy, setBusy] = createSignal(false)
  const [diagnostic, setDiagnostic] = createSignal<Diagnostic>()
  const [location, setLocation] = createSignal<Location>()
  const [sourceError, setSourceError] = createSignal("")
  const [sourceRequest, setSourceRequest] = createSignal(0)
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const session = () => (props.sessionID ? { sessionID: props.sessionID } : {})
  const basename = (name: string) => name.split(/[\\/]/).at(-1) ?? name
  const root = () => resolveArtifactPath(props.directory, props.path)
  const other = () => location() && location()!.path !== root()
  const stale = () => props.dirty || pdf()?.revision !== props.revision || Boolean(diagnostic())

  const build = async () => {
    if (busy() || props.dirty || props.saving || !support()?.available) return
    const revision = props.revision
    setBusy(true)
    try {
      const response = await props.request(
        "/file/publication",
        {
          method: "POST",
          signal: lifetime.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: props.path, format: "pdf" }),
        },
        session(),
      )
      const result = await response.json()
      if (!response.ok) {
        if (response.status === 422 && typeof result.message === "string") {
          setDiagnostic(result)
          return
        }
        throw new Error(fileErrorMessage(result))
      }
      if (typeof result.path !== "string") throw new Error("The server did not return a PDF path.")
      const raw = await props.request(
        "/file/raw",
        { signal: lifetime.signal },
        {
          ...session(),
          path: resolveArtifactPath(props.directory, result.path),
          maxBytes: PDF_PREVIEW_LIMIT,
          inline: "true",
        },
      )
      if (!raw.ok) throw new Error("The PDF was built, but its preview could not be loaded.")
      const bytes = new Uint8Array(await raw.arrayBuffer())
      if (lifetime.signal.aborted) return
      setPdf({ bytes, revision })
      setDiagnostic(undefined)
    } catch (error) {
      if (!lifetime.signal.aborted) setDiagnostic({ message: fileErrorMessage(error) })
    } finally {
      if (!lifetime.signal.aborted) setBusy(false)
    }
  }

  const reveal = async (target: Diagnostic) => {
    if (!target.path || !target.line) return
    const token = sourceRequest() + 1
    setSourceRequest(token)
    setSourceError("")
    if (target.path === root()) {
      setLocation({ path: target.path, line: target.line, text: "" })
      return
    }
    try {
      const response = await props.request(
        "/file/content",
        { signal: lifetime.signal },
        { ...session(), path: target.path },
      )
      if (!response.ok) throw new Error("Could not read this source file.")
      const data = await response.json()
      if (typeof data.content !== "string" || data.encoding === "base64" || data.truncated)
        throw new Error("Open this file in Files to inspect its contents.")
      if (token === sourceRequest() && !lifetime.signal.aborted)
        setLocation({ path: target.path, line: target.line, text: data.content })
    } catch (error) {
      if (token === sourceRequest() && !lifetime.signal.aborted) setSourceError(fileErrorMessage(error))
    }
  }
  return (
    <section class="atlas-paper" aria-label="Paper editor">
      <div class="atlas-paper-actions">
        <strong>{basename(props.path)}</strong>
        <span role="status">
          {busy()
            ? "Building PDF…"
            : props.dirty
              ? "Save changes to rebuild"
              : pdf() && stale()
                ? "PDF out of date"
                : pdf()
                  ? "PDF up to date"
                  : "Root document"}
        </span>
        <button
          type="button"
          class="atlas-file-button is-primary"
          disabled={busy() || props.dirty || props.saving || !support()?.available}
          onClick={() => void build()}
        >
          {pdf() ? "Rebuild PDF" : "Build PDF"}
        </button>
      </div>
      <Show when={!support.loading && (support.error || !support()?.available)}>
        <div class="atlas-file-notice" role="status">
          {support.error
            ? "Could not check the server’s TeX installation."
            : support()?.message || "Update the OpenScience server to enable native paper builds."}{" "}
          <button class="atlas-file-button" type="button" onClick={() => void refetch()}>
            Check again
          </button>
        </div>
      </Show>
      <Show when={diagnostic()}>
        {(issue) => (
          <div class="atlas-file-save-error" role="alert">
            {issue().message}{" "}
            <Show when={issue().path && issue().line}>
              <button class="atlas-file-button" type="button" onClick={() => void reveal(issue())}>
                {basename(issue().path!)} · line {issue().line}
              </button>
            </Show>
            <Show when={sourceError()}>
              <span>{sourceError()}</span>
            </Show>
          </div>
        )}
      </Show>
      <div class="atlas-paper-panes">
        <section class="atlas-paper-source" aria-label="Paper source">
          <Show when={other()}>
            <div class="atlas-paper-actions">
              <span>{basename(location()!.path)}</span>
              <button class="atlas-file-button" onClick={() => props.openFile(location()!.path)}>
                Open in Files
              </button>
              <button
                class="atlas-file-button"
                onClick={() => {
                  setSourceRequest(sourceRequest() + 1)
                  setLocation(undefined)
                }}
              >
                Root source
              </button>
            </div>
          </Show>
          <CodeEditor
            label={other() ? basename(location()!.path) : basename(props.path)}
            value={other() ? location()!.text : props.text}
            location={location()}
            language="latex"
            readOnly={Boolean(other()) || !props.writable}
            wrap
            onChange={(value) => {
              if (!other()) props.onChange(value)
            }}
            onSave={() => {
              if (!other()) props.onSave()
            }}
          />
        </section>
        <section class="atlas-paper-preview" aria-label="Compiled paper">
          <Show keyed when={pdf()} fallback={<div class="atlas-file-empty">Build the paper to preview its PDF.</div>}>
            {(result) => <PdfViewer kind="pdf" data={{ bytes: result.bytes, maxPages: 40 }} />}
          </Show>
        </section>
      </div>
    </section>
  )
}
