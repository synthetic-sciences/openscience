// Films a visual page to WebM: a hidden recorder window, one per recording and
// destroyed after it, tab-captures the page (parked pages paint, so a page off
// screen records too) and streams the chunks back. Its session grants media
// only to its own file page and only for video, and refuses every request
// beyond that page; chunks are taken only from its own top frame.
import { fileURLToPath, pathToFileURL } from "node:url"
import { BrowserWindow, ipcMain, screen, session } from "electron"
import { allowTabCapture } from "./session.mjs"

const PAGE = fileURLToPath(new URL("./recorder.html", import.meta.url))
const PRELOAD = fileURLToPath(new URL("./recorder-preload.cjs", import.meta.url))
const PAGE_URL = pathToFileURL(PAGE).href
const PARTITION = "openscience-visual-recorder"
const START = "visual-recorder:start"
const CHUNK = "visual-recorder:chunk"
const DONE = "visual-recorder:done"
const FAIL = "visual-recorder:fail"
// A capture no larger than a 1080p frame keeps the files a sensible size.
const MAX_EDGE = 1920
const LOAD_MS = 10_000

export function createRecorder() {
  /** The recorder pages alive now: the only ones granted media. */
  const live = new Set()
  let ses

  const allowed = (contents, permission, url, mediaTypes) =>
    permission === "media" &&
    live.has(contents) &&
    url === PAGE_URL &&
    (mediaTypes === undefined || mediaTypes.every((type) => type === "video"))

  function recorderSession() {
    if (ses) return ses
    // In memory: nothing of it outlives the app.
    ses = session.fromPartition(PARTITION)
    ses.setPermissionRequestHandler((contents, permission, callback, details) =>
      callback(allowed(contents, permission, details.requestingUrl, details.mediaTypes)),
    )
    ses.setPermissionCheckHandler((contents, permission, _origin, details) =>
      allowed(contents, permission, details.requestingUrl, details.mediaType ? [details.mediaType] : undefined),
    )
    ses.setDevicePermissionHandler(() => false)
    ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== PAGE_URL }))
    ses.on("will-download", (event) => event.preventDefault())
    return ses
  }

  /**
   * @param {Electron.WebContentsView} view the page to film
   * @param {{ durationMs: number, signal: AbortSignal }} options
   * @param {(chunk: Buffer) => Promise<void>} sink called in order with each chunk
   * @returns {Promise<{ elapsedMs: number }>}
   */
  function record(view, { durationMs, signal }, sink) {
    if (signal.aborted) return Promise.reject(new Error("cancelled"))
    const target = view.webContents
    const bounds = view.getBounds()
    const factor = screen.getDisplayMatching(bounds)?.scaleFactor ?? 1
    const fit = Math.min(1, MAX_EDGE / Math.max(bounds.width * factor, bounds.height * factor, 1))
    const width = Math.max(2, Math.round(bounds.width * factor * fit))
    const height = Math.max(2, Math.round(bounds.height * factor * fit))
    const window = new BrowserWindow({
      show: false,
      width: 320,
      height: 240,
      focusable: false,
      skipTaskbar: true,
      title: "OpenScience visual recorder",
      webPreferences: {
        session: recorderSession(),
        preload: PRELOAD,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false,
      },
    })
    const contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: "deny" }))
    contents.on("will-navigate", (event) => event.preventDefault())
    live.add(contents)
    const disallow = allowTabCapture(target)

    return new Promise((resolve, reject) => {
      let written = Promise.resolve()
      let settled = false
      const own = (event) => event.sender === contents && event.senderFrame === contents.mainFrame
      const finish = (error, value) => {
        if (settled) return
        settled = true
        ipcMain.removeListener(CHUNK, onChunk)
        ipcMain.removeListener(DONE, onDone)
        ipcMain.removeListener(FAIL, onFail)
        signal.removeEventListener("abort", onAbort)
        if (!target.isDestroyed()) target.removeListener("destroyed", onGone)
        live.delete(contents)
        disallow()
        if (!window.isDestroyed()) window.destroy()
        if (error) reject(error)
        else resolve(value)
      }
      const fail = (error) => finish(error instanceof Error ? error : new Error(String(error)))
      const onChunk = (event, bytes) => {
        if (!own(event) || settled || !ArrayBuffer.isView(bytes)) return
        const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        written = written.then(() => sink(chunk))
        written.catch(fail)
      }
      const onDone = (event, info) => {
        if (!own(event)) return
        const elapsedMs = Number(info?.elapsedMs)
        written.then(() => finish(undefined, { elapsedMs: elapsedMs > 0 ? elapsedMs : durationMs }), fail)
      }
      const onFail = (event, message) => {
        if (own(event)) fail(new Error(`The recording failed: ${String(message).slice(0, 300)}`))
      }
      const onAbort = () => fail(new Error("cancelled"))
      const onGone = () => fail(new Error("The page or the recorder closed during the recording"))
      ipcMain.on(CHUNK, onChunk)
      ipcMain.on(DONE, onDone)
      ipcMain.on(FAIL, onFail)
      signal.addEventListener("abort", onAbort, { once: true })
      target.once("destroyed", onGone)
      contents.once("render-process-gone", onGone)
      window.once("closed", onGone)
      let timer
      const loaded = Promise.race([
        window.loadFile(PAGE),
        new Promise(
          (_, rejectLoad) => (timer = setTimeout(() => rejectLoad(new Error("The recorder did not start")), LOAD_MS)),
        ),
      ]).finally(() => clearTimeout(timer))
      loaded.then(() => {
        if (settled) return
        const sourceId = target.getMediaSourceId(contents)
        contents.send(START, { sourceId, durationMs, width, height })
      }, fail)
    })
  }

  function stop() {
    for (const contents of live) {
      const window = BrowserWindow.fromWebContents(contents)
      if (window && !window.isDestroyed()) window.destroy()
    }
    live.clear()
  }

  return { record, stop }
}
