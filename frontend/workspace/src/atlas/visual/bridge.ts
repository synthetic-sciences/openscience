// The desktop shell's visual engine as the workspace sees it: the preload's
// `openscienceDesktop.visual`, present only in a local desktop window whose
// shell started the engine. It also hosts the conversation's website tabs.

export const BROWSER_PROFILES = { default: "Default", personal: "Personal", work: "Work", institution: "Institution" }
export type BrowserProfileID = keyof typeof BROWSER_PROFILES
type ActiveProfile = BrowserProfileID | "temporary"

export function profileLabel(id: ActiveProfile) {
  return id === "temporary" ? "Temporary" : BROWSER_PROFILES[id]
}

export type BrowserProfile = {
  persistent: boolean
  backend: string
  /** Older desktop builds only report storage availability. */
  active?: ActiveProfile
  next?: BrowserProfileID
}

export type VisualControl = "agent" | "person"
/** `turn_end`: the conversation's turn ended, so the agent's cursor goes. */
export type VisualAction = "take_over" | "hand_back" | "switch_tab" | "close_tab" | "forget" | "turn_end"
/** Paper-figure exports of a visual; `capture` and `download` are a website tab's. */
export type VisualExportKind = "png" | "svg" | "webm" | "offline" | "capture" | "download"
/** The person's browsing in the website tabs (`openscience:browser-web`). */
export type WebAction =
  | "open_address"
  | "retry"
  | "zoom"
  | "find"
  | "stop_find"
  | "navigate"
  | "back"
  | "forward"
  | "reload"
  | "new_tab"
  | "save_page"
  | "mark_signed_in"
  | "remove_page"
  | "reopen_page"
  | "save_bookmark"
  | "remove_bookmark"
  | "reopen_bookmark"
  | "save_tabs"
  | "restore_tabs"
  | "clear_tabs"
  | "reopen_closed"
  | "switch_tab"
  | "close_tab"
  | "open_link"
  | "switch_visual"
  | "dismiss_link"

/** A website tab as the shell lists it. `title` is the page's own text: render it as text only. */
export interface WebTab {
  id: string
  url: string
  title: string
  /** The tab's page is live (an idle tab unloads and keeps its address and title). */
  loaded: boolean
  loading?: boolean
  /** Percent, only when the shell supports isolated page zoom. */
  zoom?: number
  httpStatus?: number
  loadError?: string
  canRetry?: boolean
  /** The person signed in to this site in the pane. */
  signedIn: boolean
  saveable?: boolean
  /** The person's Back and Forward can go somewhere. */
  canGoBack: boolean
  canGoForward: boolean
}

/** An outside link a visual page opened, for the link bar. `agent`: the agent's act clicked it (already site-approved). */
export interface VisualLink {
  url: string
  agent: boolean
}

/** The outcome of a download the person made in a website tab. */
export interface PersonDownload {
  ok: boolean
  path?: string
  error?: string
  /** The website tab that downloaded it. */
  tab?: string
}

export interface Transfer {
  id: string
  name: string
  received: number
  total?: number
  status: "receiving" | "saved" | "failed"
  path?: string
  error?: "size" | "cancelled" | "interrupted" | "failed"
}

export interface VisualRect {
  x: number
  y: number
  width: number
  height: number
}

/** Where the pane's placeholder is, in window DIPs (CSS px × the workspace zoom factor). */
export interface VisualReport {
  sessionID?: string
  projectID?: string
  rect?: VisualRect
  visible: boolean
  occluded: boolean
  /** For the shell's opt-in trace only (OPENSCIENCE_VISUAL_TRACE); the shell places nothing by it. */
  trace?: ReportTrace
}

/** Why a report says what it says: read by the shell's opt-in trace, never by its placement. */
export interface ReportTrace {
  /** A pane divider is being dragged (a resizer has data-dragging, or its shield is up). */
  resizing: boolean
  /** Why the pane reports itself hidden. */
  hidden?: "inactive" | "disconnected" | "empty"
  /** The placeholder's box before the resize handles are cut from it, in CSS pixels. */
  box?: { x: number; y: number; width: number; height: number }
  /** What the workspace draws over the pane (the first one found), when anything is. */
  occluder?: { kind: string; label: string; box: { x: number; y: number; width: number; height: number } }
}

/** Whether the person is dragging a pane divider now. */
export function resizing() {
  return Boolean(document.querySelector("[data-pane-resizer][data-dragging], [data-pane-resize-shield]"))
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
  /** The agent just opened a visual: show the Browser tab. */
  reveal?: boolean
  /** A person pressed the address shortcut in the focused website. */
  focusAddress?: boolean
  /** Delivered once after explicit confirmation in the native selection menu. */
  quote?: { tab: string; url: string; text: string; date: string }
  /** One native menu request. Excerpts are local and never auto-quoted. */
  reading?: {
    kind: "reader" | "compare" | "notice"
    tab: string
    url: string
    text: string
    title?: string
    truncated?: boolean
  }
  focusFind?: boolean
  closeFind?: boolean
  find?: { tab: string; active: number; matches: number; final: boolean }
  /** What the pane shows: the active visual, or the active website tab. */
  view: "visual" | "web"
  web: {
    profile?: ActiveProfile
    tabs: WebTab[]
    handover?: boolean
    library?: {
      projectID?: string
      bookmarks: { url: string; group: string; excerpt?: string }[]
      tabs: string[]
      recent?: string
      tabsLocked: boolean
      projectLocked: boolean
    }
    saved?: string[]
    savedPersistent?: boolean
    savedLocked?: boolean
    transfers?: Transfer[]
    active?: string
    /** The first navigation waiting for the person's answer: a new site, or a form. */
    waiting?: { kind: "site" | "submit"; origin: string }
  }
  link?: VisualLink
  /** Sign-ins outlive the app (a keyring encrypts them). */
  persistent: boolean
  /** Sent once, with the state that follows the person's download. */
  download?: PersonDownload
}

export type VisualExportResult = { ok: true; path: string } | { ok: false; error: string }

/**
 * The shell's answer to "hand_back", once the sidecar has its note or the wait
 * for it ended: whether the conversation was told, and who holds the browser
 * then (the person again if they took it back meanwhile). None when the
 * person did not hold it.
 */
export interface HandBackAnswer {
  noted: boolean
  control: VisualControl
}

export interface VisualBridge {
  /** Older shells offer both local visuals and websites. */
  readonly websitesOnly?: boolean
  report(report: VisualReport): void
  control(sessionID: string, action: VisualAction, file?: string): Promise<HandBackAnswer | void>
  open(sessionID: string, directory: string, file: string): Promise<void>
  exportAs(sessionID: string, kind: VisualExportKind, options?: Record<string, unknown>): Promise<VisualExportResult>
  onState(listener: (state: VisualState) => void): () => void
  web(sessionID: string, action: WebAction, args?: Record<string, unknown>): Promise<unknown>
  /** Settings > Browser: "Sign out of all sites". */
  signOut(): Promise<void>
  /** Whether sign-ins outlive the app, and the store Chromium chose. */
  profile(): Promise<BrowserProfile>
  /** Save only the choice for the next desktop launch. */
  selectProfile?(name: BrowserProfileID): Promise<BrowserProfile>
  /** Open the desktop dropdown in workspace CSS pixels, or dismiss it with null.
   * The result is the selected index across all groups, excluding separators. */
  browserMenu?(
    request: {
      x: number
      y: number
      groups: { label: string; enabled: boolean }[][]
    } | null,
  ): Promise<number | null>
  /** The workspace page's zoom factor. */
  zoomFactor(): number
  /** Whether the shell's opt-in trace is on (OPENSCIENCE_VISUAL_TRACE): reports then carry `trace`. */
  tracing?(): boolean
}

/** The reason of a failed bridge call, without the "Error invoking remote method …" prefix Electron adds. */
export function bridgeError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    "",
  )
}

/** Native views always draw above the page, so any of these over the pane hides it. */
// Not tooltips: one hangs over the page while the pointer rests on a control,
// and the page leaving the window for it reads as a flicker (B8).
const OCCLUDERS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-component="dialog"]',
  '[data-component="popover-content"]',
  '[data-component="dropdown-menu-content"]',
  '[data-component="dropdown-menu-sub-content"]',
  '[data-component="toast"]',
].join(", ")

/**
 * How long a popover or toast must stay over the pane before the page gets
 * out of its way: one that flaps over its edge (moved a frame late as the
 * layout moves) never takes the page out and puts it back. A dialog, menu or
 * listbox (opened by the person) does at once.
 */
export const OCCLUDE_SETTLE_MS = 120

// Drawn, but not seen: content kept mounted while closed (Kobalte's
// forceMount marks it, or its container, data-closed, at opacity 0), or
// hidden. Opacity 0 alone is not enough: a popover or toast fades in from it,
// and nothing would measure again once the animation ran.
function invisible(element: HTMLElement) {
  if (element.closest("[data-closed], [hidden]")) return true
  const style = getComputedStyle(element)
  return style.display === "none" || style.visibility === "hidden"
}

/** The dialog, menu, popover or toast of the workspace drawn over `element`, if any. */
export function occluder(element: HTMLElement, box: Box = element.getBoundingClientRect()) {
  for (const candidate of document.querySelectorAll<HTMLElement>(OCCLUDERS)) {
    // The inspector itself is a dialog in a narrow window; it holds the pane.
    if (candidate.contains(element)) continue
    const other = candidate.getBoundingClientRect()
    if (other.width <= 0 || other.height <= 0) continue
    if (
      other.left < box.left + box.width &&
      box.left < other.left + other.width &&
      other.top < box.top + box.height &&
      box.top < other.top + other.height &&
      !invisible(candidate)
    )
      return candidate
  }
  return undefined
}

const AT_ONCE = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-component="dialog"]',
  '[data-component="dropdown-menu-content"]',
  '[data-component="dropdown-menu-sub-content"]',
].join(", ")

/** A dialog, menu or listbox: opened by the person, never flapping, so the page gets out of its way at once. */
export function atOnce(element: HTMLElement) {
  return element.matches(AT_ONCE)
}

/** An occluder as the trace names it: its kind, a short label, its box. */
export function describeOccluder(element: HTMLElement): NonNullable<ReportTrace["occluder"]> {
  const box = element.getBoundingClientRect()
  return {
    kind: element.getAttribute("role") ?? element.getAttribute("data-component") ?? element.tagName.toLowerCase(),
    label: (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40),
    box: { x: box.left, y: box.top, width: box.width, height: box.height },
  }
}

/** The pane resize handles: a native view never covers them, or they could not be grabbed. */
const HANDLES = "[data-pane-resizer]"

type Box = Pick<DOMRect, "left" | "top" | "width" | "height">

/**
 * `box` without the strips the given handles overlap at its left or right
 * edge: the native view drawn there would take the pointer from the handle.
 */
export function clearOfHandles(box: Box, handles: Box[]): Box {
  let left = box.left
  let right = box.left + box.width
  for (const handle of handles) {
    if (handle.width <= 0 || handle.height <= 0) continue
    const end = handle.left + handle.width
    const overlaps =
      handle.left < right && left < end && handle.top < box.top + box.height && box.top < handle.top + handle.height
    if (!overlaps) continue
    // A handle on the left half moves the left edge past it; one on the right half, the right edge.
    if (handle.left + handle.width / 2 < (left + right) / 2) left = Math.max(left, end)
    else right = Math.min(right, handle.left)
  }
  return { left, top: box.top, width: Math.max(0, right - left), height: box.height }
}

/** The pane resize handles on the page now. */
export function paneHandles() {
  return [...document.querySelectorAll<HTMLElement>(HANDLES)].map((handle) => handle.getBoundingClientRect())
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
  if (/^[a-z]:[\\/]/i.test(directory))
    return directory.replace(/[\\/]+$/, "") + "\\" + path.replace(/^\.[\\/]/, "").replaceAll("/", "\\")
  return `${directory.replace(/[\\/]+$/, "")}/${path.replace(/^\.?\//, "")}`
}

/** `file` relative to the project folder when it is inside it. */
export function relativeToProject(directory: string | undefined, file: string) {
  const windows = directory && /^[a-z]:[\\/]/i.test(directory)
  const root = (windows ? directory.replaceAll("\\", "/") : directory)?.replace(/[\\/]+$/, "")
  if (windows && file.replaceAll("\\", "/").startsWith(root + "/"))
    return file.replaceAll("\\", "/").slice(root!.length + 1)
  if (root && file.startsWith(`${root}/`)) return file.slice(root.length + 1)
  return file
}

/** An HTML file under the project's `visuals/` folder: it opens in the Browser pane on desktop. */
export function isVisualFile(directory: string, path: string) {
  return /^visuals\/.+\.html?$/i.test(relativeToProject(directory, projectFile(directory, path)))
}

// Not URL.parse: the workspace also runs in browsers that lack it.
function parseURL(url: string) {
  try {
    return new URL(url)
  } catch {
    return undefined
  }
}

/** The canonical origin of a URL, as the backend stores a site: lower-case host, no trailing dot, no default port. */
export function siteOrigin(url: string) {
  const parsed = parseURL(url)
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined
  if (parsed.hostname.endsWith(".")) parsed.hostname = parsed.hostname.slice(0, -1)
  return parsed.origin
}

/** A website tab's name: its page title, else its host. */
export function webLabel(tab: WebTab) {
  if (!tab.title.trim() && (!tab.url || tab.url === "about:blank")) return "New tab"
  return tab.title.trim() || parseURL(tab.url)?.hostname || tab.url
}

/** A tab's name: the visual's folder for `visuals/<name>/index.html`, else the file name. */
export function visualLabel(file: string) {
  const parts = file.split(/[\\/]/).filter(Boolean)
  const name = parts.at(-1) ?? file
  if (/^index\.html?$/i.test(name) && parts.length > 1) return parts.at(-2)!
  return name
}
