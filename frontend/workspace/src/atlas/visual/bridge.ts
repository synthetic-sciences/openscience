// The desktop shell's visual engine as the workspace sees it: the preload's
// `openscienceDesktop.visual`, present only in a local desktop window whose
// shell started the engine.

export type VisualControl = "agent" | "person"
export type VisualAction = "take_over" | "hand_back" | "switch_tab" | "close_tab" | "forget"
export type VisualExportKind = "png" | "svg" | "webm" | "offline"

export interface VisualRect {
  x: number
  y: number
  width: number
  height: number
}

/** Where the pane's placeholder is, in window DIPs (CSS px × the workspace zoom factor). */
export interface VisualReport {
  sessionID?: string
  rect?: VisualRect
  visible: boolean
  occluded: boolean
}

/** What the shell pushes for a conversation's page. */
export interface VisualState {
  sessionID: string
  /** Absolute paths of the files open in the page, in tab order. */
  tabs: string[]
  active?: string
  control: VisualControl
  /** Another window of this app shows the page. */
  shownElsewhere: boolean
  /** The agent's command in flight. */
  busy?: string
  /** The agent just opened a visual: show the Visual tab. */
  reveal?: boolean
}

export type VisualExportResult = { ok: true; path: string } | { ok: false; error: string }

export interface VisualBridge {
  report(report: VisualReport): void
  control(sessionID: string, action: VisualAction, file?: string): Promise<void>
  open(sessionID: string, directory: string, file: string): Promise<void>
  exportAs(sessionID: string, kind: VisualExportKind, options?: Record<string, unknown>): Promise<VisualExportResult>
  onState(listener: (state: VisualState) => void): () => void
  /** The workspace page's zoom factor. */
  zoomFactor(): number
}

/** The reason of a failed bridge call, without the "Error invoking remote method …" prefix Electron adds. */
export function bridgeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    "",
  )
}

/** Native views always draw above the page, so any of these over the pane hides it. */
const OCCLUDERS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '[data-component="dialog"]',
  '[data-component="popover-content"]',
  '[data-component="dropdown-menu-content"]',
  '[data-component="dropdown-menu-sub-content"]',
  '[data-component="toast"]',
].join(", ")

/** Whether a dialog, menu, popover or toast of the workspace is drawn over `element`. */
export function occluded(element: HTMLElement, box = element.getBoundingClientRect()) {
  for (const candidate of document.querySelectorAll<HTMLElement>(OCCLUDERS)) {
    // The inspector itself is a dialog in a narrow window; it holds the pane.
    if (candidate.contains(element)) continue
    const other = candidate.getBoundingClientRect()
    if (other.width <= 0 || other.height <= 0) continue
    if (
      other.left < box.left + box.width &&
      box.left < other.left + other.width &&
      other.top < box.top + box.height &&
      box.top < other.top + other.height
    )
      return true
  }
  return false
}

/** The placeholder's box in window DIPs. */
export function scaledRect(box: Pick<DOMRect, "left" | "top" | "width" | "height">, zoom: number): VisualRect {
  return {
    x: Math.round(box.left * zoom),
    y: Math.round(box.top * zoom),
    width: Math.round(box.width * zoom),
    height: Math.round(box.height * zoom),
  }
}

const absolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)

/** `path` (relative to the project or absolute) as an absolute path. */
export function projectFile(directory: string, path: string) {
  if (absolute(path)) return path
  return `${directory.replace(/[\\/]+$/, "")}/${path.replace(/^\.?\//, "")}`
}

/** `file` relative to the project folder when it is inside it. */
export function relativeToProject(directory: string | undefined, file: string) {
  const root = directory?.replace(/[\\/]+$/, "")
  if (root && file.startsWith(`${root}/`)) return file.slice(root.length + 1)
  return file
}

/** An HTML file under the project's `visuals/` folder: it opens in the Visual pane on desktop. */
export function isVisualFile(directory: string, path: string) {
  return /^visuals\/.+\.html?$/i.test(relativeToProject(directory, projectFile(directory, path)))
}

/** A tab's name: the visual's folder for `visuals/<name>/index.html`, else the file name. */
export function visualLabel(file: string) {
  const parts = file.split(/[\\/]/).filter(Boolean)
  const name = parts.at(-1) ?? file
  if (/^index\.html?$/i.test(name) && parts.length > 1) return parts.at(-2)!
  return name
}
