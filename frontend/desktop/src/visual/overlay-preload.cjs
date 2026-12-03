// The overlay page's only bridge to the shell: cursor and mode updates in,
// one take-over request out. The callbacks get the payload, never the IPC event.
const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("visualOverlay", {
  onCursor(callback) {
    ipcRenderer.on("visual-overlay:cursor", (_event, value) => callback(value))
  },
  onMode(callback) {
    ipcRenderer.on("visual-overlay:mode", (_event, value) => callback(value))
  },
  takeOver() {
    ipcRenderer.send("visual-overlay:take-over")
  },
})
