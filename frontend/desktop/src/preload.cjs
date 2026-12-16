const { contextBridge, ipcRenderer, webFrame } = require("electron")

// The main process checks the sending window and frame. No generic IPC or
// filesystem access is exposed, and remote workspace windows have no preload.
// The visual bridge exists only when the shell started the visual engine, which
// it tells a local window through this argument.
const visual = process.argv.includes("--openscience-visual-engine")
  ? {
      websitesOnly: process.argv.includes("--openscience-visual-web-only"),
      report: (state) => ipcRenderer.send("openscience:visual-report", state),
      control: (sessionID, action, file) => ipcRenderer.invoke("openscience:visual-control", sessionID, action, file),
      open: (sessionID, directory, file) => ipcRenderer.invoke("openscience:visual-open", sessionID, directory, file),
      exportAs: (sessionID, kind, options) => ipcRenderer.invoke("openscience:visual-export", sessionID, kind, options),
      web: (sessionID, action, args) => ipcRenderer.invoke("openscience:browser-web", sessionID, action, args),
      browserMenu: (request) => ipcRenderer.invoke("openscience:browser-menu", request),
      signOut: () => ipcRenderer.invoke("openscience:browser-sign-out"),
      profile: () => ipcRenderer.invoke("openscience:browser-profile"),
      selectProfile: (name) => ipcRenderer.invoke("openscience:browser-select-profile", name),
      onState: (callback) => {
        const listener = (_event, state) => callback(state)
        ipcRenderer.on("openscience:visual-state", listener)
        return () => ipcRenderer.removeListener("openscience:visual-state", listener)
      },
      zoomFactor: () => webFrame.getZoomFactor(),
      tracing: () => process.argv.includes("--openscience-visual-trace"),
    }
  : undefined

contextBridge.exposeInMainWorld("openscienceDesktop", {
  openWorkspace: (url) => ipcRenderer.invoke("openscience:open-workspace", url),
  ...(visual ? { visual } : {}),
})
