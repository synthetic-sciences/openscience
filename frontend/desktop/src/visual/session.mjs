// The in-memory Chromium session each project's visual pages run in. Nothing
// here lets a page reach the network, the disk outside its root, a device or a
// download: requests outside the visual scheme are cancelled, the proxy points
// at a dead port, and every permission is refused but the recorder's tab
// capture of a page it is filming.
import { createHash } from "node:crypto"
import { session } from "electron"
import { VISUAL_SCHEME, serve } from "./files.mjs"
import { allowedVisualURL, tabCaptureAllowed } from "./policy.mjs"

// Chromium gives a custom scheme its own per-host origin, fetch and streaming
// only when it is registered privileged before the app is ready.
export function registerVisualScheme(protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: VISUAL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ])
}

const sessions = new Map()
/** Pages the recorder films now: the only ones whose session lets a tab capture through. */
const recording = new WeakSet()

/** Lets the recorder tab-capture `contents` until the returned function is called. */
export function allowTabCapture(contents) {
  recording.add(contents)
  return () => recording.delete(contents)
}

export function visualSession(projectDir, roots, libDir) {
  const known = sessions.get(projectDir)
  if (known) return known.session
  // A partition without the persistence prefix lives in memory and is gone on quit.
  const ses = session.fromPartition(`visual-${createHash("sha256").update(projectDir).digest("hex").slice(0, 32)}`)
  ses.protocol.handle(VISUAL_SCHEME, (request) => serve(roots, libDir, request.url))
  // No URL filter, so every scheme (http, https, ws, wss, file…) is seen.
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedVisualURL(details.url) }))
  ses.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(tabCaptureAllowed(permission, details, recording.has(contents))),
  )
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  ses.setSpellCheckerEnabled(false)
  ses.on("will-download", (event, item) => {
    event.preventDefault()
    item.cancel()
  })
  // A request that slipped past the filter goes to a closed port. "<-loopback>"
  // removes Chromium's implicit bypass for localhost, so loopback is proxied too.
  const ready = ses.setProxy({
    mode: "fixed_servers",
    proxyRules: "http=127.0.0.1:9;https=127.0.0.1:9;socks=127.0.0.1:9",
    proxyBypassRules: "<-loopback>",
  })
  // Observed by every load; this keeps a failure from going unhandled meanwhile.
  ready.catch(() => {})
  sessions.set(projectDir, { session: ses, ready })
  return ses
}

// Resolves once the session's proxy is in place and rejects if it could not be
// applied, so a page never loads without it.
export function visualSessionReady(projectDir) {
  return sessions.get(projectDir)?.ready ?? Promise.resolve()
}
