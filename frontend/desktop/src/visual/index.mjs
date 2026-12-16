// Assembles the visual engine: the file roots, the control lock, one page host
// with its hidden host window, the DevTools-Protocol executors (visual pages and
// website tabs), one overlay per window showing a page, the website tabs with
// their web session and gate, the loopback channel the sidecar calls and the
// note pusher that tells the sidecar about take-overs.
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import { browserMode } from "./launch.mjs"
import { enableFileChecks } from "./descriptor.mjs"
import path from "node:path"
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, View, WebContentsView } from "electron"
import { createExecutor } from "./cdp.mjs"
import { createNotePusher, startChannel } from "./channel.mjs"
import { BROWSER, createControl } from "./control.mjs"
import { createDownloadBudget } from "./downloads.mjs"
import { assertVisualRoot, createRoots } from "./files.mjs"
import {
  FORWARD_CHANNEL,
  TAKE_OVER_CHANNEL,
  createCursor,
  forwardedInput,
  createOverlayView,
  overlayIdle,
  setOverlayMode,
  showStill,
} from "./overlay.mjs"
import { keepShown } from "./parking.mjs"
import { trace, traceWindow } from "./trace.mjs"
import { createPages } from "./pages.mjs"
import { OUTSIDE_NAVIGATION, createPagePolicy } from "./policy.mjs"
import { createRecorder } from "./recorder.mjs"
import { forwardedKey, shouldForward } from "./shortcuts.mjs"
import { WEB_WORLD, createWebExecutor, watchTab } from "./web-cdp.mjs"
import { AGENT_GRACE_MS, HOLD_MS, createGate } from "./web-gate.mjs"
import { createWebPages } from "./web-pages.mjs"
import { createPageFind } from "./web-find.mjs"
import { readingActions } from "./web-reading.mjs"
import { createPageZoom } from "./web-zoom.mjs"
import { watchNavigation } from "./web-navigation.mjs"
import { prepareWebProfile, refusedURL, registrableDomain } from "./web-policy.mjs"
import { savedPages, saveable } from "./saved-pages.mjs"
import { browserLibrary, libraryActions } from "./browser-library.mjs"
import { browserProfiles } from "./web-profiles.mjs"
import { webSession } from "./web-session.mjs"
import { createTabPolicy } from "./web-tabs.mjs"
import { FOCUS_KIND, createPersonSites } from "./person-sites.mjs"

const HOST_WINDOW_TITLE = "OpenScience visual host"
/** The workspace's channel for the pane state the shell pushes. */
export const STATE_CHANNEL = "openscience:visual-state"
const EXPORT_KINDS = new Set(["png", "svg", "webm", "offline", "capture", "download"])
/** The pane's exports of a website tab: a capture of the page, and the page's address as a download. */
const WEB_EXPORTS = new Set(["capture", "download"])
/** A load the agent starts may wait for the person's answer to a held request; it is stopped only after that. */
const WEB_LOAD_MS = HOLD_MS + 30_000
const WEB_ACTIONS = new Set([
  ...libraryActions,
  "navigate",
  "open_address",
  "find",
  "stop_find",
  "zoom",
  "retry",
  "back",
  "forward",
  "reload",
  "new_tab",
  "save_page",
  "mark_signed_in",
  "remove_page",
  "reopen_page",
  "switch_tab",
  "close_tab",
  "open_link",
  "switch_visual",
  "dismiss_link",
])

/** How long after a click or key press a page's outside link counts as the person's (or the agent's) doing. */
const ACTIVATION_MS = 1_000
/** How long the agent's cursor waits for a page the pane was just asked to reveal to come on screen. */
const REVEAL_WAIT_MS = 1_500
/**
 * How long a hand-back waits for the sidecar to have its note, so a message
 * sent next carries it: long enough for the note pusher's three attempts when
 * the sidecar refuses (one second apart), and for one that times out.
 */
const HAND_BACK_NOTE_MS = 8_000
// A visual page's clicks and key presses, stamped in the shell's isolated
// world, in the capture phase at the window (before the page's own handlers
// can stop them). Opening a new window uses up the page's transient
// activation before the shell is asked, so a target=_blank link is judged by
// this stamp instead.
const ACTIVATION_STAMP = `(() => {
  const key = Symbol.for("openscience.activation")
  if (window[key]) return true
  const stamp = { at: -Infinity }
  window[key] = stamp
  const mark = (event) => {
    if (event.isTrusted) stamp.at = performance.now()
  }
  for (const type of ["pointerdown", "mousedown", "click", "keydown"]) window.addEventListener(type, mark, true)
  return true
})()`
const ACTIVATION_CHECK = `(() => {
  const active = Boolean(navigator.userActivation && navigator.userActivation.isActive)
  const stamp = window[Symbol.for("openscience.activation")]
  return active || Boolean(stamp && performance.now() - stamp.at <= ${ACTIVATION_MS})
})()`
const stamped = new WeakSet()

/**
 * Every document of a visual page gets, on its dom-ready, the activation stamp
 * and the stop for its own navigations out of its root (policy.mjs).
 */
function stampActivation(contents) {
  if (stamped.has(contents)) return
  stamped.add(contents)
  contents.on("dom-ready", () => {
    for (const code of [ACTIVATION_STAMP, OUTSIDE_NAVIGATION])
      Promise.resolve()
        .then(() => contents.executeJavaScriptInIsolatedWorld(WEB_WORLD, [{ code }], false))
        .catch(() => {})
  })
}

// The web session is made once per process (webSession() keeps the first
// options): it reaches the running engine's gate through these, and cancels
// every request and download while no engine runs.
const webHooks = { gate: undefined, sidecar: () => undefined, profile: undefined }
function sharedWebSession() {
  return webSession({
    profile: webHooks.profile.active,
    sidecar: () => webHooks.sidecar(),
    gate: {
      request: (details) => (webHooks.gate ? webHooks.gate.request(details) : Promise.resolve({ cancel: true })),
      download(item, contents) {
        if (webHooks.gate) return webHooks.gate.download(item, contents)
        try {
          item.cancel()
        } catch {}
      },
    },
  })
}

function hostOf(url) {
  try {
    const name = new URL(url).hostname
    return name.endsWith(".") ? name.slice(0, -1) : name
  } catch {
    return ""
  }
}

// Only text submitted by a person in the address bar may become a search.
// Invalid links, local paths and blocked destinations must never be forwarded.
function address(value, sidecar) {
  const text = typeof value === "string" ? value.trim() : ""
  if (!text || text.length > 8192 || /[\x00-\x1f\x7f]/.test(text)) throw new Error("Enter a website or a search term.")
  if (text.startsWith("//")) return personURL("https:" + text, sidecar)
  if (/^(?:[./~]*[/\\]|[a-z]:[/\\])|^(?:bearer\s+|sk-|ghp_|github_pat_|sbp_|AKIA[A-Z0-9]{16})/i.test(text))
    throw new Error("Local paths and credentials cannot be opened or searched.")
  const operator = /^(?:site|intitle|inurl|filetype|author|after|before|related|doi|pmid|arxiv):/i.test(text)
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(text)
  const explicit = /^https?:\/\//i.test(text)
  const first = text.split(/[/?#]/, 1)[0]
  const host =
    !/\s/.test(first) &&
    (first.includes(".") ||
      first.includes("@") ||
      first.startsWith("[") ||
      /^(?:localhost|0x[0-9a-f]+|\d{7,})(?::\d+)?$/i.test(first))
  if (!operator && (scheme || host)) {
    if (scheme && !explicit && !(host && /:\d+$/.test(first)))
      throw new Error("Only http and https addresses open in the browser")
    return personURL(explicit ? text : "https://" + text, sidecar)
  }
  // A pasted prompt can include a path, local host, private link or token
  // after ordinary words. Do not send it to a search engine.
  if (
    /(?:^|\s)(?:https?:\/\/|file:|[a-z]:[\\/]|[.~]?\/\S|\.{2}\/|\\\\)/i.test(text) ||
    /(?:^|[\s:=])(?:bearer\s+\S|sk-|gh[pousr]_|github_pat_|sbp_|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.)/i.test(text) ||
    /(?:^|[?&#\s])(?:access_token|refresh_token|id_token|token|api[_-]?key|password|authorization|session|code)\s*=/i.test(
      text,
    ) ||
    /(?:^|[\s:])(?:(?:[\w.-]+\.)?localhost|[\w.-]+\.local|\[[\da-f:]+\]|\d{1,3}(?:\.\d{1,3}){3})(?:[:/?#\s]|$)/i.test(
      text,
    ) ||
    /\S+@\S+/.test(text)
  )
    throw new Error("Search terms cannot include private addresses, local paths, or credentials.")
  const search = new URL("https://www.google.com/search")
  search.searchParams.set("q", text)
  return personURL(search.href, sidecar)
}

function personURL(value, sidecar) {
  if (typeof value !== "string" || !value.trim()) throw new Error("url must be a non-empty string")
  const text = value.trim()
  if (!/^https?:\/\//i.test(text)) throw new Error("Only http and https addresses open in the browser")
  const why = refusedURL(text, sidecar())
  if (why) throw new Error(`The browser never opens this address: ${why}`)
  const url = new URL(text)
  if (url.username || url.password) throw new Error("Use an address without embedded credentials.")
  return url.href
}

/**
 * The hosts the person signed in to in the pane (a password or one-time code
 * submitted while they had control). Kept on disk, in `file`, only when the
 * web partition is persistent: otherwise sign-ins end with the app.
 */
function createSignIns(file, persistent) {
  const hosts = new Set()
  if (persistent) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"))
      for (const host of Array.isArray(data?.hosts) ? data.hosts : []) if (typeof host === "string") hosts.add(host)
    } catch {
      // None yet, or unreadable: start empty.
    }
  }
  const save = () => {
    if (!persistent) return
    try {
      const temp = `${file}.${process.pid}.tmp`
      writeFileSync(temp, JSON.stringify({ version: 1, hosts: [...hosts] }), { mode: 0o600 })
      renameSync(temp, file)
    } catch (error) {
      console.warn(`The browser's sign-ins were not saved: ${error instanceof Error ? error.message : error}`)
    }
  }
  return {
    hosts,
    add(host) {
      if (!host || hosts.has(host)) return
      hosts.add(host)
      save()
    },
    clear() {
      hosts.clear()
      try {
        rmSync(file, { force: true })
      } catch (error) {
        console.warn(`The browser's sign-ins file was not removed: ${error instanceof Error ? error.message : error}`)
      }
    },
  }
}

/** @type {{ stop(): Promise<void>, engine: object } | undefined} */
let running

/** The running engine, if any (for the visual smoke's harness, which runs in the app's main process). */
export function visualEngine() {
  return running?.engine
}

/**
 * @param {{
 *   windows: { local(window: Electron.BrowserWindow): boolean },
 *   sidecar: () => string | undefined,
 *   libDir: string,
 *   userData?: string,
 *   binary?: string,
 * }} options
 * `userData` is the app's user-data folder (Electron's, unless given): website
 * downloads are received in its web-downloads/ and profile records kept under web-state/.
 */
export async function startVisualEngine({ windows, sidecar, libDir, userData, binary }) {
  const supported = browserMode(process.platform, app.commandLine.hasSwitch("no-sandbox"), process.env)
  if (!supported) return undefined
  if (running) throw new Error("The visual engine is already running")
  const files = supported === "full" || (await enableFileChecks(binary).catch(() => false))
  const mode = files ? "full" : "web"
  const userDir = userData ?? app.getPath("userData")
  // main.mjs starts the sidecar only after this returns.
  prepareWebProfile(userDir)
  // Chromium holds the first web session for this entire process. Keep its
  // sign-in records and saved pages coupled to it across engine restarts.
  const profile = (webHooks.profile ??= browserProfiles(userDir))
  if (profile.userData !== userDir) throw new Error("Quit OpenScience before changing browser storage.")

  const roots = createRoots()
  const control = createControl()
  // A page nobody is looking at is parked in a visible workspace window while
  // the agent renders it, overlapping its corner by one pixel under a shield
  // (see pages.mjs); only when there is no such window, here. Hidden,
  // this window paints a page once and then no more (measured on Wayland), so
  // the page host shows it, inactive and unfocusable, while it holds a page, at
  // a position off every screen (a Wayland compositor places it itself).
  const hostWindow = new BrowserWindow({
    show: false,
    x: -32_000,
    y: -32_000,
    width: 1280,
    height: 800,
    title: HOST_WINDOW_TITLE,
    paintWhenInitiallyHidden: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  /** sessionID -> the window it was last shown in: its first choice for parking. */
  const lastShown = new Map()
  const usable = (window) =>
    Boolean(window) && !window.isDestroyed() && windows.local(window) && window.isVisible() && !window.isMinimized()
  // The window the conversation was shown in, else the focused one, else any visible one.
  const parking = (sessionID) =>
    [lastShown.get(sessionID), BrowserWindow.getFocusedWindow(), ...BrowserWindow.getAllWindows()].find(usable)
  const host = createPages({
    policy: createPagePolicy(),
    roots,
    libDir,
    hostWindow,
    parking,
    onOutsideLink: (sessionID, url, contents) => outsideLink(sessionID, url, contents),
    onViewAdded: (window) => raise(window),
  })

  // --- Website tabs ------------------------------------------------------------

  /** website contents -> its conversation (for the gate and the sign-in watch). */
  const tabSessions = new WeakMap()
  const budget = createDownloadBudget()
  /** @type {ReturnType<typeof createWebExecutor>} */
  let webExecutor
  const gate = createGate({
    files,
    // The person took over: nothing of theirs is held. No agent command runs:
    // a download outside an agent window is the person's.
    control: {
      has: (sessionID) => control.state(sessionID).control === "person",
      idle: (sessionID) => !busy.has(sessionID),
    },
    downloadsDir: () => app.getPath("downloads"),
    downloadTemp: () => path.join(userDir, "web-downloads"),
    uploadTemp: () => path.join(userDir, "web-uploads"),
    // Never uploaded, whatever folder the agent names: the app's own data (the web profile).
    privatePaths: () => [userDir],
    budget,
    setFiles: (contents, selector, file, opts) => webExecutor.setFiles(contents, selector, file, opts),
    sessionOf: (contents) => tabSessions.get(contents),
    // Told to the conversation whose tab downloaded it, naming that tab.
    onTransfers: (sessionID) => push(sessionID),
    onPersonDownload: (outcome, sessionID, contents) => {
      if (sessionID === undefined) return
      const tab = webPages.list(sessionID).find((entry) => webPages.contents(sessionID, entry.id) === contents)?.id
      push(sessionID, false, { download: { ...outcome, ...(tab !== undefined ? { tab } : {}) } })
    },
    // A navigation starts or stops waiting for the person's answer: the pane says so.
    onHolds: (sessionID) => push(sessionID),
  })
  // Never the person's while an agent window drives the tab.
  // Where the page's focus is decides whether Enter or Space is a gesture: read in the shell's world.
  const personSites = createPersonSites({
    driving: (contents) => gate.driving(contents),
    focusKind: (contents) => contents.executeJavaScriptInIsolatedWorld(WEB_WORLD, [{ code: FOCUS_KIND }], false),
  })
  webHooks.gate = gate
  webHooks.sidecar = sidecar
  const shared = sharedWebSession()
  const signIns = createSignIns(profile.signIns, shared.persistent)
  const saved = savedPages(
    path.dirname(profile.signIns),
    shared.persistent && safeStorage.isEncryptionAvailable?.() ? safeStorage : undefined,
  )
  // The badge: the exact host the person signed in on.
  const signedIn = (url) => signIns.hosts.has(hostOf(url))
  // What the agent's reads count as signed in (the privacy guard: web fetch
  // asks after such a read): any host of a registrable site the person signed
  // in to, since a sign-in on login.example.com lands on www.example.com.
  const signedInSite = (url) => {
    const host = hostOf(url)
    if (!host) return false
    const site = registrableDomain(host)
    for (const entry of signIns.hosts) if (registrableDomain(entry) === site) return true
    return false
  }
  const navigation = new WeakMap()
  const zoom = createPageZoom()
  const webPages = createWebPages({
    web: shared,
    policy: createTabPolicy(),
    hostWindow,
    parking,
    // A pop-up opened while the agent drives its opener is held like its opener.
    onAdopt: (_sessionID, opener, popup) => opener && gate.inherit(opener, popup),
    // An unloaded tab shown again: the gate's marks follow it to its new page.
    onRebuild: (_sessionID, before, after) => gate.carry(before, after),
    signedIn,
    sidecar,
    onChange: (sessionID) => webChanged(sessionID),
    onViewAdded: (window) => raise(window),
    // A first page the gate refused: the tab shows a plain "Not opened" page.
    refused: (contents) => gate.lastRefused(contents),
    // A page the person opened in a conversation's tab is approved for its agent.
    onContents: (sessionID, tabId, contents) => {
      personSites.attach(sessionID, tabId, contents)
      // Electron reports wheel requests before Chromium applies the zoom.
      // Other sessions may still be using Chromium's normal shared defaults.
      contents.on("zoom-changed", () => {
        setImmediate(() => {
          if (webPages.contents(sessionID, tabId) !== contents) return
          for (const id of webPages.sessions()) push(id)
        })
      })
      navigation.set(
        contents,
        watchNavigation(contents, {
          changed: () => {
            if (webPages.contents(sessionID, tabId) === contents) push(sessionID)
          },
          fallingBack: () => webPages.fallingBack(contents),
          refused: () => gate.lastRefused(contents),
        }),
      )
    },
    electron: { WebContentsView, View, app },
    loadMs: WEB_LOAD_MS,
  })

  /** sessionID -> the website tab the pane shows (and agent commands without a tab use). */
  const activeTabs = new Map()
  /** sessionID -> "web" while the pane shows the website tabs. */
  const views = new Map()
  const viewOf = (sessionID) => (views.get(sessionID) === "web" && activeTabs.has(sessionID) ? "web" : "visual")
  /** sessionID -> the outside link the pane's link bar shows. */
  const links = new Map()
  /** sessionID -> an outside link an agent act clicked, until the backend answers visual_link. */
  const agentLinks = new Map()
  /** sessionID -> the outside link of the act running now, and the checks still deciding one. */
  const actLinks = new Map()
  const linkChecks = new Map()
  /** sessionID -> until when a link is the agent's: while its act runs, and the gate's grace after it. */
  const agentUntil = new Map()
  /** Conversations the agent handed over to the person (a sign-in), until the hand-back. */
  const handovers = new Set()
  /** Handed-over conversations where a tab committed another address while the person had control. */
  const handoverMoved = new Set()
  /** contents -> the address it last committed, to tell a move from a reload. */
  const committedURL = new WeakMap()
  const watchedMoves = new WeakSet()
  // A tab of a handed-over conversation commits another address while the
  // person has control: a redirect sign-in (Google's, say) ends back on the
  // site, so the hand-back counts it as a sign-in. A reload is not a move.
  function watchMoves(sessionID, contents) {
    if (watchedMoves.has(contents)) return
    watchedMoves.add(contents)
    committedURL.set(contents, contents.getURL())
    contents.on("did-navigate", (_event, url) => {
      const before = committedURL.get(contents)
      committedURL.set(contents, url)
      if (url !== before && handovers.has(sessionID) && control.state(sessionID).control === "person")
        handoverMoved.add(sessionID)
    })
  }
  /** sessionID -> website contents whose debugger the take-over let go. */
  const detached = new Map()

  // Every website contents of the conversation is watched (the tracker and
  // the submit and sign-in watches) from its first page on, whoever drives it.
  function webChanged(sessionID) {
    const tabs = webPages.list(sessionID)
    for (const tab of tabs) {
      const contents = webPages.contents(sessionID, tab.id)
      if (!contents) continue
      tabSessions.set(contents, sessionID)
      forwardShortcuts(sessionID, contents)
      watchTab(contents, { gate, onSignIn })
      watchMoves(sessionID, contents)
    }
    const active = activeTabs.get(sessionID)
    if (active !== undefined && !tabs.some((tab) => tab.id === active)) {
      // The active tab closed (by its page or for room): the last one shows instead.
      find.stop(sessionID, active)
      const next = tabs.at(-1)?.id
      if (next === undefined) activeTabs.delete(sessionID)
      else activeTabs.set(sessionID, next)
      queueMicrotask(() => relocate(sessionID))
      return
    }
    // The shown tab went to another page (the agent's click navigated, a link):
    // the cursor rests where it was, so the person can follow it to the new
    // page; the mark of the target that left goes.
    const window = shownIn(sessionID)
    const entry = window && overlays.get(window)
    if (entry && entry.page === `web:${active}`) {
      const url = tabs.find((tab) => tab.id === active)?.url
      if (entry.url !== undefined && url !== entry.url) entry.cursor.rest()
      entry.url = url
    }
    push(sessionID)
  }

  // The person signed in on a page while they had control: the badge shows for its host.
  function onSignIn(contents, url) {
    const sessionID = tabSessions.get(contents)
    if (sessionID === undefined || control.state(sessionID).control !== "person") return
    signIns.add(hostOf(url))
    push(sessionID)
  }

  /** Shows the conversation's website tab `tab` in the pane (none: the visual). */
  function showWeb(sessionID, tab) {
    if (activeTabs.get(sessionID) !== tab) find.stop(sessionID)
    if (tab === undefined) {
      activeTabs.delete(sessionID)
      views.delete(sessionID)
    } else {
      activeTabs.set(sessionID, tab)
      views.set(sessionID, "web")
    }
    relocate(sessionID)
  }

  // The website tab the person sees: shown only while the pane shows the website tabs.
  const attachedNow = (sessionID) =>
    viewOf(sessionID) === "web" ? webPages.isAttached(sessionID, activeTabs.get(sessionID)) : host.isAttached(sessionID)

  // An outside link from a visual page: the pane's link bar offers it only when
  // the page had a click or key press just before (its transient activation,
  // or for a new window, which uses that activation up, the stamp below). One
  // that comes while the agent's act runs, or within the gate's grace after
  // it, is the agent's: it waits for the backend's site answer (visual_link)
  // and comes back with the act; after the act answered, it is dropped.
  function outsideLink(sessionID, url, contents) {
    const agent = Date.now() <= (agentUntil.get(sessionID) ?? -Infinity)
    const check = Promise.resolve()
      .then(() => contents.executeJavaScriptInIsolatedWorld(WEB_WORLD, [{ code: ACTIVATION_CHECK }], false))
      .then(
        (activation) => {
          if (activation !== true) return
          if (agent) {
            if (busy.get(sessionID) === "act" && !actLinks.has(sessionID)) actLinks.set(sessionID, url)
            return
          }
          links.set(sessionID, { url, agent: false })
          push(sessionID)
        },
        () => {},
      )
    const checks = linkChecks.get(sessionID) ?? new Set()
    linkChecks.set(sessionID, checks)
    checks.add(check)
    void check.finally(() => checks.delete(check))
  }

  function visualLink(sessionID, allow) {
    const url = agentLinks.get(sessionID)
    agentLinks.delete(sessionID)
    if (allow !== true || url === undefined) return { result: { shown: false } }
    links.set(sessionID, { url, agent: true })
    push(sessionID)
    return { result: { shown: true } }
  }

  /** The person has the browser: nothing of the agent's stays held, and no debugger watches the website tabs. */
  function releaseWeb(sessionID) {
    gate.cancelAll(sessionID, "person")
    const set = detached.get(sessionID) ?? new Set()
    detached.set(sessionID, set)
    for (const tab of webPages.list(sessionID)) {
      const contents = webPages.contents(sessionID, tab.id)
      if (!contents) continue
      // An upgrade the agent started is not stopped for want of an answer under the person's control.
      sharedWebSession().upgrades.drop(contents.id)
      webExecutor.detach(contents)
      set.add(contents)
    }
  }

  // Back to the agent: the debugger is on the website tabs again (auto-attach
  // too) before its next command is admitted.
  function reattachWeb(sessionID) {
    for (const contents of detached.get(sessionID) ?? []) {
      if (contents.isDestroyed()) continue
      webExecutor
        .attach(contents)
        .catch((error) =>
          console.warn(`A website tab was not attached again: ${error instanceof Error ? error.message : error}`),
        )
    }
    detached.delete(sessionID)
  }

  /** window -> { view, cursor, sessionID (the page shown there), rect, on (overlay in the window) } */
  const overlays = new Map()

  function shownIn(sessionID) {
    for (const [window, entry] of overlays) if (entry.sessionID === sessionID) return window
  }

  // A still belongs to the conversation whose page it shows: once the window
  // shows another page, or none, it comes down, and that operation's own
  // removal is a no-op.
  function clearStill(entry) {
    if (!entry.still) return
    entry.still = undefined
    if (!entry.contents.isDestroyed()) void showStill(entry.view, null)
  }

  // The overlay covers the page while the agent has control and is out of the
  // window while the person has it, except while it shows a still of the page
  // (then in "person" mode: no cursor, no take-over). Adding it again keeps it
  // above the page. It leaves only once it has drawn its last change (see
  // overlayIdle); meanwhile it is no longer on (a click there takes nothing over).
  function sync(window) {
    const entry = overlays.get(window)
    if (!entry || window.isDestroyed()) return
    if (entry.still && entry.still.sessionID !== entry.sessionID) clearStill(entry)
    const agent = entry.sessionID !== undefined && control.state(entry.sessionID).control === "agent"
    if (agent || entry.still) {
      entry.leaving = undefined
      window.contentView.addChildView(entry.view)
      keepShown(entry.view, true)
      entry.view.setBounds(entry.rect)
      const mode = agent ? "agent" : "person"
      if (!entry.on || entry.mode !== mode) void setOverlayMode(entry.view, mode)
      entry.mode = mode
      entry.on = true
    } else if (entry.on) {
      entry.cursor.hide()
      entry.on = false
      // Until it leaves, a click on it takes nothing over and shows no cursor;
      // the click is lost (a view on top takes the input over its rect).
      void setOverlayMode(entry.view, "person")
      entry.mode = "person"
      const leaving = (entry.leaving = {})
      void overlayIdle(entry.view).then(() => {
        if (entry.leaving !== leaving || window.isDestroyed()) return
        entry.leaving = undefined
        keepShown(entry.view, false)
        window.contentView.removeChildView(entry.view)
      })
    }
  }

  // A page view added to the window (shown, parked, rebuilt) goes on top of
  // the views already there: the overlay goes back above it.
  function raise(window) {
    const entry = overlays.get(window)
    if (!entry || window.isDestroyed()) return
    if (entry.on || entry.leaving) window.contentView.addChildView(entry.view)
  }

  function overlayFor(window) {
    let entry = overlays.get(window)
    if (entry) return entry
    const view = createOverlayView()
    entry = {
      view,
      // Kept: a WebContentsView drops its webContents once they are destroyed,
      // so reading them through the view then would throw instead of telling.
      contents: view.webContents,
      cursor: createCursor(view),
      sessionID: undefined,
      rect: undefined,
      on: false,
      mode: "",
      still: undefined,
      /** Set while the overlay waits to leave the window (see sync). */
      leaving: undefined,
      /** The page of the conversation shown there ("web:<tab>" or "visual:<file>"). */
      page: undefined,
      /** A website tab's address there, last seen. */
      url: undefined,
    }
    overlays.set(window, entry)
    // The window's page goes to another window that shows its conversation; when
    // none does, the page goes with the window, and so does the conversation's
    // state. Its website tabs stay, out of every window.
    window.once("closed", () => {
      for (const [sessionID, shown] of lastShown) if (shown === window) lastShown.delete(sessionID)
      const closing = overlays.get(window)
      overlays.delete(window)
      if (!closing) return
      const sessionID = closing.sessionID
      if (sessionID !== undefined) {
        find.stop(sessionID)
        const others = [...reports].filter(
          ([other, report]) => other !== window && !other.isDestroyed() && report.sessionID === sessionID,
        )
        if (others.length === 0) forget(sessionID, { keepWeb: true })
        else {
          host.detach(sessionID)
          webPages.detach(sessionID)
          for (const [other] of others) place(other)
        }
      }
      if (!closing.contents.isDestroyed()) closing.contents.close()
    })
    return entry
  }

  function release(sessionID) {
    find.stop(sessionID)
    const window = shownIn(sessionID)
    if (!window) return
    const entry = overlays.get(window)
    clearStill(entry)
    entry.sessionID = undefined
    entry.page = undefined
    entry.url = undefined
    sync(window)
  }

  /** sessionID -> the agent command in flight, if any. */
  const busy = new Map()
  const forwarding = new WeakSet()
  function visibleWebsite(sessionID, tab) {
    if (!tab || busy.has(sessionID) || viewOf(sessionID) !== "web" || tab !== activeTabs.get(sessionID)) return
    const window = shownIn(sessionID)
    if (
      !window ||
      window.isDestroyed() ||
      !window.isVisible() ||
      window.isMinimized() ||
      window.webContents.isDestroyed()
    )
      return
    const contents = webPages.contents(sessionID, tab)
    if (!contents || !webPages.isAttached(sessionID, tab)) return
    const url = contents.getURL()
    if (!/^https?:\/\//i.test(url) || refusedURL(url, sidecar())) return
    const progress = navigation.get(contents)
    if (progress?.hideAddress() || progress?.status().loading) return
    return { contents, window }
  }

  const find = createPageFind({
    target: visibleWebsite,
    notify(sessionID, window, extra) {
      if (window.isDestroyed() || window.webContents.isDestroyed() || reports.get(window)?.sessionID !== sessionID)
        return
      window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, false, extra))
    },
  })

  // The person's workspace shortcuts keep working while the page has focus; see shortcuts.mjs.
  function forwardShortcuts(sessionID, contents) {
    if (forwarding.has(contents)) return
    forwarding.add(contents)
    contents.on("context-menu", (_event, params) => {
      const tab = activeTabs.get(sessionID)
      const text = params.selectionText?.trim() ?? ""
      const url = params.pageURL
      const current = () => {
        const target = visibleWebsite(sessionID, tab)
        if (!target || target.contents !== contents || contents.getURL() !== url || params.frame !== contents.mainFrame)
          return
        if (control.state(sessionID).control !== "person" || waitingFor(sessionID) || signedInSite(url)) return
        if (reports.get(target.window)?.sessionID !== sessionID) return
        return target.window
      }
      if (params.isEditable || params.formControlType !== "none" || !saveable(url)) return
      const window = current()
      if (!window) return
      const reading = handovers.has(sessionID)
        ? []
        : readingActions({
            contents,
            window,
            tab,
            url,
            text,
            world: WEB_WORLD,
            valid: () => current() === window && !handovers.has(sessionID),
            bounds: () => reports.get(window)?.rect,
            send: (reading) => window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, false, { reading })),
          })
      if (!text && !reading.length) return
      // Only a native menu click can release selected text. Recheck the owner,
      // tab and frame because the page can navigate while the menu is open.
      const selection = [
        { role: "copy" },
        {
          label: "Ask OpenScience",
          enabled: text.length <= 16000,
          click() {
            if (current() !== window || text.length > 16000) return
            window.webContents.focus()
            const quote = { tab, url, text, date: new Date().toISOString().slice(0, 10) }
            window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, false, { quote }))
          },
        },
        ...library.selection({ sessionID, window, current, url, text, dialog }),
      ]
      if (text && reading.length) selection.push({ type: "separator" })
      Menu.buildFromTemplate(text ? selection.concat(reading) : reading).popup({ window })
    })
    contents.on("before-input-event", (event, input) => {
      const window = shownIn(sessionID)
      if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return
      const context = { control: control.state(sessionID).control, busy: busy.has(sessionID) }
      const tab = activeTabs.get(sessionID)
      const website = navigation.has(contents)
      if (website && (viewOf(sessionID) !== "web" || webPages.contents(sessionID, tab) !== contents)) return
      if (
        website &&
        input.type === "keyDown" &&
        input.key === "Escape" &&
        !input.isAutoRepeat &&
        !input.alt &&
        !input.shift &&
        !input.control &&
        !input.meta
      ) {
        if (context.control === "person" && !context.busy && find.stop(sessionID, tab)) event.preventDefault()
        return
      }
      if (!shouldForward(input, context)) return
      const key = String(input.key).toLowerCase()
      if (website && (input.control || input.meta) && !input.alt && !input.shift && (key === "l" || key === "f")) {
        // Focus belongs only to the window showing this tab.
        event.preventDefault()
        if (input.type !== "keyDown" || input.isAutoRepeat) return
        if (key === "f") return find.focus(sessionID, tab)
        find.stop(sessionID, tab)
        window.webContents.focus()
        window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, false, { focusAddress: true }))
        return
      }
      event.preventDefault()
      window.webContents.sendInputEvent(forwardedKey(input))
    })
  }

  const pages = {
    ...host,
    // Sessions are memoised by the exact project path, so a symlinked path must not make a second one.
    ensure(sessionID, projectDir) {
      const view = host.ensure(sessionID, realpathSync(projectDir))
      forwardShortcuts(sessionID, view.webContents)
      stampActivation(view.webContents)
      return view
    },
    // A page back from the host window is added on top; the overlay goes back above it.
    async withRendering(sessionID, fn) {
      try {
        return await host.withRendering(sessionID, fn)
      } finally {
        const window = shownIn(sessionID)
        if (window) sync(window)
      }
    },
  }

  // The website tabs as the executor drives them: a tab back from parking is
  // added on top; the overlay goes back above it.
  const drivenTabs = {
    ...webPages,
    async withRendering(sessionID, tab, fn) {
      try {
        return await webPages.withRendering(sessionID, tab, fn)
      } finally {
        const window = shownIn(sessionID)
        if (window) sync(window)
      }
    },
  }

  /**
   * sessionID -> a reveal the pane has not answered yet (the agent opened a
   * page, the Browser pane is coming forward): who waits for it, until when.
   */
  const revealing = new Map()
  function revealed(sessionID) {
    const entry = revealing.get(sessionID)
    if (!entry) return
    revealing.delete(sessionID)
    clearTimeout(entry.timer)
    for (const resolve of entry.waiters) resolve()
  }

  // The agent cursor stays at its last target while the agent drives a page on
  // screen; it goes when the turn ends, on a take-over, and when the pane
  // shows another page.
  const cursor = {
    /** @returns {Promise<number | void>} how long the cursor glides to the target, in ms */
    show(label, box, sessionID) {
      // Only ever at a real target: never at the corner for a box that has none.
      if (!box || ![box.x, box.y].every(Number.isFinite) || !(box.width > 0 && box.height > 0)) return Promise.resolve()
      const window = shownIn(sessionID)
      if (!window || !attachedNow(sessionID) || !overlays.get(window).on) return Promise.resolve()
      return overlays.get(window).cursor.show(label, box)
    },
    hide(sessionID) {
      const window = shownIn(sessionID)
      if (window) overlays.get(window).cursor.hide()
    },
    /** Resolves once a page the pane was just asked to reveal is on screen, or after REVEAL_WAIT_MS. */
    ready(sessionID) {
      const entry = revealing.get(sessionID)
      if (!entry || attachedNow(sessionID)) return Promise.resolve()
      return new Promise((resolve) => entry.waiters.push(resolve))
    },
  }

  /**
   * A still of the page (`data`, a PNG screenshot of it as drawn) over it in
   * the window that shows it, until the returned function is called.
   */
  async function freeze(sessionID, data) {
    const window = shownIn(sessionID)
    if (!window || window.isDestroyed() || !pages.isAttached(sessionID)) return async () => {}
    const entry = overlays.get(window)
    // Counted per conversation: nested operations on one page share one still.
    if (entry.still?.sessionID !== sessionID) entry.still = { sessionID, count: 0 }
    const still = entry.still
    still.count += 1
    entry.cursor.hide()
    sync(window)
    await showStill(entry.view, data)
    let done = false
    return async () => {
      if (done) return
      done = true
      // Cleared meanwhile (the pane hidden, another page shown, a take-over): nothing left to do.
      if (entry.still !== still) return
      still.count -= 1
      if (still.count > 0) return
      entry.still = undefined
      if (entry.contents.isDestroyed()) return
      await showStill(entry.view, null)
      if (!window.isDestroyed()) sync(window)
    }
  }

  const recorder = createRecorder()
  const execute = createExecutor({ pages, control, cursor, recorder, libDir, freeze })
  webExecutor = createWebExecutor({
    pages: drivenTabs,
    gate,
    cursor,
    signedIn: signedInSite,
    active: { get: (sessionID) => activeTabs.get(sessionID), set: showWeb },
    sidecar,
  })
  /** sessionID -> the project folder the agent's commands named: only the agent sets it. */
  const directories = new Map()
  /** sessionID -> the folder the person opened from, checked, while the agent has named none. */
  const personDirectories = new Map()
  const directoryOf = (sessionID) => directories.get(sessionID) ?? personDirectories.get(sessionID)

  // The agent's commands: the pane shows which one runs, and an open reveals the pane.
  async function agentExecute(command, signal) {
    const sessionID = command.sessionID
    // Remove native find highlights before an agent can read or capture the tab.
    find.stop(sessionID)
    if (command.action === "browser_handover") return handover(sessionID)
    if (command.action === "visual_link") return visualLink(sessionID, command.args.allow)
    busy.set(sessionID, command.action)
    push(sessionID)
    let opened = false
    try {
      if (BROWSER.has(command.action)) {
        // Pages the person opened in this conversation's tabs count as approved:
        // the command is judged with them, and its result names them so the
        // sidecar records them in the conversation's approvals.
        const own = personSites.of(sessionID)
        const sites = personSites.merge(sessionID, command.args?.sites)
        const judged = sites === command.args?.sites ? command : { ...command, args: { ...command.args, sites } }
        const value = await webExecutor.execute(judged, signal)
        if (own.length > 0 && value?.result && typeof value.result === "object") value.result.personSites = own
        opened = command.action === "browser_open"
        return value
      }
      if (command.action === "act") {
        actLinks.delete(sessionID)
        agentUntil.set(sessionID, Infinity)
      }
      const value = await execute(command, signal)
      if (command.action === "open") {
        directories.set(sessionID, command.directory)
        // The visual the agent opened is what the pane shows.
        views.delete(sessionID)
        opened = true
      }
      if (command.action === "act") {
        // An outside link the act clicked is decided before the act answers.
        await Promise.allSettled([...(linkChecks.get(sessionID) ?? [])])
        const link = actLinks.get(sessionID)
        actLinks.delete(sessionID)
        if (link !== undefined && value?.result && typeof value.result === "object") {
          value.result.outsideLink = link
          agentLinks.set(sessionID, link)
        }
      }
      return value
    } finally {
      if (command.action === "act") agentUntil.set(sessionID, Date.now() + AGENT_GRACE_MS)
      busy.delete(sessionID)
      if (opened) relocate(sessionID)
      push(sessionID, opened)
    }
  }

  const channel = await startChannel({ control, execute: agentExecute, files })
  const notes = createNotePusher({ sidecar, token: channel.token })

  function takeOver(sessionID, note = true) {
    if (control.state(sessionID).control === "person") return
    // The person asked for the page: they see it as it is, mid-operation, rather than a still.
    const window = shownIn(sessionID)
    if (window) clearStill(overlays.get(window))
    cursor.hide(sessionID)
    control.takeOver(sessionID)
    releaseWeb(sessionID)
    if (note) notes.push(sessionID, "took_over")
  }

  // The agent asks the person to take over (a sign-in): the handover's own wait
  // in the tool owns that flow, so no took_over note is pushed.
  function handover(sessionID) {
    handovers.add(sessionID)
    handoverMoved.delete(sessionID)
    takeOver(sessionID, false)
    // The person is asked to act: the Browser pane comes forward.
    push(sessionID, true)
    return { result: { handover: true } }
  }

  // Control goes back to the agent, which is told; an open it asked for meanwhile
  // runs now. Resolves once the sidecar has the note (at most HAND_BACK_NOTE_MS),
  // so a message the person sends right after carries it, with whether it was
  // told and who holds the browser then (the person, had they taken it again).
  // Nothing when the person did not hold it.
  async function handBack(sessionID) {
    if (control.state(sessionID).control !== "person") return
    // Before granting input or attaching any debugger, return all of this
    // conversation's adjusted pages (including hidden tabs) to normal scale.
    try {
      for (const tab of webPages.list(sessionID)) zoom.restore(webPages.contents(sessionID, tab.id))
    } catch (error) {
      // An earlier tab may already be back at normal scale.
      push(sessionID)
      throw error
    }
    find.stop(sessionID)
    reattachWeb(sessionID)
    // The person answered the agent's handover. A password or two-factor
    // field they submitted already marked its host (onSignIn). Otherwise the
    // page they hand back counts as signed in only if a tab committed another
    // address meanwhile (a redirect sign-in landing back on the site); a
    // hand-back with neither marks nothing, so the agent is told they did not sign in.
    if (handovers.delete(sessionID) && handoverMoved.delete(sessionID)) {
      const tab = activeTabs.get(sessionID)
      const contents = tab === undefined ? undefined : webPages.contents(sessionID, tab)
      if (contents && !contents.isDestroyed()) signIns.add(hostOf(contents.getURL()))
    }
    const { queuedOpen } = control.handBack(sessionID)
    const noted = notes.push(sessionID, "handed_back")
    const directory = directories.get(sessionID)
    if (queuedOpen && directory !== undefined) {
      const command = { sessionID, directory, action: "open", args: { file: queuedOpen.file } }
      void control
        .run(sessionID, "open", command.args, (signal) => agentExecute(command, signal))
        .catch((error) =>
          console.warn(`The queued visual open failed: ${error instanceof Error ? error.message : error}`),
        )
    }
    let timer
    const told = await Promise.race([
      noted,
      new Promise((resolve) => (timer = setTimeout(() => resolve(false), HAND_BACK_NOTE_MS))),
    ])
    clearTimeout(timer)
    return { noted: told === true, control: control.state(sessionID).control }
  }

  // The person opens a file in the page: it runs in turn with the agent's commands,
  // whoever has control (an action the control lock never queues or refuses).
  async function personOpen(sessionID, directory, file) {
    if (!files) throw new Error("This browser supports websites only.")
    const outcome = await control.run(sessionID, "switch", { file }, (signal) =>
      execute({ sessionID, directory, action: "open", args: { file } }, signal),
    )
    if (outcome.status !== "ran") throw new Error("The visual could not be opened")
    views.delete(sessionID)
    relocate(sessionID)
  }

  // The folder a person's open may name: the agent's, once it named one; before
  // that, any folder that is not the home folder or a root (the file is then
  // checked inside it, as the agent's are).
  async function personDirectory(sessionID, directory) {
    const recorded = directories.get(sessionID)
    if (recorded !== undefined) {
      if (path.resolve(directory) !== path.resolve(recorded))
        throw new Error("The visual must be opened from the conversation's project folder")
      return recorded
    }
    try {
      await fs.realpath(directory)
    } catch {
      throw new Error("The project folder does not exist")
    }
    assertVisualRoot(directory, os.homedir())
    return directory
  }

  /** window -> the pane its workspace last reported: { sessionID, projectID, rect, visible, occluded } */
  const reports = new Map()
  const library = browserLibrary({ saved, signedInSite, reports, push, open: openPages })
  /** sessionID -> the file a page reload was tried for, so a failing one is not retried on every report. */
  const restored = new Map()

  function readReport(value) {
    if (!value || typeof value !== "object") return
    const sessionID = typeof value.sessionID === "string" && value.sessionID ? value.sessionID : undefined
    const r = value.rect
    const rect =
      r &&
      typeof r === "object" &&
      [r.x, r.y, r.width, r.height].every((n) => typeof n === "number" && Number.isFinite(n)) &&
      r.width >= 1 &&
      r.height >= 1
        ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
        : undefined
    return {
      sessionID,
      projectID: value.projectID,
      rect,
      visible: value.visible === true,
      occluded: value.occluded === true,
    }
  }

  // Whether the person's Back and Forward can go anywhere (an unloaded tab: not yet).
  function withHistory(sessionID, tab) {
    const contents = webPages.contents(sessionID, tab.id)
    const history = contents?.navigationHistory
    const progress = navigation.get(contents)
    const status = progress?.status()
    const retry = progress?.retry()
    const percent =
      tab.loaded && !progress?.hideAddress() && /^https?:\/\//i.test(tab.url) && !refusedURL(tab.url, sidecar())
        ? zoom.percent(contents)
        : undefined
    return {
      ...tab,
      ...status,
      ...(percent !== undefined ? { zoom: percent } : {}),
      // Chromium may leave an error URL (including an OAuth callback) or
      // the old document in the tab. Neither is a new page to save.
      ...(progress?.hideAddress()
        ? {
            url: retry && !signedInSite(retry) ? retry : "",
            title: "",
            signedIn: false,
            canRetry: Boolean(retry && !signedInSite(retry)),
          }
        : {}),
      saveable: !status?.loading && !progress?.hideAddress() && !signedInSite(tab.url) && saveable(tab.url),
      canGoBack: Boolean(history?.canGoBack?.()),
      canGoForward: Boolean(history?.canGoForward?.()),
    }
  }

  /**
   * The pane's export of the website tab it shows: a PNG capture into the
   * person's Downloads folder, or the tab's address downloaded as the
   * person's own download.
   * Waits for nothing of the agent's: refused while its command runs.
   * @returns {Promise<string>} the file's absolute path
   */
  async function exportWeb(sessionID, kind) {
    const tab = activeTabs.get(sessionID)
    if (viewOf(sessionID) !== "web" || tab === undefined)
      throw new Error("No website tab is shown in this conversation")
    if (control.state(sessionID).control === "agent" && busy.has(sessionID))
      throw new Error("The agent is using the browser: wait until it is done, or take over")
    const contents = webPages.contents(sessionID, tab)
    if (!contents) throw new Error("The website tab is not loaded; show it and try again")
    const url = contents.getURL()
    if (!/^https?:\/\//i.test(url)) throw new Error("This tab shows no website yet")
    if (kind === "capture") {
      const image = await contents.capturePage()
      if (image.isEmpty()) throw new Error("The page could not be captured")
      // The person's own capture may show a password or a code: their
      // Downloads folder (as their downloads are saved), never the project,
      // where the agent's tools read.
      const stem = `capture-${
        hostOf(url)
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "page"
      }`
      return gate.savePersonFile(stem, "png", image.toPNG(), sessionID)
    }
    const why = refusedURL(url, sidecar())
    if (why) throw new Error(`The browser never downloads this address: ${why}`)
    // The agent's last step in this tab is still settling: a download now would
    // be taken for the agent's, so it is refused rather than misattributed.
    if (gate.driving(contents))
      throw new Error("The agent's last step in this tab is still settling: try again in a moment, or take over")
    const asked = gate.expectPersonDownload(contents, url)
    contents.downloadURL(url)
    const outcome = await asked
    if (outcome === false) throw new Error("The page did not start a download")
    if (!outcome.ok)
      throw new Error(outcome.error === "size" ? "The file is larger than 200 MB" : String(outcome.error))
    return outcome.path
  }

  function waitingFor(sessionID) {
    const first = gate.waiting(sessionID)[0]
    return first ? { kind: first.kind, origin: first.origin } : undefined
  }

  function stateFor(sessionID, window, reveal, extra = {}) {
    const current = control.state(sessionID)
    const shown = shownIn(sessionID)
    const active = activeTabs.get(sessionID)
    const waiting = waitingFor(sessionID)
    const transfers = gate.transfers(sessionID)
    return {
      sessionID,
      tabs: current.tabs,
      ...(current.file !== undefined ? { active: current.file } : {}),
      control: current.control,
      shownElsewhere: Boolean(shown && shown !== window),
      ...(busy.has(sessionID) ? { busy: busy.get(sessionID) } : {}),
      ...(reveal ? { reveal: true } : {}),
      view: viewOf(sessionID),
      web: {
        profile: profile.active,
        ...(handovers.has(sessionID) && current.control === "person" ? { handover: true } : {}),
        ...(transfers ? { transfers } : {}),
        saved: saved.list(sessionID),
        savedPersistent: saved.persistent,
        savedLocked: saved.locked(sessionID),
        library: library.state(sessionID),
        tabs: webPages.list(sessionID).map((tab) => withHistory(sessionID, tab)),
        ...(active !== undefined ? { active } : {}),
        // The first navigation waiting for the person's answer (a site, a form).
        ...(waiting ? { waiting } : {}),
      },
      ...(links.has(sessionID) ? { link: links.get(sessionID) } : {}),
      // The agent handed the browser over and waits for it back.
      persistent: shared.persistent,
      ...extra,
    }
  }

  /** Tells every window that reports the conversation what its pane shows. */
  function push(sessionID, reveal = false, extra = {}) {
    let told = false
    for (const [window, report] of reports) {
      if (report.sessionID !== sessionID || window.isDestroyed() || window.webContents.isDestroyed()) continue
      window.webContents.send(STATE_CHANNEL, stateFor(sessionID, window, reveal, extra))
      told = true
    }
    // A pane told to come forward attaches the page in a moment: the agent's
    // next act waits for that (bounded), so its cursor is seen.
    if (reveal && told && !attachedNow(sessionID) && !revealing.has(sessionID)) {
      const timer = setTimeout(() => revealed(sessionID), REVEAL_WAIT_MS)
      timer.unref?.()
      revealing.set(sessionID, { waiters: [], timer })
    }
  }

  // A page evicted while nobody looked at it comes back from its file when the pane
  // shows again: tried once while it fails, and again after any later eviction.
  function restore(sessionID) {
    const { file } = control.state(sessionID)
    const directory = directoryOf(sessionID)
    if (file === undefined || directory === undefined || restored.get(sessionID) === file) return
    restored.set(sessionID, file)
    personOpen(sessionID, directory, file).then(
      () => restored.delete(sessionID),
      (error) => console.warn(`The visual could not be reopened: ${error instanceof Error ? error.message : error}`),
    )
  }

  // One page, one window: the first window that shows a conversation keeps its page
  // until it lets go; the native view is out of the window whenever the pane is
  // hidden or something of the workspace's is drawn over it. The page is the
  // visual or the active website tab, whichever the pane shows.
  function place(window) {
    const report = reports.get(window)
    const showing = overlays.get(window)?.sessionID
    if (showing !== undefined && showing !== report?.sessionID) letGo(showing)
    const sessionID = report?.sessionID
    if (sessionID === undefined) return
    if (!report.visible || report.occluded || !report.rect) {
      if (shownIn(sessionID) === window) letGo(sessionID)
    } else if (!shownIn(sessionID) || shownIn(sessionID) === window) {
      if (viewOf(sessionID) === "web") engine.attach(sessionID, window, report.rect)
      else if (pages.contents(sessionID)) {
        engine.attach(sessionID, window, report.rect)
        restored.delete(sessionID)
      } else {
        // The website tab shown before leaves the window; the visual comes back from its file.
        webPages.detach(sessionID)
        restore(sessionID)
        // A visible, empty Browser pane is the first indication that the person
        // may want a website. Prepare both native views before the first Enter.
        if (!overlays.has(window) && !control.state(sessionID).file) {
          overlayFor(window)
          void webPages.warm()
        }
      }
    }
    push(sessionID)
  }

  // The pane of the conversation shows something else now: every window that has it places it again.
  function relocate(sessionID) {
    if (viewOf(sessionID) !== "web") find.stop(sessionID)
    let placed = false
    for (const [window, report] of reports) {
      if (report.sessionID !== sessionID) continue
      placed = true
      place(window)
    }
    if (!placed) push(sessionID)
  }

  // A window stops showing the conversation: another window that has it on screen takes it.
  function letGo(sessionID) {
    trace("let-go", { sessionID })
    engine.detach(sessionID)
    for (const [other, report] of reports) if (report.sessionID === sessionID) place(other)
  }

  // Only an overlay's own top frame may take over, and only the conversation it covers.
  function onTakeOver(event) {
    for (const entry of overlays.values()) {
      if (entry.contents !== event.sender) continue
      if (event.senderFrame !== event.sender.mainFrame || !entry.on || entry.sessionID === undefined) return
      takeOver(entry.sessionID)
      return
    }
  }
  ipcMain.on(TAKE_OVER_CHANNEL, onTakeOver)

  // The person's pointer on an overlay that is leaving after a take-over (it
  // waits to draw its last frame, see sync): the page under it gets the input,
  // so the first click after Take over is not lost. Only then, only from the
  // overlay's own top frame, only pointer events.
  function onForward(event, value) {
    for (const entry of overlays.values()) {
      if (entry.contents !== event.sender) continue
      if (event.senderFrame !== event.sender.mainFrame || !entry.leaving || entry.sessionID === undefined) return
      const input = forwardedInput(value)
      if (!input) return
      const sessionID = entry.sessionID
      const contents =
        viewOf(sessionID) === "web"
          ? webPages.contents(sessionID, activeTabs.get(sessionID))
          : pages.contents(sessionID)
      if (!contents || contents.isDestroyed?.()) return
      if (input.type === "mouseDown") contents.focus?.()
      contents.sendInputEvent(input)
      return
    }
  }
  ipcMain.on(FORWARD_CHANNEL, onForward)

  const unsubscribe = control.onChange((sessionID) => {
    const window = shownIn(sessionID)
    if (window) sync(window)
    // A page that now exists (or no longer does) goes where its conversation is on screen.
    for (const [other, report] of reports) if (report.sessionID === sessionID) place(other)
  })

  // The conversation is gone: its pages, website tabs and state go. A window
  // closing (`keepWeb`) keeps its website tabs, out of every window.
  function forget(sessionID, { keepWeb = false } = {}) {
    // A window closing while the person has control (a sign-in after a
    // handover, say) keeps them in control: the website tabs stay detached,
    // the handover still waits, and only a hand-back gives them to the agent.
    const personKeeps = keepWeb && control.state(sessionID).control === "person"
    lastShown.delete(sessionID)
    directories.delete(sessionID)
    personDirectories.delete(sessionID)
    restored.delete(sessionID)
    busy.delete(sessionID)
    links.delete(sessionID)
    agentLinks.delete(sessionID)
    actLinks.delete(sessionID)
    agentUntil.delete(sessionID)
    revealed(sessionID)
    if (!personKeeps) {
      handovers.delete(sessionID)
      handoverMoved.delete(sessionID)
    }
    release(sessionID)
    host.forget(sessionID)
    if (keepWeb) {
      webPages.detach(sessionID)
      if (!personKeeps) reattachWeb(sessionID)
    } else {
      gate.cancelAll(sessionID, "stopped")
      personSites.forget(sessionID)
      webPages.forget(sessionID)
      budget.forget(sessionID)
      gate.clearTransfers(sessionID)
      activeTabs.delete(sessionID)
      views.delete(sessionID)
      detached.delete(sessionID)
    }
    control.forget(sessionID)
    if (personKeeps) control.takeOver(sessionID)
    if (!keepWeb) {
      library.forget(sessionID)
      saved.forget(sessionID)
      for (const folder of profile.otherDirectories()) savedPages(folder, undefined).forget(sessionID)
      push(sessionID)
    }
  }

  async function closeTab(sessionID, file) {
    const before = control.state(sessionID).file
    control.closeTab(sessionID, file)
    const { tabs, file: next } = control.state(sessionID)
    if (tabs.length === 0) {
      // Nothing left to show: the page and its root ids go; control stays as it was.
      release(sessionID)
      host.destroy(sessionID)
      push(sessionID)
      return
    }
    const directory = directoryOf(sessionID)
    if (next !== before && next !== undefined && directory !== undefined) await personOpen(sessionID, directory, next)
  }

  /** A website tab of the conversation the person names. */
  function webTab(sessionID, tab) {
    if (typeof tab !== "string" || !webPages.list(sessionID).some((entry) => entry.id === tab))
      throw new Error(`${String(tab)} is not a website tab of this conversation`)
    return tab
  }

  /** Back, forward or reload in a website tab the person drives; an unloaded tab reloads when shown. */
  function personHistory(sessionID, tab, action) {
    const contents = webPages.contents(sessionID, webTab(sessionID, tab))
    if (!contents) return
    gate.personInput(contents)
    const history = contents.navigationHistory ?? contents
    const step =
      action === "back" && history.canGoBack()
        ? () => history.goBack()
        : action === "forward" && history.canGoForward()
          ? () => history.goForward()
          : action === "reload"
            ? () => contents.reload()
            : undefined
    // No step, no mark. Marked before it starts: Electron starts a browser-initiated load inside the call.
    if (!step) return
    find.stop(sessionID, tab)
    personSites.paneLoad(sessionID, webTab(sessionID, tab), undefined)
    step()
  }

  // Only a safe, explicitly typed address can be replayed on the person's
  // request. Links, agent actions, redirects and form submissions never are.
  function personLoad(sessionID, tab, url, typed = false) {
    find.stop(sessionID, tab)
    const contents = webPages.contents(sessionID, tab)
    if (contents) gate.personInput(contents)
    showWeb(sessionID, tab)
    // Marked before it starts: Electron starts a browser-initiated load inside the call.
    personSites.paneLoad(sessionID, tab, url)
    const progress = navigation.get(webPages.contents(sessionID, tab))
    const load = progress?.start(url, typed && saveable(url) && !signedInSite(url) ? url : undefined)
    webPages.load(sessionID, tab, url).then(load?.loaded, (error) => load?.failed(error))
  }

  function openPages(sessionID, urls) {
    // Validate the whole request before opening the first tab.
    const addresses = urls.map((url) => personURL(url, sidecar))
    const tabs = addresses.map((url) => {
      const existing = webPages.list(sessionID).find((item) => item.url === url)
      if (existing) {
        showWeb(sessionID, existing.id)
        return existing.id
      }
      const { tabId } = webPages.open(sessionID)
      personLoad(sessionID, tabId, url)
      return tabId
    })
    return { tab: tabs.at(-1) }
  }

  const engine = {
    control,
    pages,
    roots,
    cursor,
    takeOver,
    /** The executor's freeze-frame (see freeze above); here for tests and the smoke. */
    freeze,
    /** Website tabs: their host, gate and web session, and the hosts the person signed in to. */
    web: {
      pages: webPages,
      gate,
      session: shared.session,
      persistent: shared.persistent,
      backend: shared.backend,
      signedIn: signIns.hosts,
      /** The https origins the person opened in each conversation's tabs (person-sites.mjs). */
      personSites,
    },
    /** Shows the conversation's page (its visual, or its active website tab) in a local window at `rect`, under its overlay. */
    attach(sessionID, window, rect) {
      if (!windows.local(window)) throw new Error("Visual pages are shown only in a local workspace window")
      const entry = overlayFor(window)
      if (entry.sessionID !== undefined && entry.sessionID !== sessionID) {
        host.detach(entry.sessionID)
        webPages.detach(entry.sessionID)
        // The cursor marked a spot on the page just replaced: over this one it
        // would point at nothing (seen in the smoke as a ring and label left
        // where the previous conversation's agent last clicked).
        entry.cursor.hide()
      }
      // Another page of the same conversation (a tab switch, the visual for a
      // website): the cursor marked a spot on the page that left.
      const page =
        viewOf(sessionID) === "web" ? `web:${activeTabs.get(sessionID)}` : `visual:${control.state(sessionID).file}`
      if (entry.sessionID === sessionID && entry.page !== undefined && entry.page !== page) entry.cursor.hide()
      if (entry.page !== page) entry.url = undefined
      entry.page = page
      const elsewhere = shownIn(sessionID)
      if (elsewhere && elsewhere !== window) release(sessionID)
      // Never a visual page and a website tab in the window at once: one leaves before the other comes.
      if (viewOf(sessionID) === "web") {
        host.detach(sessionID)
        webPages.attach(sessionID, activeTabs.get(sessionID), window, rect)
      } else {
        webPages.detach(sessionID)
        pages.attach(sessionID, window, rect)
      }
      lastShown.set(sessionID, window)
      entry.sessionID = sessionID
      entry.rect = rect
      sync(window)
      if (attachedNow(sessionID)) revealed(sessionID)
    },
    detach(sessionID) {
      release(sessionID)
      host.detach(sessionID)
      webPages.detach(sessionID)
    },
    /** The conversation is gone: its page, website tabs, root ids and control state go too. */
    forget: (sessionID) => forget(sessionID),
    handBack,
    /**
     * The pane of a local window: which conversation it shows, where, and whether
     * it can be seen. `rect` is in window DIPs.
     */
    report(window, value) {
      if (!windows.local(window)) return
      traceWindow(window)
      const report = readReport(value)
      trace("report", {
        window: window.id,
        value,
        read: Boolean(report),
        control: report?.sessionID ? control.state(report.sessionID).control : undefined,
      })
      if (!report) return
      if (!reports.has(window)) {
        window.once("closed", () => {
          const last = reports.get(window)
          reports.delete(window)
          if (last?.sessionID !== undefined)
            for (const [other, r] of reports) if (r.sessionID === last.sessionID) place(other)
        })
      }
      reports.set(window, report)
      place(window)
    },
    /** A pane action of the person's, or "forget" when the workspace deleted the conversation. */
    async act(sessionID, action, file) {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (action === "take_over") return takeOver(sessionID)
      if (action === "hand_back") return handBack(sessionID)
      if (action === "forget") return forget(sessionID)
      // The agent's turn ended (the workspace saw the conversation go idle): its cursor goes.
      if (action === "turn_end") return cursor.hide(sessionID)
      if (action !== "switch_tab" && action !== "close_tab") throw new Error(`Unknown visual control action: ${action}`)
      if (control.state(sessionID).control === "agent" && busy.has(sessionID)) {
        throw new Error("The agent is using the visual: wait until it is done, or take over")
      }
      if (typeof file !== "string" || !control.state(sessionID).tabs.includes(file)) {
        throw new Error(`${file} is not open in this conversation`)
      }
      if (action === "close_tab") return closeTab(sessionID, file)
      const directory = directoryOf(sessionID)
      if (directory === undefined) throw new Error("The visual's project folder is not known")
      await personOpen(sessionID, directory, file)
    },
    /**
     * The person's browsing in the pane's website tabs: address, history, tabs
     * and the link bar. Free while they have control or the agent is idle; no
     * approval or confirmation applies to it.
     * @returns {Promise<{ tab?: string } | undefined>}
     */
    async browse(sessionID, action, args = {}) {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (!WEB_ACTIONS.has(action)) throw new Error(`Unknown browser action: ${action}`)
      if (!args || typeof args !== "object") throw new Error("args must be an object")
      if (action === "stop_find") {
        find.stop(sessionID, args.tab)
        return
      }
      if (action === "find") {
        find.search(sessionID, args)
        return { tab: args.tab }
      }
      if (action === "zoom") {
        const target = visibleWebsite(sessionID, args.tab)
        if (!target || control.state(sessionID).control !== "person" || waitingFor(sessionID))
          throw new Error(
            "Zoom is available on the current visible website while you have control and the page is idle.",
          )
        zoom.change(target.contents, args.direction)
        push(sessionID)
        return { tab: args.tab }
      }
      if (action === "dismiss_link") {
        links.delete(sessionID)
        push(sessionID)
        return
      }
      if (control.state(sessionID).control === "agent" && busy.has(sessionID)) {
        throw new Error("The agent is using the browser: wait until it is done, or take over")
      }
      if (libraryActions.has(action)) {
        const tabs = webPages.list(sessionID).map((tab) => withHistory(sessionID, tab))
        return library.act(
          sessionID,
          action,
          args,
          tabs,
          viewOf(sessionID) === "web" ? activeTabs.get(sessionID) : undefined,
        )
      }
      if (action === "save_page" || action === "mark_signed_in") {
        const current = webPages.list(sessionID).find((item) => item.id === args.tab)
        if (
          !current ||
          viewOf(sessionID) !== "web" ||
          current.id !== activeTabs.get(sessionID) ||
          current.url !== args.url
        )
          throw new Error("The page changed. Check the address and try again.")
        const progress = navigation.get(webPages.contents(sessionID, current.id))
        if (progress?.status().loading || progress?.hideAddress())
          throw new Error("Wait for the page to load and try again.")
        if (action === "mark_signed_in") {
          // Passwordless and single-page logins can leave the address unchanged.
          // Only the person can report one, without inspecting their page or cookies.
          if (!handovers.has(sessionID) || control.state(sessionID).control !== "person")
            throw new Error("Only available during a sign-in handover.")
          signIns.add(hostOf(personURL(current.url, sidecar)))
          for (const id of webPages.sessions()) push(id)
          return
        }
        if (signedInSite(current.url)) throw new Error("Pages on sites with a sign-in cannot be saved.")
        saved.change(sessionID, current.url, true)
        push(sessionID)
        return
      }
      if (action === "remove_page" || action === "reopen_page") {
        if (!saved.list(sessionID).includes(args.url)) throw new Error("This page is no longer saved.")
        if (action === "remove_page") {
          saved.change(sessionID, args.url, false)
          push(sessionID)
          return
        }
        return openPages(sessionID, [args.url])
      }
      if (action === "navigate" || action === "open_address") {
        // Validate before opening a tab: an invalid address must never evict one.
        const url = address(args.url, sidecar)
        const tab = action === "navigate" ? webTab(sessionID, args.tab) : webPages.open(sessionID).tabId
        personLoad(sessionID, tab, url, true)
        return { tab }
      }
      if (action === "retry") {
        const tab = webTab(sessionID, args.tab)
        const url = navigation.get(webPages.contents(sessionID, tab))?.retry()
        if (!url || !saveable(url) || signedInSite(url)) throw new Error("Enter the address again to retry.")
        personLoad(sessionID, tab, personURL(url, sidecar), true)
        return { tab }
      }
      if (action === "back" || action === "forward" || action === "reload") {
        personHistory(sessionID, args.tab, action)
        return { tab: args.tab }
      }
      if (action === "new_tab") {
        const { tabId } = webPages.open(sessionID)
        showWeb(sessionID, tabId)
        return { tab: tabId }
      }
      if (action === "open_link") {
        const url = personURL(args.url, sidecar)
        links.delete(sessionID)
        const { tabId } = webPages.open(sessionID)
        personLoad(sessionID, tabId, url)
        return { tab: tabId }
      }
      if (action === "switch_tab") {
        const tab = webTab(sessionID, args.tab)
        showWeb(sessionID, tab)
        return { tab }
      }
      if (action === "close_tab") {
        const tab = webTab(sessionID, args.tab)
        const closing = webPages.list(sessionID).find((item) => item.id === tab)
        library.close(sessionID, closing && withHistory(sessionID, closing))
        webPages.close(sessionID, tab)
        if (activeTabs.get(sessionID) === tab || !activeTabs.has(sessionID))
          showWeb(sessionID, webPages.list(sessionID).at(-1)?.id)
        return
      }
      // switch_visual
      views.delete(sessionID)
      relocate(sessionID)
    },
    /** "Sign out of all sites": the web partition's storage and cache, and the signed-in hosts. */
    async signOut() {
      find.stopAll()
      await shared.session.clearStorageData()
      await shared.session.clearCache()
      shared.session.clearAuthCache?.()
      signIns.clear()
      gate.clearTransfers()
      saved.clear()
      library.clear()
      // Open pages keep their tokens in memory: each live website tab loads
      // again, signed out (a tab not loaded loads fresh when shown).
      for (const sessionID of webPages.sessions())
        for (const tab of webPages.list(sessionID)) {
          const contents = tab.loaded ? webPages.contents(sessionID, tab.id) : undefined
          if (contents && !contents.isDestroyed()) contents.reload()
        }
      for (const sessionID of new Set([...reports.values()].map((report) => report.sessionID)))
        if (sessionID !== undefined) push(sessionID)
    },
    /** Whether sign-ins outlive the app (a keyring encrypts them), and the store Chromium chose. */
    profile() {
      return { persistent: shared.persistent, backend: shared.backend, active: profile.active, next: profile.next }
    },
    selectProfile(name) {
      profile.select(name)
      return engine.profile()
    },
    /** "Open in Browser": the person opens a project file in the conversation's page. */
    async open(sessionID, directory, file) {
      if (!files) throw new Error("This browser supports websites only.")
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (typeof directory !== "string" || !path.isAbsolute(directory))
        throw new Error("directory must be an absolute path")
      if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("file must be an absolute path")
      const folder = await personDirectory(sessionID, directory)
      await personOpen(sessionID, folder, file)
      if (!directories.has(sessionID)) personDirectories.set(sessionID, folder)
    },
    /**
     * The pane's Export menu: a new file beside the visual, in its exports/
     * folder. In turn with the agent's commands, whoever has control.
     * @returns {Promise<string>} the file's absolute path
     */
    async exportAs(sessionID, kind, options) {
      if (!files) throw new Error("File exports are unavailable on this platform.")
      if (typeof sessionID !== "string" || !sessionID) throw new Error("sessionID must be a non-empty string")
      if (!EXPORT_KINDS.has(kind)) throw new Error("Unknown visual export")
      if (WEB_EXPORTS.has(kind)) return exportWeb(sessionID, kind)
      const directory = directoryOf(sessionID)
      if (directory === undefined || control.state(sessionID).file === undefined)
        throw new Error("No visual is open in this conversation")
      const duration = typeof options?.duration === "number" ? options.duration : undefined
      const args = { kind, ...(duration !== undefined ? { duration } : {}) }
      const outcome = await control.run(sessionID, "export", args, (signal) =>
        execute({ sessionID, directory, action: "export", args }, signal),
      )
      if (outcome.status !== "ran") throw new Error("The visual could not be exported")
      return outcome.value.result.path
    },
  }

  let stopping
  running = {
    engine,
    stop() {
      stopping ??= (async () => {
        ipcMain.removeListener(TAKE_OVER_CHANNEL, onTakeOver)
        ipcMain.removeListener(FORWARD_CHANNEL, onForward)
        unsubscribe()
        notes.close()
        await channel.close()
        recorder.stop()
        find.stopAll()
        host.stop()
        webPages.stop()
        if (webHooks.gate === gate) webHooks.gate = undefined
        for (const [window, entry] of overlays) {
          // One waiting to leave (see sync) goes too.
          if (!window.isDestroyed() && (entry.on || entry.leaving)) window.contentView.removeChildView(entry.view)
          entry.leaving = undefined
          if (!entry.contents.isDestroyed()) entry.contents.close()
        }
        overlays.clear()
        if (!hostWindow.isDestroyed()) hostWindow.destroy()
        running = undefined
      })()
      return stopping
    },
  }
  return { url: channel.url, token: channel.token, stop: running.stop, engine, mode }
}
