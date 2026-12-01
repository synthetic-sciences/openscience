import { projectContains } from "@/utils/project-file"
import { resolveArtifactPath } from "@/artifacts/context"

export type FileKind =
  | "markdown"
  | "notebook"
  | "html"
  | "table"
  | "scientific-data"
  | "scientific-binary"
  | "pdf"
  | "image"
  | "science"
  | "code"
  | "binary"

export interface FileData {
  writable?: boolean
  content?: string
  encoding?: string
  mimeType?: string
  size?: number
  truncated?: boolean
  revision?: string
}

export interface FileDescription {
  label: string
  source: boolean
  copy: boolean
  download: boolean
}

export interface FileRequestIdentity {
  server?: string
  projectID?: string
  directory: string
  sessionID?: string
  path: string
  projectPreview?: boolean
}

export interface FileRequestTicket {
  id: number
  key: string
  controller: AbortController
}

export type FileOpenScope = "project" | "session" | "auto"
export type ResolvedFileScope = Exclude<FileOpenScope, "auto">

/** Chat links do not encode whether the agent wrote a scratch file or cited a
 * durable project file. Try the active session first, then fall back only for
 * a genuine missing-file response. Permission and transport failures must
 * remain visible rather than silently changing authority. */
export function initialFileScope(
  scope: FileOpenScope = "project",
  location?: { directory: string; path: string; sessionID?: string },
): ResolvedFileScope {
  if (scope !== "auto") return scope
  if (!location) return "session"
  // This chooses path resolution, not permission authority. Auto reads retain
  // the originating session even when the absolute path is inside the project.
  const absolute = /^(?:\/|[A-Za-z]:[\\/])/.test(location.path)
  if (!location.sessionID || (absolute && projectContains(location.directory, location.path))) return "project"
  return "session"
}

/**
 * The chat whose kernel runs a notebook's cells. A tab opened from a chat link keeps that
 * chat for reading the file (its folder access), but a project notebook runs in the chat
 * being viewed, so the agent you are talking to shares the variables and is told about the
 * runs. A scratch notebook exists only in its chat's scratch folder and stays with it.
 */
export function notebookKernelSession(input: {
  resolved: ResolvedFileScope
  /** The chat in the route, undefined while a new chat has not started. */
  current?: string
  /** The chat the tab was opened from, if any. */
  origin?: string
  /** False for views embedded outside a chat route. */
  routed: boolean
}) {
  if (input.resolved === "project" && input.routed) return input.current
  return input.origin ?? input.current
}

export function fileReadSession(input: {
  scope?: FileOpenScope
  resolved: ResolvedFileScope
  directory: string
  path: string
  sessionID?: string
}) {
  if (input.scope === "auto" || input.resolved === "session" || !projectContains(input.directory, input.path))
    return input.sessionID
}

export function linkedFileTarget(input: {
  scope?: FileOpenScope
  resolved: ResolvedFileScope
  directory: string
  path: string
  sessionID?: string
}) {
  return {
    path: input.resolved === "project" ? resolveArtifactPath(input.directory, input.path) : input.path,
    scope: input.scope === "auto" ? ("auto" as const) : input.resolved,
    sessionID: input.sessionID,
  }
}

export function isMissingFileError(error: unknown) {
  return /(?:file\s+)?not found|\bENOENT\b/i.test(fileErrorMessage(error))
}

export function missingFileFallback(input: {
  requested: FileOpenScope
  resolved: ResolvedFileScope
  error: unknown
}): ResolvedFileScope | undefined {
  if (input.requested !== "auto" || input.resolved !== "session") return
  return isMissingFileError(input.error) ? "project" : undefined
}

/**
 * File reads are owned by the exact project, session, and path that started
 * them. A sequential id alone protects one mounted component, but it cannot
 * explain whether a late response belongs to the project/session now shown in
 * that component after navigation.
 */
export function fileRequestKey(input: FileRequestIdentity) {
  return [
    input.server ?? "",
    input.projectID ?? "",
    input.directory,
    input.sessionID ?? "",
    input.path,
    ...(input.projectPreview ? ["project-preview"] : []),
  ].join("\n")
}

/** Browser and transport implementations use several spellings for the same
 * expected cancellation. Keep this narrow enough that genuine I/O failures
 * still reach the file error surface. */
export function isFileRequestCancellation(error: unknown) {
  const value = error as { name?: unknown; message?: unknown } | undefined
  const name = typeof value?.name === "string" ? value.name : ""
  if (name === "AbortError" || name === "TimeoutError") return true
  const message = fileErrorMessage(error)
  return /\bab(?:ort|orted)\b|cancell?ed|the user aborted|signal is aborted/i.test(message)
}

const FILE_READ_RETRY_DELAYS = [150, 500] as const

/** Active transport interruptions get two quiet retries. Superseded requests
 * are already rejected by request ownership, so this is only used while the
 * same file identity remains visible. */
export function fileReadRetryDelay(attempt: number): number | undefined {
  return FILE_READ_RETRY_DELAYS[attempt]
}

/** SDK failures can be Error instances or structured API envelopes. Render
 * the server's useful message instead of JavaScript's `[object Object]`. */
export function fileErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string") return error
  if (!error || typeof error !== "object" || Array.isArray(error)) return String(error ?? "File request failed")
  const value = error as Record<string, unknown>
  if (typeof value.path === "string" && typeof value.sessionID === "string" && value.access === "read") {
    return "This file is outside the active workspace. Move it into Session scratch or Project files before opening it."
  }
  for (const candidate of [value.message, value.error, value.data]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const nested = fileErrorMessage(candidate)
      if (nested && nested !== "[object Object]") return nested
    }
  }
  try {
    return JSON.stringify(error)
  } catch {
    return "File request failed"
  }
}

/** Single-view request owner. Starting a new identity actively cancels the
 * previous transport and makes its eventual resolution ineligible to render. */
export function createFileRequestOwner() {
  let next = 0
  let current: FileRequestTicket | undefined
  return {
    begin(key: string): FileRequestTicket {
      current?.controller.abort(new DOMException("File request was superseded", "AbortError"))
      current = { id: ++next, key, controller: new AbortController() }
      return current
    },
    owns(ticket: FileRequestTicket, key = ticket.key) {
      return current === ticket && current.key === key && !ticket.controller.signal.aborted
    },
    dispose() {
      current?.controller.abort(new DOMException("File view closed", "AbortError"))
      current = undefined
    },
  }
}

const sources = new Set<FileKind>(["markdown", "notebook", "html", "table", "scientific-data", "science", "code"])

/** Raw PDF previews remain bounded even though the download endpoint itself supports larger files. */
export const PDF_PREVIEW_LIMIT = 64 * 1024 * 1024

export function pdfPreviewMode(input: { truncated: boolean; size?: number }): "inline" | "raw" | "download" {
  if (!input.truncated) return "inline"
  if (input.size !== undefined && input.size <= PDF_PREVIEW_LIMIT) return "raw"
  return "download"
}

function format(value?: string) {
  return value?.trim().replace(/^\./, "").toLowerCase() ?? ""
}

function label(kind: FileKind, value?: string) {
  const type = format(value)
  if (kind === "markdown") return "Markdown"
  if (kind === "notebook")
    return type === "rmd" ? "R Markdown document" : type === "qmd" ? "Quarto document" : "Jupyter notebook"
  if (kind === "html") return "HTML document"
  if (kind === "pdf") return "PDF document"
  if (kind === "image") return type ? `${type.toUpperCase()} image` : "Image"
  if (kind === "table") {
    if (type === "jsonl") return "JSON Lines data"
    return type ? `${type.toUpperCase()} data` : "Tabular data"
  }
  if (kind === "scientific-data") return type ? `${type.toUpperCase()} data` : "Scientific data"
  if (kind === "scientific-binary") return type ? `${type.toUpperCase()} dataset` : "Scientific dataset"
  if (kind === "science") return type ? `${type.toUpperCase()} scientific file` : "Scientific file"
  if (kind === "binary") return "Binary file"
  if (type === "py") return "Python source"
  if (type === "r") return "R source"
  if (type === "tex" || type === "latex") return "LaTeX source"
  if (type === "mdx") return "MDX source"
  if (type === "txt" || !type) return "Text file"
  return `${type.toUpperCase()} source`
}

export function describeFile(input: {
  kind: FileKind
  format?: string
  binary?: boolean
  truncated?: boolean
}): FileDescription {
  return {
    label: label(input.kind, input.format),
    source: !input.binary && !input.truncated && sources.has(input.kind),
    copy: !input.binary && !input.truncated,
    download: true,
  }
}

export function sourceViews(source: boolean): Array<{ id: "preview" | "source"; label: string; active: boolean }> {
  return [
    { id: "preview", label: "Preview", active: !source },
    { id: "source", label: "Source", active: source },
  ]
}

export function toolbarControls(input: {
  description: FileDescription
  source: boolean
  dirty: boolean
  saving: boolean
}): Array<{
  id: "preview" | "source" | "discard" | "save" | "copy" | "download"
  label: string
  active?: boolean
  disabled: boolean
}> {
  const views = input.description.source ? sourceViews(input.source).map((view) => ({ ...view, disabled: false })) : []
  // "Save file" (not "Save") — the toolbar also offers "Save as artifact",
  // and a bare "Save" would be ambiguous between the plain file write and
  // the versioned artifact registration.
  const changes = input.dirty
    ? [
        { id: "discard" as const, label: "Discard", disabled: input.saving },
        { id: "save" as const, label: input.saving ? "Saving…" : "Save file", disabled: input.saving },
      ]
    : []
  const copy = input.description.copy ? [{ id: "copy" as const, label: "Copy", disabled: false }] : []
  const download = input.description.download ? [{ id: "download" as const, label: "Download", disabled: false }] : []
  return [...views, ...changes, ...copy, ...download]
}

/**
 * "Save as artifact" turns the previewed scratch file into an immutable,
 * durably retained artifact version (POST /file/artifact). It needs a
 * session in scope — the artifact store is session-addressed — so the
 * control only exists when one is.
 */
export function artifactControl(input: {
  session: boolean
  busy: boolean
  dirty: boolean
}): { id: "artifact"; label: string; disabled: boolean } | undefined {
  if (!input.session) return
  return {
    id: "artifact",
    label: input.busy ? "Saving result…" : input.dirty ? "Save file first" : "Save as Result",
    disabled: input.busy || input.dirty,
  }
}

export function reconcileSavedDraft(current: string, submitted: string, saved: string) {
  return { draft: current === submitted ? saved : current, saved }
}

export async function readFile(
  reader: () => Promise<FileData>,
): Promise<{ data?: FileData; error?: Error; cancelled?: true; denied?: true }> {
  return reader().then(
    (data) => ({ data }),
    (error: unknown) =>
      isFileRequestCancellation(error)
        ? { cancelled: true as const }
        : {
            error: error instanceof Error ? error : new Error(fileErrorMessage(error)),
            ...(fileAuthorityDenied(error) ? { denied: true as const } : {}),
          },
  )
}

/** Only a typed filesystem denial may ask the broker to resolve project UI
 * authority. A generic HTTP 403, permission message or transport error cannot. */
function fileAuthorityDenied(error: unknown): boolean {
  if (!error || typeof error !== "object" || Array.isArray(error)) return false
  const value = error as Record<string, unknown>
  if (value.name === "SessionFilesystemDeniedError") return true
  if (typeof value.path === "string" && typeof value.sessionID === "string" && value.access === "read") return true
  return [value.data, value.error, value.cause].some(fileAuthorityDenied)
}
