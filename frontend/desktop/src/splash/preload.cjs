const { contextBridge, ipcRenderer } = require("electron")

if (
  location.protocol === "file:" &&
  location.pathname.endsWith("/splash.html") &&
  new URLSearchParams(location.search).get("state") === "failure"
) {
  contextBridge.exposeInMainWorld("startupRecovery", {
    details: () => ipcRenderer.invoke("openscience:startup", "details"),
    copy: () => ipcRenderer.invoke("openscience:startup", "copy"),
    restart: () => ipcRenderer.invoke("openscience:startup", "restart"),
    quit: () => ipcRenderer.invoke("openscience:startup", "quit"),
  })
}
