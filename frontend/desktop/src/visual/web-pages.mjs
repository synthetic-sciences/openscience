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
import { LOAD_TIMEOUT_MS, NOT_OPENED_PAGE, loadWithin, pageOnScreen } from "./policy.mjs"
import { refusedURL } from "./web-policy.mjs"
import { traceView } from "./trace.mjs"

const SWEEP_MS = 60_000
// Chromium's code for a stopped load: what a stalled upgrade's stop is, to createUpgrades.
const ERR_ABORTED = -3
// Chromium's code for a request the gate cancelled.
const ERR_BLOCKED_BY_CLIENT = -20
// The longest an upgrade's fallback waits for the stopped load to settle.
const SETTLE_MS = 2_000

// Apps that already answer client-certificate requests for website tabs.
const certificateApps = new WeakSet()
// The web sessions whose webContents never present a client certificate.
const webSessions = new WeakSet()

/**
 * The preferences of every website tab; `session` is the web session. A
 * pop-up gets them without `session` (it runs in its opener's) through the
 * window-open handler's answer: Electron makes the pop-up's contents itself.
 */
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

// The preferences Electron gives a pop-up's contents when it makes them.
function popupPreferences() {
  const { session: _session, ...preferences } = webTabPreferences(undefined)
  return preferences
}

// A navigation a website tab never makes: local schemes and names, and the
// sidecar (the web session's request policy also checks resolved addresses).
// A frame may also be about:srcdoc, which refusedURL refuses (it allows only
// about:blank of the about: URLs).
function navigationRefused(url, isMainFrame, sidecar) {
  if (!isMainFrame && url === "about:srcdoc") return false
  return refusedURL(url, sidecar) !== undefined
}

// A pop-up's first address: window.open() with no URL asks for "" or about:blank.
function popupRefused(url, sidecar) {
  if (url === "" || url === "about:blank") return false
  return refusedURL(url, sidecar) !== undefined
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
 * `sidecar()` the app's own server address (never reached from a tab);
 * `onRebuild(sessionID, before, after)` hears that an unloaded tab's page was
 * rebuilt in new contents; `onChange(sessionID)` hears that the conversation's tab list changed (a tab
 * added, closed, unloaded or reloaded, or its address or title changed);
 * `onViewAdded(window)` runs after a tab's view goes into a window, on top of its views;
 * `refused(contents)` the address of the tab's last navigation the gate refused (gate.lastRefused);
 * `onContents(sessionID, tabId, contents)` gets each tab's contents once (person-sites.mjs watches them);
 * `electron` is `{ WebContentsView, View, app }`.
 *
 * @param {{
 *   web: { session: object, upgrades?: ReturnType<typeof import("./web-policy.mjs").createUpgrades> },
 *   policy: ReturnType<typeof import("./web-tabs.mjs").createTabPolicy>,
 *   hostWindow: any,
 *   parking?: (sessionID: string) => any,
 *   onAdopt?: (sessionID: string, opener: any, popup: any) => void,
 *   onRebuild?: (sessionID: string, before: any, after: any) => void,
 *   signedIn?: (url: string) => boolean,
 *   sidecar?: () => string | undefined,
 *   onChange?: (sessionID: string) => void,
 *   onViewAdded?: (window: any) => void,
 *   refused?: (contents: any) => string | undefined,
 *   onContents?: (sessionID: string, tabId: string, contents: any) => void,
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
  onRebuild = () => {},
  signedIn = () => false,
  sidecar = () => undefined,
  onChange = () => {},
  onViewAdded = () => {},
  refused = () => undefined,
  onContents = () => {},
  electron,
  loadMs = LOAD_TIMEOUT_MS,
}) {
  const { WebContentsView, View, app } = electron
  webSessions.add(web.session)
  refuseClientCertificates(app)

  // sessionID -> the number of its next tab id; kept after forget(), so an old
  // id never names a new tab.
  const counters = new Map()
  // sessionID -> { tabs: Map<tabId, tab> }
  // tab: { id, sessionID, view (undefined while unloaded), url, title (kept while unloaded),
  // window (where the person sees it), parent (where it is now), bounds, onClosed,
  // rendering (withRendering calls in flight), parked, reloading, previous }
  const conversations = new Map()

  function* allTabs() {
    for (const conversation of conversations.values()) yield* conversation.tabs.values()
  }

  const { place, park, unpark, paint, settle, dispose } = createParking({
    hostWindow,
    parking,
    View,
    pages: allTabs,
    current: (sessionID, tab) => conversations.get(sessionID)?.tabs.get(tab.id) === tab,
    onAdded: onViewAdded,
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

  function changed(sessionID) {
    try {
      onChange(sessionID)
    } catch {
      // A broken listener never breaks the tabs.
    }
  }

  // contents -> the http load an https upgrade that failed fell back to.
  const fallbacks = new WeakMap()
  // The contents whose upgrade fallback has not started loading yet.
  const falling = new WeakSet()

  /**
   * An http navigation upgraded to https (web-policy.mjs) that fails falls
   * back to its http address, whoever started it; that address is then a site
   * of its own (asked about, marked insecure). A committed load ends its upgrade.
   */
  function upgradeFallback(contents) {
    const upgrades = web.upgrades
    if (!upgrades) return
    contents.on("did-navigate", (_event, url) => upgrades.committed(url, contents.id))
    const fallBack = (http) => {
      // Falling back until the http load has started: the agent's command
      // waits through it (web-cdp settleAfter), so its question is the command's.
      falling.add(contents)
      const started = () => falling.delete(contents)
      // After the failed load has settled: Electron rejects its loadURL from
      // did-stop-loading, so that comes first; then one turn for its handlers.
      const settled = new Promise((resolve) => {
        if (!contents.isLoading()) return resolve(undefined)
        const timer = setTimeout(done, SETTLE_MS)
        function done() {
          clearTimeout(timer)
          contents.removeListener("did-stop-loading", done)
          resolve(undefined)
        }
        contents.on("did-stop-loading", done)
      })
      const load = settled
        .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
        .then(() => {
          if (contents.isDestroyed()) throw new Error("The tab closed")
          contents.once("did-start-loading", started)
          return loadWithin(contents, http, loadMs)
        })
        .finally(() => {
          started()
          if (!contents.isDestroyed()) contents.removeListener("did-start-loading", started)
        })
      load.catch(() => {})
      fallbacks.set(contents, load)
    }
    // An upgrade of this tab with no answer in time falls back here: Electron
    // emits no did-fail-load for a navigation stopped before it commits (its
    // load rejects as ERR_FAILED), so the fallback is set first, then the stop.
    const id = contents.id
    const unstall = upgrades.onStall?.((tab, url) => {
      if (tab !== id || contents.isDestroyed()) return
      const http = upgrades.failed(url, ERR_ABORTED, id)
      if (http) fallBack(http)
      contents.stop()
    })
    // A closed tab's upgrades wait for nothing more.
    contents.once("destroyed", () => {
      unstall?.()
      upgrades.drop?.(id)
    })
    contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
      if (!isMainFrame) return
      const http = upgrades.failed(url, code, contents.id)
      if (http) fallBack(http)
    })
  }

  // What every website webContents gets, pop-ups included.
  function prepare(tab, contents, warmed) {
    // WebRTC never sends UDP outside a proxy, so a page can't learn local addresses.
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp")
    // Electron's default picks the first device; a website tab picks none.
    contents.on("select-bluetooth-device", (event, _devices, callback) => {
      event.preventDefault()
      callback("")
    })
    const guard = (event) => {
      if (navigationRefused(event.url, event.isMainFrame, sidecar())) event.preventDefault()
    }
    contents.on("will-navigate", guard)
    contents.on("will-frame-navigate", guard)
    contents.on("will-redirect", guard)
    upgradeFallback(contents)
    // Chromium records the warm-up document in this view's history. Drop just
    // that entry as soon as the first real page (or its error page) commits.
    const clearBlank = () => {
      if (!warmed || contents.isDestroyed()) return
      const history = contents.navigationHistory
      if (!history?.canGoBack?.()) return
      if (history.getEntryAtIndex?.(0)?.url === "about:blank") history.removeEntryAtIndex?.(0)
      warmed = false
    }
    // The address and title the tab list shows, kept for when the tab unloads.
    const committed = () => {
      if (tab.contents !== contents || contents.isDestroyed()) return
      clearBlank()
      // The plain page for a refused first page: the tab keeps the address it had.
      if (contents.getURL() === NOT_OPENED_PAGE) return
      tab.url = contents.getURL()
      tab.title = contents.getTitle()
      changed(tab.sessionID)
    }
    contents.on("did-navigate", committed)
    // Watched for the pages the person opens themselves (person-sites.mjs).
    onContents(tab.sessionID, tab.id, contents)
    // Its first page refused by the gate (stopped, then cancelled, B7):
    // nothing ever committed, so the tab shows a plain "Not opened" page
    // instead of nothing. A load stopped or timed out for another reason does not.
    let shown = false
    contents.on("did-navigate", () => (shown = true))
    // Measured in Electron 44 (screen check): the gate's stop of a held first
    // navigation emits neither did-fail-load nor did-fail-provisional-load,
    // only did-stop-loading, after the gate recorded the refusal. A stopped
    // navigation (ERR_ABORTED) never commits an error page, so it never comes
    // the provisional way; a request the gate cancelled (ERR_BLOCKED_BY_CLIENT,
    // -20) does.
    let placing = false
    const notOpened = () => {
      clearBlank()
      if (shown || placing || !refused(contents)) return
      placing = true
      setTimeout(() => {
        placing = false
        if (shown || contents.isDestroyed() || contents.isLoading?.() || !refused(contents)) return
        contents.loadURL(NOT_OPENED_PAGE).catch(() => {})
      }, 0)
    }
    contents.on("did-stop-loading", notOpened)
    contents.on("did-fail-provisional-load", (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code === ERR_BLOCKED_BY_CLIENT) notOpened()
    })
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (isMainFrame) committed()
    })
    contents.on("page-title-updated", committed)
    // A pop-up keeps its opener: Electron makes its contents with the website
    // tab preferences (it ignores any given to a view around existing
    // contents), and they become a tab here. One refused, or with no room
    // that spares its opener, never opens.
    contents.setWindowOpenHandler((details) => {
      if (popupRefused(details.url, sidecar())) return { action: "deny" }
      if (policy.admit(tab.sessionID, tab.id).refuse) return { action: "deny" }
      return {
        action: "allow",
        overrideBrowserWindowOptions: { webPreferences: popupPreferences() },
        createWindow: (options) => {
          const { tabId } = adopt(tab.sessionID, options.webContents, tab.id)
          return get(tab.sessionID, tabId).contents
        },
      }
    })
    // Closed by its page (a sign-in pop-up closing itself) or by Chromium: the tab goes.
    // Compared with the contents kept on the tab: Electron's view no longer
    // returns them by the time this runs. An unload clears tab.contents first.
    contents.once("destroyed", () => {
      if (tab.contents === contents && find(tab.sessionID, tab.id) === tab) close(tab.sessionID, tab.id)
    })
  }

  // Creating a view alone doesn't start Chromium's renderer. A local blank
  // document does, without sending a query, resolving a host or owning a tab.
  const blankView = () => new WebContentsView({ webPreferences: webTabPreferences(web.session) })
  let spare
  function warm() {
    if (spare || counters.size) return
    const view = blankView()
    const pending = { view, ready: false }
    spare = pending
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    view.webContents.once("destroyed", () => {
      if (spare === pending) spare = undefined
    })
    return view.webContents.loadURL("about:blank").then(
      () => {
        pending.ready = true
      },
      () => {
        if (spare === pending) releaseSpare()
      },
    )
  }
  function releaseSpare() {
    const view = spare?.view
    spare = undefined
    view?.webContents.close()
  }

  // A pop-up's contents come made (with popupPreferences); a new tab's are made here.
  function host(tab, webContents) {
    // An immediate submission must never wait on or race the warm-up load.
    const warmed = !webContents && spare?.ready
    tab.view = webContents ? new WebContentsView({ webContents }) : warmed ? spare.view : blankView()
    if (warmed) spare = undefined
    else if (!webContents) releaseSpare()
    traceView(tab.view, `web ${tab.id}`)
    // Kept here as well: the view drops its webContents once they are destroyed.
    tab.contents = tab.view.webContents
    prepare(tab, tab.contents, warmed)
    // A pristine tab follows the workspace theme. Restore Chromium's white
    // canvas before the first real page renders, including transparent sites.
    tab.blank = !webContents && !tab.url
    if (tab.blank) {
      const view = tab.view
      tab.contents.once("did-start-navigation", () => {
        if (view !== tab.view) return
        tab.blank = false
        view.setBackgroundColor?.("#ffffff")
      })
    }
  }

  // A new tab in the conversation, after closing the one the policy names
  // (never `keep`, the opener of a pop-up).
  function add(sessionID, webContents, keep) {
    const room = policy.admit(sessionID, keep)
    if (room.refuse) throw new Error(`No room for another website tab in session ${sessionID}`)
    if (room.evict !== undefined) close(sessionID, room.evict)
    let conversation = conversations.get(sessionID)
    if (!conversation) conversations.set(sessionID, (conversation = { tabs: new Map() }))
    const number = counters.get(sessionID) ?? 1
    counters.set(sessionID, number + 1)
    const tab = {
      id: `w${number}`,
      sessionID,
      view: undefined,
      /** The view's webContents, kept: the view stops returning them once destroyed. */
      contents: undefined,
      url: "",
      title: "",
      window: undefined,
      parent: undefined,
      bounds: undefined,
      onClosed: undefined,
      rendering: 0,
      parked: undefined,
      reloading: undefined,
      // The contents an unload closed, until the tab is rebuilt.
      previous: undefined,
    }
    conversation.tabs.set(tab.id, tab)
    host(tab, webContents)
    touch(tab)
    changed(sessionID)
    return room.evict === undefined ? { tabId: tab.id } : { tabId: tab.id, closed: room.evict }
  }

  function open(sessionID) {
    return add(sessionID, undefined)
  }

  // A pop-up of `openerTabId`: its use of the opener counts, and the opener is
  // never the tab that makes room for it.
  function adopt(sessionID, webContents, openerTabId) {
    const opener = find(sessionID, openerTabId)
    const result = add(sessionID, webContents, opener ? openerTabId : undefined)
    if (opener) touch(opener)
    onAdopt(sessionID, opener?.contents, webContents)
    return result
  }

  function list(sessionID) {
    const conversation = conversations.get(sessionID)
    if (!conversation) return []
    return [...conversation.tabs.values()].map((tab) => {
      const contents = tab.contents
      // A tab reloading shows its last address until the new view commits one.
      const live = Boolean(contents) && !contents.isDestroyed() && !(contents.getURL() === "" && tab.url !== "")
      const shown = live ? contents.getURL() : tab.url
      const url = shown === NOT_OPENED_PAGE ? "" : shown
      return { id: tab.id, url, title: live ? contents.getTitle() : tab.title, loaded: live, signedIn: signedIn(url) }
    })
  }

  // The tab's webContents, for the DevTools-Protocol executor; undefined when
  // there is no such tab or it is unloaded (withRendering reloads it).
  function contents(sessionID, tabId) {
    const contents = find(sessionID, tabId)?.contents
    return contents && !contents.isDestroyed() ? contents : undefined
  }

  async function navigate(tab, url) {
    const contents = tab.contents
    /** @type {number | undefined} */
    let status
    const committed = (_event, _url, code) => {
      status = code
    }
    contents.on("did-navigate", committed)
    try {
      fallbacks.delete(contents)
      try {
        await loadWithin(contents, url, loadMs)
      } catch (error) {
        // https failed after an upgrade: the http load it fell back to is this load now.
        const fallback = fallbacks.get(contents)
        if (!fallback) throw error
        fallbacks.delete(contents)
        await fallback
      }
    } finally {
      contents.removeListener("did-navigate", committed)
    }
    return { url: contents.getURL(), title: contents.getTitle(), status }
  }

  // An unloaded tab gets a new view and its last address again. Concurrent
  // callers share one reload; a failed load leaves the page Chromium shows.
  function reload(tab) {
    if (tab.view) return tab.reloading ?? Promise.resolve()
    host(tab, undefined)
    const before = tab.previous
    tab.previous = undefined
    if (before) onRebuild(tab.sessionID, before, tab.contents)
    changed(tab.sessionID)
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
    if (!tab.view) {
      host(tab, undefined)
      changed(sessionID)
    }
    touch(tab)
    // The agent opens this address: a host the tab fell back to http for tries https first again.
    web.upgrades?.forget?.(url, tab.contents.id)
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
    if (tab.blank && window.getBackgroundColor) tab.view.setBackgroundColor?.(window.getBackgroundColor())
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
      paint(sessionID, tab)
      return await fn(tab.view)
    } finally {
      tab.rendering--
      if (find(sessionID, tabId) === tab && tab.rendering === 0) {
        settle(tab)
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
    const contents = tab.contents
    tab.view = undefined
    tab.contents = undefined
    if (contents && !contents.isDestroyed()) contents.close()
  }

  function unload(sessionID, tabId) {
    const tab = find(sessionID, tabId)
    if (!tab?.view || tab.rendering > 0 || tab.window) return
    const contents = tab.contents
    if (contents && !contents.isDestroyed()) {
      tab.url = contents.getURL()
      tab.title = contents.getTitle()
    }
    tab.previous = contents
    discard(tab)
    changed(sessionID)
  }

  function close(sessionID, tabId) {
    const conversation = conversations.get(sessionID)
    const tab = conversation?.tabs.get(tabId)
    if (!tab) return
    conversation.tabs.delete(tabId)
    policy.remove(sessionID, tabId)
    unwatch(tab)
    tab.window = undefined
    discard(tab)
    changed(sessionID)
  }

  // The conversation is gone: its tabs close (its tab numbering goes on).
  function forget(sessionID) {
    const conversation = conversations.get(sessionID)
    if (!conversation) return
    for (const tabId of [...conversation.tabs.keys()]) close(sessionID, tabId)
    conversations.delete(sessionID)
  }

  // One idle pass; the timer runs it every minute.
  function sweep() {
    releaseSpare()
    for (const { sessionID, tabId } of policy.unloads()) unload(sessionID, tabId)
  }

  const timer = setInterval(sweep, SWEEP_MS)
  timer.unref()

  function stop() {
    clearInterval(timer)
    releaseSpare()
    for (const sessionID of [...conversations.keys()]) forget(sessionID)
    dispose()
  }

  return {
    warm,
    open,
    adopt,
    /** The conversations that have website tabs. */
    sessions: () => [...conversations.keys()],
    list,
    contents,
    load,
    attach,
    detach,
    withRendering,
    isAttached,
    /** Whether an upgrade's http fallback is about to load in the contents. */
    fallingBack: (contents) => falling.has(contents),
    /** Whether `url` is http on a host that fell back to http in the contents. */
    insecure: (url, contents) =>
      Boolean(web.upgrades && contents && !contents.isDestroyed() && web.upgrades.insecure(url, contents.id)),
    close,
    forget,
    sweep,
    stop,
  }
}
