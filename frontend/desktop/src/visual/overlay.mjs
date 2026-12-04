// The transparent view the shell stacks above a visual page: it draws the
// agent cursor, turns the person's first click into a take-over, and shows a
// still of the page while an operation distorts it (a freeze-frame).
import { fileURLToPath } from "node:url"
import { WebContentsView } from "electron"
import { CURSOR_GLIDE_MS } from "./cdp-core.mjs"

export const CURSOR_CHANNEL = "visual-overlay:cursor"
export const MODE_CHANNEL = "visual-overlay:mode"
export const TAKE_OVER_CHANNEL = "visual-overlay:take-over"
export const FREEZE_CHANNEL = "visual-overlay:freeze"
export const STILL_CHANNEL = "visual-overlay:still"
// How long a still is waited for before the operation goes ahead anyway.
const STILL_MS = 2_000
let stills = 0

const page = fileURLToPath(new URL("./overlay.html", import.meta.url))
const preload = fileURLToPath(new URL("./overlay-preload.cjs", import.meta.url))
// A message sent before the overlay page has loaded is lost, so senders wait for this.
const loaded = new WeakMap()

export function createOverlayView() {
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      spellcheck: false,
      // Loading it would otherwise take the keyboard from the workspace (measured).
      focusOnNavigation: false,
      preload,
    },
  })
  view.setBackgroundColor("#00000000")
  const contents = view.webContents
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", (event) => event.preventDefault())
  contents.on("will-redirect", (event) => event.preventDefault())
  loaded.set(
    view,
    contents.loadFile(page).catch(() => undefined),
  )
  return view
}

function send(view, channel, value) {
  return Promise.resolve(loaded.get(view)).then(() => {
    if (!view.webContents.isDestroyed()) view.webContents.send(channel, value)
  })
}

/** Tells the overlay whose turn it is: "agent" catches clicks, "person" draws nothing. */
export function setOverlayMode(view, mode) {
  return send(view, MODE_CHANNEL, mode)
}

/**
 * The agent cursor on one overlay; `box` is in the page's viewport pixels,
 * which the overlay shares. Once shown it stays at its last target until
 * hidden; shown again, it glides there from where it was (the overlay page
 * does the same), and show() answers how long that takes, in ms: 0 when it
 * appears where it is drawn first, or does not move.
 */
export function createCursor(overlayView) {
  /** @type {{ x: number, y: number } | undefined} the point it was last shown at, while visible */
  let at
  return {
    async show(label, box) {
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      const glide = at && (at.x !== point.x || at.y !== point.y) ? CURSOR_GLIDE_MS : 0
      at = point
      await send(overlayView, CURSOR_CHANNEL, {
        label: String(label),
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
      })
      return glide
    },
    // Queued behind any show still waiting for the page, so it is never overtaken.
    hide() {
      at = undefined
      void send(overlayView, CURSOR_CHANNEL, null)
    },
  }
}

/**
 * Shows `data` (a PNG, base64) as a still covering the overlay, or takes the
 * still down when `data` is null. Resolves once the overlay has drawn it (or
 * after a bounded wait), so the operation it hides starts behind it.
 */
export function showStill(view, data) {
  const token = ++stills
  const contents = view.webContents
  return new Promise((resolve) => {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const onShown = (event, value) => {
      if (event.senderFrame === contents.mainFrame && value === token) done()
    }
    const done = () => {
      clearTimeout(timer)
      contents.ipc?.removeListener(STILL_CHANNEL, onShown)
      resolve(undefined)
    }
    timer = setTimeout(done, STILL_MS)
    contents.ipc?.on(STILL_CHANNEL, onShown)
    void send(view, FREEZE_CHANNEL, typeof data === "string" ? { token, data } : { token, data: null })
  })
}
