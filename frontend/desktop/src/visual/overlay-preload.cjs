// The overlay page's only bridge to the shell: cursor, mode and still updates
// in; a take-over request and "the still is drawn" out. The callbacks get the payload, never the IPC event.
const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("visualOverlay", {
  onCursor(callback) {
    ipcRenderer.on("visual-overlay:cursor", (_event, value) => callback(value))
  },
  onMode(callback) {
    ipcRenderer.on("visual-overlay:mode", (_event, value) => callback(value))
  },
  onFreeze(callback) {
    ipcRenderer.on("visual-overlay:freeze", (_event, value) => callback(value))
  },
  stillShown(token) {
    ipcRenderer.send("visual-overlay:still", token)
  },
  takeOver() {
    ipcRenderer.send("visual-overlay:take-over")
  },
  forward(input) {
    ipcRenderer.send("visual-overlay:forward", input)
  },
})
