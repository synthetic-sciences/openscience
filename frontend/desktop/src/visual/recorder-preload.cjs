// The hidden recorder window's whole job, run in its preload: film one visual
// page (a tab capture of the source id the shell passes) with MediaRecorder and
// stream the WebM to the shell. The page itself has no script and gets nothing.
const { ipcRenderer } = require("electron")

const CHUNK = "visual-recorder:chunk"
const DONE = "visual-recorder:done"
const FAIL = "visual-recorder:fail"
const TYPES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]

ipcRenderer.once("visual-recorder:start", async (_event, options) => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: options.sourceId,
          maxWidth: options.width,
          maxHeight: options.height,
          maxFrameRate: 30,
        },
      },
    })
    const mimeType = TYPES.find((type) => MediaRecorder.isTypeSupported(type))
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 })
    // Chunks go out in order, each once its bytes are read.
    let sent = Promise.resolve()
    let started = 0
    recorder.ondataavailable = (event) => {
      if (!event.data.size) return
      sent = sent.then(async () => ipcRenderer.send(CHUNK, new Uint8Array(await event.data.arrayBuffer())))
    }
    recorder.onerror = (event) => ipcRenderer.send(FAIL, String(event.error?.message ?? "the recording failed"))
    recorder.onstop = () => {
      const elapsedMs = performance.now() - started
      for (const track of stream.getTracks()) track.stop()
      sent.then(() => ipcRenderer.send(DONE, { elapsedMs }))
    }
    recorder.onstart = () => {
      started = performance.now()
      setTimeout(() => recorder.stop(), options.durationMs)
    }
    recorder.start(1000)
  } catch (error) {
    ipcRenderer.send(FAIL, String(error?.message ?? error))
  }
})
