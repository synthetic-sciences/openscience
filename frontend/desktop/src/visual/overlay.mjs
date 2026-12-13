// The transparent view the shell stacks above a visual page: it draws the
// agent cursor, turns the person's first click into a take-over, and shows a
// still of the page while an operation distorts it (a freeze-frame).
import { fileURLToPath } from "node:url"
import { WebContentsView } from "electron"
import { glideMs } from "./cdp-core.mjs"
import { traceView } from "./trace.mjs"

export const CURSOR_CHANNEL = "visual-overlay:cursor"
export const MODE_CHANNEL = "visual-overlay:mode"
export const TAKE_OVER_CHANNEL = "visual-overlay:take-over"
/** The person's pointer input on an overlay that is leaving: it goes to the page under it. */
export const FORWARD_CHANNEL = "visual-overlay:forward"

const FORWARDED = new Set(["mouseDown", "mouseUp", "mouseMove", "mouseWheel"])
const BUTTONS = new Set(["left", "middle", "right"])
const MODIFIERS = new Set(["shift", "control", "alt", "meta"])

/** A forwarded pointer event as the page receives it (sendInputEvent), or undefined for anything else. */
export function forwardedInput(input) {
  if (!input || typeof input !== "object" || !FORWARDED.has(input.type)) return undefined
  const number = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0)
  const out = { type: input.type, x: Math.round(number(input.x)), y: Math.round(number(input.y)) }
  if (input.type === "mouseWheel") {
    out.deltaX = number(input.deltaX)
    out.deltaY = number(input.deltaY)
  } else if (input.type === "mouseMove") {
    // A plain move carries no button: with one, the page sees a drag.
    if (BUTTONS.has(input.button)) out.button = input.button
  } else {
    out.button = BUTTONS.has(input.button) ? input.button : "left"
    out.clickCount = Math.max(0, Math.min(3, Math.round(number(input.clickCount))))
  }
  out.modifiers = Array.isArray(input.modifiers) ? input.modifiers.filter((m) => MODIFIERS.has(m)) : []
  return out
}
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
  traceView(view, "overlay")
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

// How long the overlay may take to settle before it leaves the window anyway.
export const OVERLAY_IDLE_MS = 600
// Two frames on, then the page's fades to their end, then two frames more: by
// then the overlay has drawn the last change it was sent (the cursor going).
const IDLE_SCRIPT = `(async () => {
  const frames = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  await frames()
  await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)))
  await frames()
  return true
})()`

/**
 * Resolves once the overlay page has drawn its last change, or after
 * OVERLAY_IDLE_MS. Taken out of its window with a frame still in flight, the
 * overlay leaves the window unpresented on Wayland with GPU compositing: the
 * window shows black, or its last frame, until another view changes (measured
 * on weston with the GL renderer: 5 of 8 take-overs; 0 of 8 once removal waited).
 */
export function overlayIdle(view) {
  const contents = view.webContents
  let timer
  const idle = Promise.resolve(loaded.get(view))
    .then(() => (contents.isDestroyed() ? undefined : contents.executeJavaScript(IDLE_SCRIPT)))
    .catch(() => undefined)
  return Promise.race([idle, new Promise((resolve) => (timer = setTimeout(resolve, OVERLAY_IDLE_MS)))]).finally(() =>
    clearTimeout(timer),
  )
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
      const glide = at && (at.x !== point.x || at.y !== point.y) ? glideMs(at, point) : 0
      at = point
      await send(overlayView, CURSOR_CHANNEL, {
        label: String(label),
        box: { x: box.x, y: box.y, width: box.width, height: box.height },
        glide,
      })
      return glide
    },
    // The page under it changed (the click navigated): the arrow rests where it
    // is, the mark of the old target goes. Shown again, it glides from there.
    rest() {
      if (at) void send(overlayView, CURSOR_CHANNEL, { rest: true })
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
