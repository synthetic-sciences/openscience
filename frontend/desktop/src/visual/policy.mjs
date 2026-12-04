// Pure rules for the visual pages: which pages to destroy, which URLs a visual
// session may request, where a page may navigate, and which root ids a page
// still holds. No "electron" import: the module is tested from bun.
import { VISUAL_SCHEME } from "./files.mjs"

export const IDLE_MS = 15 * 60_000
export const MAX_PAGES = 4
// The code on the error a page load rejects with when it runs out its 30 s.
export const LOAD_TIMEOUT_CODE = "VISUAL_LOAD_TIMEOUT"
export const LOAD_TIMEOUT_MS = 30_000

// What a website tab or pop-up shows when the person refused its first page:
// a plain page (the tab's view would otherwise stay blank, or black).
export const NOT_OPENED_PAGE =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(
    '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Not opened</title>' +
      '<body style="margin:0;height:100vh;display:grid;place-items:center;font:14px system-ui,sans-serif;opacity:.7">' +
      "<p>Not opened: the site was not approved.</p></body>",
  )

// Loads `url` into `contents` (a webContents), for visual pages and website
// tabs alike. A load that runs out its time is stopped, so it does not keep
// running behind the rejection, then rejected with LOAD_TIMEOUT_CODE.
export async function loadWithin(contents, url, ms = LOAD_TIMEOUT_MS) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!contents.isDestroyed()) contents.stop()
      reject(Object.assign(new Error("The page did not finish loading within 30 seconds"), { code: LOAD_TIMEOUT_CODE }))
    }, ms)
  })
  try {
    await Promise.race([contents.loadURL(url), timeout])
  } finally {
    clearTimeout(timer)
  }
}

// Pages destroyed by the sweep: those idle and off screen, then the least
// recently used off-screen pages beyond `max`. A page on screen is never chosen.
export function createPagePolicy({ now = Date.now, idleMs = IDLE_MS, max = MAX_PAGES } = {}) {
  // Insertion order is recency: touch() moves a page to the end.
  const pages = new Map()
  return {
    touch(sessionID, { onScreen }) {
      pages.delete(sessionID)
      pages.set(sessionID, { last: now(), onScreen })
    },
    forget(sessionID) {
      pages.delete(sessionID)
    },
    evictions() {
      const t = now()
      const out = []
      for (const [id, page] of pages) if (!page.onScreen && t - page.last >= idleMs) out.push(id)
      let live = pages.size - out.length
      for (const [id, page] of pages) {
        if (live <= max) break
        if (page.onScreen || out.includes(id)) continue
        out.push(id)
        live--
      }
      return out
    },
  }
}

// A page counts as on screen, and so is never evicted, while the person sees it
// in a window or while the agent has it rendering for a capture.
export function pageOnScreen({ window, rendering }) {
  return Boolean(window) || rendering > 0
}

const ALLOWED_SCHEMES = new Set([VISUAL_SCHEME + ":", "blob:", "data:"])

// The one permission a visual page ever gives: Chromium asks the filmed page's
// session for "media", with no media types and the recorder's file origin, when
// the recorder (recorder.mjs) tab-captures it. Only while that page is being
// recorded; a page's own request for a camera or microphone names its type.
export function tabCaptureAllowed(permission, details, recording) {
  return (
    permission === "media" &&
    recording === true &&
    details?.securityOrigin === "file:///" &&
    Array.isArray(details.mediaTypes) &&
    details.mediaTypes.length === 0
  )
}

// Every request of a visual session passes through this; anything that could
// reach the network or the disk outside the protocol handler is cancelled.
export function allowedVisualURL(url) {
  if (url === "about:blank") return true
  const colon = url.indexOf(":")
  if (colon < 1) return false
  return ALLOWED_SCHEMES.has(url.slice(0, colon + 1).toLowerCase())
}

// The URL parser gives a non-special scheme an opaque "null" origin, so the
// origin of a visual URL is assembled from its scheme and root id.
function visualOrigin(url) {
  const inner = url.startsWith("blob:") ? url.slice("blob:".length) : url
  let parsed
  try {
    parsed = new URL(inner)
  } catch {
    return
  }
  if (parsed.protocol !== VISUAL_SCHEME + ":" || !parsed.host) return
  return `${parsed.protocol}//${parsed.host}`
}

export function allowedNavigation(target, current, isMainFrame) {
  if (!isMainFrame && (target === "about:blank" || target === "about:srcdoc")) return true
  const origin = visualOrigin(target)
  return origin !== undefined && origin === visualOrigin(current)
}

// Run in the shell's isolated world of each visual document (dom-ready). A
// visual's responses carry Connection-Allowlist: (response-origin) (files.mjs),
// and Chromium fails a navigation out of that list before Electron's
// navigation throttle runs: no will-navigate, and the page is replaced by an
// error page. So the page's own navigations (a link, a form, a script's
// location) out of its root are stopped here, at the Navigation API, before
// any request; the page stays as it was. An http(s) one is then asked for
// through window.open, which reaches the window-open handler (pages.mjs): it
// offers the link only after a click or key press (the activation check) and
// always denies the window. A form POST out of the root is offered the same
// way: as a GET link to its action, without its body (window.open cannot
// carry one). Compared by scheme and host, as visualOrigin does (a custom
// scheme's URL.origin can be "null").
export const OUTSIDE_NAVIGATION = `(() => {
  const key = Symbol.for("openscience.outside-navigation")
  const nav = window.navigation
  if (window[key]) return true
  if (!nav) return false
  window[key] = true
  const own = window.location.protocol + "//" + window.location.host
  nav.addEventListener("navigate", (event) => {
    let target
    try {
      target = new URL(event.destination.url)
    } catch {
      return
    }
    if (target.protocol + "//" + target.host === own || !event.cancelable) return
    event.preventDefault()
    if (target.protocol === "https:" || target.protocol === "http:") window.open(target.href, "_blank", "noopener")
  })
  return true
})()`

// Root ids are shared: registering a folder twice returns the same id, so a
// root is revoked only when the last page holding it goes.
export function createRootLedger(roots) {
  const held = new Map()
  return {
    hold(sessionID, id) {
      let ids = held.get(sessionID)
      if (!ids) held.set(sessionID, (ids = new Set()))
      ids.add(id)
    },
    release(sessionID) {
      const ids = held.get(sessionID)
      held.delete(sessionID)
      if (!ids) return
      for (const id of ids) {
        let shared = false
        for (const other of held.values()) if (other.has(id)) shared = true
        if (!shared) roots.revoke(id)
      }
    },
  }
}
