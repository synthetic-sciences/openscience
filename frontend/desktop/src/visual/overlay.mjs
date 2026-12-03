// The transparent view the shell stacks above a visual page: it draws the
// agent cursor and turns the person's first click into a take-over.
import { fileURLToPath } from "node:url"
import { WebContentsView } from "electron"

export const CURSOR_CHANNEL = "visual-overlay:cursor"
export const MODE_CHANNEL = "visual-overlay:mode"
export const TAKE_OVER_CHANNEL = "visual-overlay:take-over"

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

/** The agent cursor on one overlay; `box` is in the page's viewport pixels, which the overlay shares. */
export function createCursor(overlayView) {
  return {
    show(label, box) {
      return send(overlayView, CURSOR_CHANNEL, {
        label: String(label),
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
      })
    },
    // Queued behind any show still waiting for the page, so it is never overtaken.
    hide() {
      void send(overlayView, CURSOR_CHANNEL, null)
    },
  }
}
