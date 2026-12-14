// The one Chromium session every website tab runs in, shared by all projects.
// It is persistent only when a keyring encrypts its cookies (web-policy.mjs).
// Every request passes the request policy: local schemes, local names, the
// sidecar and private addresses are cancelled, and frames go to the gate,
// which may hold them for the person's answer. No permission is ever given.
import { safeStorage, session } from "electron"
import { createRequestPolicy, createUpgrades, webPartition } from "./web-policy.mjs"

let memo

function storageBackend() {
  try {
    if (process.platform !== "linux") return safeStorage.isEncryptionAvailable?.() ? "native" : "unknown"
    return safeStorage.getSelectedStorageBackend()
  } catch {
    return "unknown"
  }
}

/**
 * @param {{ profile: string, sidecar: () => string | undefined, gate: { request(details: unknown): Promise<{ cancel: boolean }>, download(item: unknown, contents: unknown): void } }} options
 * @returns {{ session: import("electron").Session, persistent: boolean, backend: string, upgrades: ReturnType<typeof createUpgrades> }}
 */
export function webSession({ profile, sidecar, gate }) {
  if (memo) return memo
  const backend = storageBackend()
  const { partition, persistent } = webPartition(backend, process.platform, profile)
  const ses = session.fromPartition(partition)
  // Never change the user agent or the client hints of this session. Google
  // refuses sign-in from a browser that poses as another: the same window signs
  // in with Electron's own user agent and is refused with a Chrome one.
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  ses.setSpellCheckerEnabled(false)
  ses.on("will-download", (_event, item, contents) => gate.download(item, contents))
  // http navigations go to https first (web-policy.mjs); the tabs report their loads to it.
  const upgrades = createUpgrades()
  const check = createRequestPolicy({
    sidecar,
    upgrades,
    // Through the session each time, so lookups follow its network context.
    resolve: async (host) => (await ses.resolveHost(host)).endpoints.map((endpoint) => endpoint.address),
    gate,
  })
  // No URL filter, so every scheme is seen.
  ses.webRequest.onBeforeRequest((details, callback) => {
    check(details).then(callback, () => callback({ cancel: true }))
  })
  // An upgraded https navigation that has had no answer for UPGRADE_STALL_MS
  // (port 443 dropping packets) is stopped by its tab (web-pages.mjs), whose
  // failure then falls back to http, asked about as insecure. Any answer
  // (headers, a redirect) keeps it on https, however slow the rest.
  const answers = { urls: ["https://*/*"], types: /** @type {["mainFrame"]} */ (["mainFrame"]) }
  ses.webRequest.onHeadersReceived(answers, (details, callback) => {
    upgrades.responded(details)
    callback({})
  })
  ses.webRequest.onBeforeRedirect(answers, (details) => upgrades.responded(details))
  memo = { session: ses, persistent, backend, upgrades }
  return memo
}
