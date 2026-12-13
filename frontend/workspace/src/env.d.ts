/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OPENSCIENCE_VERSION?: string
  readonly VITE_OPENSCIENCE_SERVER_HOST: string
  readonly VITE_OPENSCIENCE_SERVER_PORT: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface Window {
  openscienceDesktop?: {
    openWorkspace(url: string): Promise<boolean>
    /** Present only when the desktop shell started its visual engine: the Browser pane's visuals and website tabs. */
    visual?: import("./atlas/visual/bridge").VisualBridge
  }
  __OPENSCIENCE_BASE_URL__?: string
}
