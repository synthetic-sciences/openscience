// Website tabs: per conversation, sandboxed WebContentsViews in the one web
// session (web-session.mjs), with no preload. A conversation keeps at most six
// (web-tabs.mjs); a new one closes the least recently used tab not on screen,
// and the caller tells the agent. A tab idle off screen for 15 minutes unloads:
// it keeps its address and title and reloads when shown or driven. Pop-ups
// keep window.opener (sign-in pop-ups post back to it) and become tabs of the
// opener's conversation. Off screen, a tab the agent drives is parked like a
// visual page (parking.mjs). Electron's classes come in as `electron`, so the
// module is tested from bun; Electron itself is proven in the smoke.
import { createParking, visible } from "./parking.mjs"
import { LOAD_TIMEOUT_CODE, pageOnScreen } from "./policy.mjs"
import { refusedURL } from "./web-policy.mjs"

const LOAD_TIMEOUT_MS = 30_000
const SWEEP_MS = 60_000

// Apps that already answer client-certificate requests for website tabs.
const certificateApps = new WeakSet()
// The web sessions whose webContents never present a client certificate.
const webSessions = new WeakSet()

/** The preferences of every website tab, pop-ups included; `session` is the web session. */
export function webTabPreferences(session) {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    plugins: false,
    spellcheck: false,
    // The agent's loads never take the keyboard from the workspace.
    focusOnNavigation: false,
    session,
  }
}

// A navigation a website tab never makes: local schemes and names (the web
// session's request policy also checks resolved addresses and the sidecar).
// Frames may also be about:blank or about:srcdoc, which refusedURL refuses.
function navigationRefused(url, isMainFrame) {
  if (!isMainFrame && (url === "about:blank" || url === "about:srcdoc")) return false
  return refusedURL(url) !== undefined
}

// Electron picks the first client certificate when nobody answers; a website
// tab presents none. Installed once per app.
function refuseClientCertificates(app) {
  if (certificateApps.has(app)) return
  certificateApps.add(app)
  app.on("select-client-certificate", (event, contents, _url, _list, callback) => {
    if (!webSessions.has(contents?.session)) return
    event.preventDefault()
    callback()
  })
}

/**
 * @typedef {{ id: string, url: string, title: string, loaded: boolean, signedIn: boolean }} WebTab
 *
 * `web` is the web session (webSession(), made once with the real gate);
 * `policy` a createTabPolicy(); `parking(sessionID)` a visible window to park a
 * driven tab in; `onAdopt(sessionID, openerContents, popupContents)` hears of
 * each pop-up; `signedIn(url)` whether the person signed in to that site;
 * `electron` is `{ WebContentsView, View, app }`.
 *
 * @param {{
 *   web: { session: object },
 *   policy: ReturnType<typeof import("./web-tabs.mjs").createTabPolicy>,
 *   hostWindow: any,
 *   parking?: (sessionID: string) => any,
 *   onAdopt?: (sessionID: string, opener: any, popup: any) => void,
 *   signedIn?: (url: string) => boolean,
 *   electron: { WebContentsView: any, View: any, app: any },
 *   loadMs?: number,
 * }} options
 */
export function createWebPages({
  web,
  policy,
  hostWindow,
  parking = () => undefined,
  onAdopt = () => {},
  signedIn = () => false,
  electron,
  loadMs = LOAD_TIMEOUT_MS,
}) {
  const { WebContentsView, View, app } = electron
  webSessions.add(web.session)
  refuseClientCertificates(app)

  // sessionID -> { next (the number of the next tab id), tabs: Map<tabId, tab> }
  // tab: { id, sessionID, view (undefined while unloaded), url, title (kept while unloaded),
  // window (where the person sees it), parent (where it is now), bounds, onClosed,
  // rendering (withRendering calls in flight), parked, reloading }
  const conversations = new Map()

  function* allTabs() {
    for (const conversation of conversations.values()) yield* conversation.tabs.values()
  }

  const { place, park, unpark, dispose } = createParking({
    hostWindow,
    parking,
    View,
    pages: allTabs,
    current: (sessionID, tab) => conversations.get(sessionID)?.tabs.get(tab.id) === tab,
  })

  function find(sessionID, tabId) {
    return conversations.get(sessionID)?.tabs.get(tabId)
  }

  function get(sessionID, tabId) {
    const tab = find(sessionID, tabId)
    if (!tab) throw new Error(`No website tab ${tabId} in session ${sessionID}`)
    return tab
  }

  function touch(tab) {
    policy.touch(tab.sessionID, tab.id, { onScreen: pageOnScreen(tab) })
  }

  // What every website webContents gets, pop-ups included.
  function prepare(tab, contents) {
    // WebRTC never sends UDP outside a proxy, so a page can't learn local addresses.
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")
    // Electron's default picks the first device; a website tab picks none.
    contents.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault()
      callback("")
    })
    const guard = (event) => {
      if (navigationRefused(event.url, event.isMainFrame)) event.preventDefault()
    }
    contents.on("will-navigate", guard)
    contents.on("will-frame-navigate", guard)
    contents.on("will-redirect", guard)
    // A pop-up keeps its opener: Electron makes its contents, which become a tab here.
    contents.setWindowOpenHandler(() => ({
      action: "allow",
      createWindow: (options) => {
        const { tabId } = adopt(tab.sessionID, options.webContents, tab.id)
        return get(tab.sessionID, tabId).view.webContents
      },
    }))
    // Closed by its page (a sign-in pop-up closing itself) or by Chromium: the tab goes.
    contents.once("destroyed", () => {
      if (tab.view?.webContents === contents && find(tab.sessionID, tab.id) === tab) close(tab.sessionID, tab.id)
    })
  }

  function host(tab, webContents) {
    const options = { webPreferences: webTabPreferences(web.session) }
    if (webContents) options.webContents = webContents
    tab.view = new WebContentsView(options)
    prepare(tab, tab.view.webContents)
  }

  // A new tab in the conversation, after closing the one the policy names.
  function add(sessionID, webContents) {
    const evicted = policy.admit(sessionID).evict
    if (evicted !== undefined) close(sessionID, evicted)
    let conversation = conversations.get(sessionID)
    if (!conversation) conversations.set(sessionID, (conversation = { next: 1, tabs: new Map() }))
    const tab = {
      id: `w${conversation.next++}`,
      sessionID,
      view: undefined,
      url: "",
      title: "",
      window: undefined,
      parent: undefined,
      bounds: undefined,
      onClosed: undefined,
      rendering: 0,
      parked: undefined,
      reloading: undefined,
    }
    conversation.tabs.set(tab.id, tab)
    host(tab, webContents)
    touch(tab)
    return evicted === undefined ? { tabId: tab.id } : { tabId: tab.id, closed: evicted }
  }

  function open(sessionID) {
    return add(sessionID, undefined)
  }

  // A pop-up of `openerTabId`: its use of the opener counts, so the opener is
  // not the tab that makes room for it.
  function adopt(sessionID, webContents, openerTabId) {
    const opener = find(sessionID, openerTabId)
    if (opener) touch(opener)
    const result = add(sessionID, webContents)
    onAdopt(sessionID, opener?.view?.webContents, webContents)
    return result
  }

  function list(sessionID) {
    const conversation = conversations.get(sessionID)
    if (!conversation) return []
    return [...conversation.tabs.values()].map((tab) => {
      const contents = tab.view?.webContents
      const live = Boolean(contents) && !contents.isDestroyed()
      const url = live ? contents.getURL() : tab.url
      return { id: tab.id, url, title: live ? contents.getTitle() : tab.title, loaded: live, signedIn: signedIn(url) }
    })
  }

  // The tab's webContents, for the DevTools-Protocol executor; undefined when
  // there is no such tab or it is unloaded (withRendering reloads it).
  function contents(sessionID, tabId) {
    const contents = find(sessionID, tabId)?.view?.webContents
    return contents && !contents.isDestroyed() ? contents : undefined
  }

  async function navigate(tab, url) {
    const contents = tab.view.webContents
    /** @type {number | undefined} */
    let status
    const committed = (_event, _url, code) => {
      status = code
    }
    contents.on("did-navigate", committed)
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Stop the load so it does not keep running behind the rejection.
        if (!contents.isDestroyed()) contents.stop()
        reject(
          Object.assign(new Error("The page did not finish loading within 30 seconds"), { code: LOAD_TIMEOUT_CODE }),
        )
      }, loadMs)
    })
    try {
      await Promise.race([contents.loadURL(url), timeout])
    } finally {
      clearTimeout(timer)
      contents.removeListener("did-navigate", committed)
    }
    return { url: contents.getURL(), title: contents.getTitle(), status }
  }

  // An unloaded tab gets a new view and its last address again. Concurrent
  // callers share one reload; a failed load leaves the page Chromium shows.
  function reload(tab) {
    if (tab.view) return tab.reloading ?? Promise.resolve()
    host(tab, undefined)
    const url = tab.url
    if (!url) return Promise.resolve()
    tab.reloading = navigate(tab, url)
      .catch(() => undefined)
      .finally(() => {
        tab.reloading = undefined
      })
    return tab.reloading
  }

  async function load(sessionID, tabId, url) {
    const tab = get(sessionID, tabId)
    if (!tab.view) host(tab, undefined)
    touch(tab)
    return navigate(tab, url)
  }

  function unwatch(tab) {
    if (tab.onClosed && tab.window && !tab.window.isDestroyed()) tab.window.removeListener("closed", tab.onClosed)
    tab.onClosed = undefined
  }

  // Out of the person's window; a tab the agent is rendering stays painting, parked.
  function release(tab) {
    unwatch(tab)
    tab.window = undefined
    if (tab.rendering > 0) park(tab.sessionID, tab)
    else {
      unpark(tab)
      place(tab, undefined)
    }
    touch(tab)
  }

  // Shows the tab in `window`; the conversation's other tab there, if any, leaves it.
  function attach(sessionID, tabId, window, rect) {
    const tab = get(sessionID, tabId)
    for (const other of conversations.get(sessionID).tabs.values()) if (other !== tab && other.window) release(other)
    void reload(tab)
    if (tab.window !== window) {
      unwatch(tab)
      tab.window = window
      // The window closing under the tab takes it out of the window; the tab stays.
      tab.onClosed = () => {
        if (find(sessionID, tabId) !== tab || tab.window !== window) return
        tab.onClosed = undefined
        if (tab.parent === window) tab.parent = undefined
        release(tab)
      }
      window.once("closed", tab.onClosed)
    }
    tab.bounds = rect
    unpark(tab)
    place(tab, window, rect)
    touch(tab)
  }

  function detach(sessionID) {
    const conversation = conversations.get(sessionID)
    if (!conversation) return
    for (const tab of conversation.tabs.values()) if (tab.window) release(tab)
  }

  // Runs `fn` with the tab loaded and painting: a tab not in a visible window
  // is parked. While any call is in flight the tab counts as on screen (no
  // unloading or closing for room); the last call to finish takes it back
  // where it belongs (its window, or out of every window).
  async function withRendering(sessionID, tabId, fn) {
    const tab = get(sessionID, tabId)
    tab.rendering++
    touch(tab)
    try {
      await reload(tab)
      if (find(sessionID, tabId) !== tab) throw new Error(`Website tab ${tabId} was closed`)
      if (!visible(tab.window) && !tab.parked && tab.parent !== hostWindow) park(sessionID, tab)
      return await fn(tab.view)
    } finally {
      tab.rendering--
      if (find(sessionID, tabId) === tab && tab.rendering === 0) {
        if (tab.parent !== tab.window || tab.parked) {
          unpark(tab)
          place(tab, tab.window)
        }
        touch(tab)
      }
    }
  }

  // Whether the person can see the tab now: attached to a window that is shown and not minimised.
  function isAttached(sessionID, tabId) {
    const tab = find(sessionID, tabId)
    return Boolean(tab) && visible(tab.window)
  }

  // Takes the tab out of every window and closes its webContents.
  function discard(tab) {
    unpark(tab)
    place(tab, undefined)
    const view = tab.view
    tab.view = undefined
    if (view && !view.webContents.isDestroyed()) view.webContents.close()
  }

  function unload(sessionID, tabId) {
    const tab = find(sessionID, tabId)
    if (!tab?.view || tab.rendering > 0 || tab.window) return
    const contents = tab.view.webContents
    if (!contents.isDestroyed()) {
      tab.url = contents.getURL()
      tab.title = contents.getTitle()
    }
    discard(tab)
  }

  function close(sessionID, tabId) {
    const conversation = conversations.get(sessionID)
    const tab = conversation?.tabs.get(tabId)
    if (!tab) return
    // The conversation stays (with no tabs) so its tab ids are not reused.
    conversation.tabs.delete(tabId)
    policy.remove(sessionID, tabId)
    unwatch(tab)
    tab.window = undefined
    discard(tab)
  }

  // The conversation is gone: its tabs close and its tab numbering starts again.
  function forget(sessionID) {
    const conversation = conversations.get(sessionID)
    if (!conversation) return
    for (const tabId of [...conversation.tabs.keys()]) close(sessionID, tabId)
    conversations.delete(sessionID)
  }

  // One idle pass; the timer runs it every minute.
  function sweep() {
    for (const { sessionID, tabId } of policy.unloads()) unload(sessionID, tabId)
  }

  const timer = setInterval(sweep, SWEEP_MS)
  timer.unref()

  function stop() {
    clearInterval(timer)
    for (const sessionID of [...conversations.keys()]) forget(sessionID)
    dispose()
  }

  return {
    open,
    adopt,
    list,
    contents,
    load,
    attach,
    detach,
    withRendering,
    isAttached,
    close,
    forget,
    sweep,
    stop,
  }
}
