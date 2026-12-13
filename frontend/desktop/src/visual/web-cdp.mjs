// Executes the agent's website commands on a conversation's website tabs, on
// the command core it shares with the visual executor (cdp-core.mjs).
//
// What a page says is read in the shell's own isolated world (Electron's
// executeJavaScriptInIsolatedWorld): the password tracker and the submit watch
// live there from the tab's first dom-ready, debugger or not, so they also know
// a page loaded while the person had control. That world reaches the main
// frame and the frames of its origin; every other frame (cross-origin, in this
// process or out of it) is reached through the debugger, in an isolated world
// of the frame's own session (flattened Target.setAutoAttach). The debugger
// otherwise only sends input and takes captures.
//
// The executor never decides an approval: each command carries the backend's
// site lists. Reading, capturing and acting need the tab's top-level site
// approved, and input into a frame needs that frame's site approved; what the
// agent's command causes beyond that (navigations, submits, downloads, uploads)
// the gate (web-gate.mjs) holds, and the pending items come back with the result.
// No "electron" import: tabs, contents and the gate are passed in, so this is
// tested from bun.
import path from "node:path"
import {
  CURSOR_PAUSE_MS,
  GONE,
  PASSWORD_COPY,
  changedBeforeInput,
  createCore,
  delay,
  exceptionText,
  noMatch,
  pageError,
  selectorOf,
} from "./cdp-core.mjs"
import { inputEvents, replaceTextEvents } from "./cdp-input.mjs"
import { TWO_FRAMES, locateExpression, onAimedExpression } from "./cdp-page.mjs"
import {
  PASSWORD_TRACKER,
  READ_CAPS,
  SIGN_IN_CAPS,
  SUBMIT_WATCH,
  extractExpression,
  passwordTracker,
  readExpression,
  readPage,
  SNAPSHOT_CAPS,
  aimedLabelExpression,
  refPathExpression,
  snapshotExpression,
  guardExpression,
  refuseExpression,
  refusePassword,
} from "./web-page.mjs"
import { NOT_OPENED_PAGE } from "./policy.mjs"
import { refusedURL, siteState } from "./web-policy.mjs"

/** The shell's isolated world in website tabs (main frame and frames of its origin). */
export const WEB_WORLD = 1_001
/** The isolated world the debugger creates in every other frame. */
export const WEB_WORLD_NAME = "openscience-web"
export { PASSWORD_COPY }
export const UNCHECKED_COPY = "Could not check this frame, so nothing was typed. Try again."
export const CLOSED_FRAME_COPY =
  "The target is over a frame inside a closed shadow root, whose site cannot be checked, so nothing was sent."
/**
 * How long the password guard holds after it is set: renewed before each piece
 * of typing, so it lapses soon after an act that stopped early (a take-over, an
 * abort, a timeout) even where nothing could clear it.
 */
const TYPING_GUARD_MS = 1_500

/** @param {string | undefined} selector */
const goneBeforeSet = (selector) =>
  `The element for ${selector} left the page before its value was set (the page replaced it), so nothing was set. Try again.`

export const BOTH_TARGETS_COPY =
  "act takes one target, `ref`, `selector` or `point`, not two: input goes to one target. Give the ref or the selector, or only the point."
/** How long a result waits for its page's snapshot before going without one. */
export const SNAPSHOT_MS = 3_000
const isRef = (selector) => typeof selector === "string" && /^\s*ref=e\d+\s*$/.test(selector)
/** An act whose tab never drew (no animation frames within two waits): no input was sent. */
export const NOT_DRAWN_COPY = "The page had not drawn yet, so nothing was clicked or typed. Try the action again."

// A load may take the action timeout; the guard waits a little longer, so the
// load is stopped before the guard reloads the page.
const OPEN_GRACE_MS = 5_000
/** How long after the agent's input a navigation it caused may take to start. */
export const SETTLE_MS = 300
/** How long a navigation the agent's input started is waited for before the command returns anyway. */
const NAVIGATION_MS = 15_000
const POLL_MS = 25
/** A confirmation may let a download through: its answer waits for the file, up to this long. */
const ANSWER_MS = 10 * 60_000
// Every command ends within this, whatever it waits on (a crashed page's
// reload, a load its guard keeps re-arming): then it fails saying so, and the
// tab is free for the next one. A held step's answer (confirm, the person's
// own wait) and a download (its own limits) are not cut short.
const COMMAND_CAP_MS = 60_000
const UNCAPPED = new Set(["browser_confirm", "browser_download"])
const MAX_FRAME_DEPTH = 8

/** Every element that can hold a frame: <object> and <embed> show pages too. */
const FRAME_OWNERS = "iframe, frame, object, embed"
const AUTO_ATTACH = Object.freeze({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
const EXTRACT_KINDS = new Set(["table", "list", "links"])

function originOf(url) {
  try {
    const origin = new URL(url).origin
    return origin === "null" ? "" : origin
  } catch {
    return ""
  }
}

function hostOf(url) {
  try {
    const name = new URL(url).hostname
    return name.endsWith(".") ? name.slice(0, -1) : name
  } catch {
    return ""
  }
}

function sitesOf(value) {
  const list = (v) => (Array.isArray(v) && v.every((entry) => typeof entry === "string") ? v : undefined)
  const origins = list(value?.origins)
  const domains = list(value?.domains)
  const blocked = list(value?.blocked)
  if (!origins || !domains || !blocked) throw new Error("args.sites must carry origins, domains and blocked lists")
  return { origins, domains, blocked }
}

function checkPoint(point) {
  if (point === undefined) return
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error("point needs numeric x and y")
}

/**
 * The address a frame is judged by: its URL, or for a document with no address
 * of its own (about:blank, about:srcdoc, a data: or blob: document) the
 * security origin the frame tree reports for it.
 */
function judgedURL(frame) {
  if (/^https?:/i.test(frame.url ?? "")) return frame.url
  return /^https?:/i.test(frame.origin ?? "") ? frame.origin : (frame.url ?? "")
}

/**
 * Refused when the site is not approved: blocked, or not yet approved. The
 * origin is the refused page's own (a frame's may differ from its tab's in
 * scheme or port): the backend asks about that site.
 */
function refusal(url, lists) {
  const state = siteState(url, lists)
  if (state === "approved") return undefined
  const origin = originOf(url)
  return { reason: state === "blocked" ? "blocked" : "unapproved", host: hostOf(url), ...(origin ? { origin } : {}) }
}

/**
 * Runs `body` (an expression over `window` and `document`) in the frame's own
 * world and in every frame below it that this world can reach (those of its
 * origin), main frame first: `[{ origin, value?, error? }]`. Globals are taken
 * through each frame's prototypes, which its page cannot change or shadow.
 */
function inFrames(body, child = body) {
  return `(() => {
  const out = []
  const top = (window, document) => (${body})
  const inner = (window, document) => (${child})
  const visit = (win, depth) => {
    const entry = { origin: "", href: "" }
    try {
      entry.origin = String(win.location.origin)
      entry.href = String(win.location.href)
    } catch {}
    try {
      entry.value = (depth === 0 ? top : inner)(win, win.document)
    } catch (error) {
      entry.error = String((error && error.message) || error)
    }
    out.push(entry)
    if (depth >= ${MAX_FRAME_DEPTH}) return
    let frames = []
    try {
      frames = win.Document.prototype.querySelectorAll.call(win.document, ${JSON.stringify(FRAME_OWNERS)})
    } catch {}
    for (let i = 0; i < frames.length; i++) {
      let doc = null
      try {
        doc = frames[i].contentDocument
      } catch {}
      if (doc && doc.defaultView) visit(doc.defaultView, depth + 1)
    }
  }
  visit(window, 0)
  return out
})()`
}

/** The tracker, installed in every frame the shell's world reaches. */
const TRACK_FRAMES = inFrames(PASSWORD_TRACKER)
/** How long a tab's frame scan may take before the next one may start. */
const FRAME_SCAN_MS = 5_000

/**
 * True when the frame's focused element is a tracked password field. Asked of
 * every frame, focused or not: a tab nobody looks at has no focus to ask about
 * (document.hasFocus() is false in all its frames), and the keys still go to
 * the element its frames keep focused, so any frame's counts (over-refusing is safe).
 */
const FOCUSED_PASSWORD = refuseExpression({})

/** The main frame's address and what `body` answered there, read together. */
const withHref = (body) => `({ href: String(window.location.href), value: (${body}) })`

/**
 * Whether typing at `point` (main-frame coordinates) would go into a tracked
 * password field, following frames of this origin down to the one under the
 * point; null when the point is over a frame this world cannot reach.
 */
function refuseAtPoint(point) {
  return `(() => {
  let win = window
  let x = ${Number(point.x)}
  let y = ${Number(point.y)}
  for (let depth = 0; depth < ${MAX_FRAME_DEPTH}; depth++) {
    let el = win.Document.prototype.elementFromPoint.call(win.document, x, y)
    // Into open shadow roots: the document answers with their host.
    for (let inner = 0; el && el.shadowRoot && inner < 32; inner++) {
      const deeper = el.shadowRoot.elementFromPoint(x, y)
      if (!deeper || deeper === el) break
      el = deeper
    }
    const owner =
      el instanceof win.HTMLIFrameElement ||
      el instanceof win.HTMLFrameElement ||
      el instanceof win.HTMLObjectElement ||
      el instanceof win.HTMLEmbedElement
    if (!owner) break
    let doc = null
    try {
      doc = el.contentDocument ?? null
    } catch {}
    // Its page out of this world's reach: unknown here (the caller asks the frame's own world).
    // An <object> showing no page (an image, nothing) is no frame: judged as it is.
    if (!doc || !doc.defaultView) {
      let shows = true
      if (el instanceof win.HTMLObjectElement) {
        try {
          shows = Boolean(el.contentWindow)
        } catch {}
      }
      if (!shows) break
      return null
    }
    const box = win.Element.prototype.getBoundingClientRect.call(el)
    x -= box.left + el.clientLeft
    y -= box.top + el.clientTop
    win = doc.defaultView
  }
  return ((window, document) => {
    ;(${passwordTracker})()
    return (${refusePassword})({ point: { x, y } })
  })(win, win.document)
})()`
}

/**
 * The element under a point in a debugger world, into open shadow roots (the
 * document answers with their host). A closed one answers with its host: the
 * caller looks inside it through the debugger.
 */
const hitExpression = (x, y) => `(() => {
  let el = window.Document.prototype.elementFromPoint.call(document, ${Number(x)}, ${Number(y)})
  for (let depth = 0; el && el.shadowRoot && depth < 32; depth++) {
    const inner = el.shadowRoot.elementFromPoint(${Number(x)}, ${Number(y)})
    if (!inner || inner === el) break
    el = inner
  }
  return el ?? null
})()`

/**
 * The element that has the focus in a debugger world, into open shadow roots;
 * a frame element when the focus is inside that frame.
 */
const FOCUSED_ELEMENT = `(() => {
  let el = document.activeElement
  for (let depth = 0; el && el.shadowRoot && el.shadowRoot.activeElement && depth < 32; depth++)
    el = el.shadowRoot.activeElement
  return el ?? null
})()`

/** Tags whose elements may hold a frame; whether one does, the debugger says (`frameId`). */
const FRAME_TAG = /^(iframe|frame|object|embed)$/i

/** An element that must hold a frame to be what it is: one without is not yet judged. */
const FRAME_ONLY = /^(iframe|frame)$/i

/** A CDP node that is a password field: type=password, or autocomplete current-/new-password. */
function passwordNode(node) {
  const name = String(node?.nodeName ?? "").toUpperCase()
  if (name !== "INPUT" && name !== "TEXTAREA") return false
  const attrs = node.attributes ?? []
  const attr = (key) => {
    for (let i = 0; i + 1 < attrs.length; i += 2)
      if (String(attrs[i]).toLowerCase() === key) return String(attrs[i + 1])
    return undefined
  }
  if (
    name === "INPUT" &&
    String(attr("type") ?? "")
      .trim()
      .toLowerCase() === "password"
  )
    return true
  const tokens = String(attr("autocomplete") ?? "")
    .toLowerCase()
    .split(/\s+/)
  return tokens.includes("current-password") || tokens.includes("new-password")
}

export const DEEP_FRAME_COPY = "The target is inside frames nested too deep to check their sites, so nothing was sent."
const CONTENT_OFFSET = `function () {
  const box = this.getBoundingClientRect()
  return { x: box.left + this.clientLeft, y: box.top + this.clientTop }
}`

/**
 * Resolves (once per document) when the person signs in: a form is submitted
 * while a visible password or one-time-code field is on the page, or the page
 * goes away after they typed into a password or code field while one shows.
 * Reads no field's value.
 */
function signInWatch(read) {
  const state = window[Symbol.for("openscience.web")]
  if (!state) throw new Error("the password tracker is not installed in this world")
  if (!state.signInWatch) {
    const element = window.Element.prototype
    const attr = (el, name) => element.getAttribute.call(el, name)
    const hub = { typed: false, fired: false, waiters: [] }
    state.signInWatch = hub
    const showing = () => {
      try {
        const page = read({ text: 0, links: 0, fields: 0 })
        return page.signIn.password || page.signIn.otp
      } catch {
        return false
      }
    }
    const fire = () => {
      if (hub.fired) return
      hub.fired = true
      for (const resolve of hub.waiters.splice(0)) resolve(true)
    }
    const sensitive = (el) => {
      if (!(el instanceof window.HTMLInputElement || el instanceof window.HTMLTextAreaElement)) return false
      if (state.tracked(el)) return true
      const type = String(attr(el, "type") ?? "").toLowerCase()
      const mode = String(attr(el, "inputmode") ?? "").toLowerCase()
      const auto = String(attr(el, "autocomplete") ?? "").toLowerCase()
      return auto.includes("one-time-code") || type === "tel" || type === "number" || mode === "numeric"
    }
    window.addEventListener(
      "input",
      (event) => {
        const path = event.composedPath()
        if (sensitive(path.length > 0 ? path[0] : event.target)) hub.typed = true
      },
      true,
    )
    window.addEventListener("submit", () => showing() && fire(), true)
    window.addEventListener("pagehide", () => hub.typed && showing() && fire(), true)
  }
  const hub = state.signInWatch
  if (hub.fired) return Promise.resolve(true)
  return new Promise((resolve) => hub.waiters.push(resolve))
}

/** A promise for the person signing in on this document (see signInWatch). */
export const SIGNIN_WATCH = `((${passwordTracker})(), (${signInWatch})((caps) => (${readPage})(caps)))`

/**
 * `code` (an expression, its value or a promise for it) wrapped so the page
 * script never throws across the isolated-world boundary: Electron answers a
 * throw with only "Script failed to execute", so the error comes back as a
 * value, `{ thrown }`, and the value as `{ value }`.
 */
export const caught = (code) =>
  `(async () => { try { return { value: await (${code}) } } catch (error) { return { thrown: String((error && error.message) || error) } } })()`

/** A `type` with no target, while the focus is not in a text field. */
export const NOT_EDITABLE_COPY =
  "The focus is not in a text field, so nothing was typed. Click a text field first, or give the field as the target."

// Whether the focused element (into open shadow roots) takes typed text: a
// text-like input or a text area that is enabled and writable, or an editable area.
const FOCUSED_EDITABLE = `(() => {
  let el = document.activeElement
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
  if (!el || el === document.body || el === document.documentElement) return false
  if (el.isContentEditable) return true
  const tag = String(el.tagName || "").toLowerCase()
  if (tag === "textarea") return !el.disabled && !el.readOnly
  if (tag !== "input" || el.disabled || el.readOnly) return false
  return !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(String(el.type || ""))
})()`

const watchedTabs = new WeakSet()

// contents -> the count of its main-frame loads (did-navigate: never a move
// within the page). A result names it as `document`, so the backend keeps a
// snapshot only for the document it is of, also at the same address.
const documents = new WeakMap()
function documentOf(contents) {
  if (!documents.has(contents)) {
    documents.set(contents, 1)
    contents.on?.("did-navigate", () => documents.set(contents, documents.get(contents) + 1))
  }
  return documents.get(contents)
}

/**
 * The shell's watch on a website tab's contents, from its first page on and
 * whoever has control: on every dom-ready the password tracker goes into each
 * frame the shell's world reaches, the submit watch hands each record to the
 * gate (re-armed after each), and the sign-in watch tells `onSignIn(contents,
 * url)` once per page. Frames that load later get the tracker too.
 * @param {any} contents
 * @param {{ gate: { submitted(contents: any, record: any): void }, onSignIn(contents: any, url: string): void, world?: number, scanMs?: number }} options
 */
export function watchTab(contents, { gate, onSignIn, world = WEB_WORLD, scanMs = FRAME_SCAN_MS }) {
  if (watchedTabs.has(contents)) return
  watchedTabs.add(contents)
  // Counted from its first page on.
  documentOf(contents)
  let generation = 0
  const run = (code) =>
    Promise.resolve().then(() => contents.executeJavaScriptInIsolatedWorld(world, [{ code }], false))
  const current = (gen) => gen === generation && !contents.isDestroyed()
  // One frame scan at a time; frames that finish meanwhile get one more after
  // it. Electron's isolated-world call waits for did-stop-loading while the
  // main frame loads, a listener per call: a scan per subframe of a loading
  // page piled them up (Node's leak warning at 11).
  let scanning = false
  let again = false
  const trackFrames = () => {
    if (scanning) return void (again = true)
    scanning = true
    // One that never answers (a renderer swapped mid-call) is given up after
    // scanMs: the next frames are scanned all the same. Not while the main
    // frame still loads: Electron's call is waiting for its end then, not hung
    // (giving it up would add another did-stop-loading listener per scanMs).
    let timer
    const bound = new Promise((done) => {
      const check = () => {
        if (contents.isDestroyed() || contents.isLoadingMainFrame?.() !== true) done(undefined)
        else timer = setTimeout(check, scanMs)
      }
      timer = setTimeout(check, scanMs)
    })
    Promise.race([run(TRACK_FRAMES).catch(() => {}), bound]).finally(() => {
      clearTimeout(timer)
      scanning = false
      if (!again || contents.isDestroyed()) return
      again = false
      trackFrames()
    })
  }
  const submits = (gen) => {
    run(SUBMIT_WATCH).then(
      (record) => {
        if (!current(gen)) return
        if (record && typeof record === "object") gate.submitted(contents, record)
        submits(gen)
      },
      () => {},
    )
  }
  contents.on("dom-ready", () => {
    const gen = ++generation
    // The page the sign-in happens on: the next page may have committed by the time it is told.
    const url = contents.getURL()
    trackFrames()
    submits(gen)
    run(SIGNIN_WATCH).then(
      (signed) => signed === true && onSignIn(contents, url),
      () => {},
    )
  })
  contents.on("did-frame-finish-load", (_event, isMainFrame) => {
    if (!isMainFrame) trackFrames()
  })
}

/**
 * @typedef {{ id: string, url: string, title: string, loaded: boolean, signedIn: boolean }} WebTab
 * @param {{
 *   pages: {
 *     open(sessionID: string): { tabId: string, closed?: string },
 *     list(sessionID: string): WebTab[],
 *     contents(sessionID: string, tabId: string): any,
 *     load(sessionID: string, tabId: string, url: string): Promise<{ url: string, title: string, status?: number }>,
 *     withRendering<T>(sessionID: string, tabId: string, fn: (view: any) => Promise<T>): Promise<T>,
 *     isAttached(sessionID: string, tabId: string): boolean,
 *     close(sessionID: string, tabId: string): void,
 *     fallingBack?(contents: any): boolean,
 *     insecure?(url: string, contents: any): boolean,
 *   },
 *   gate: any,
 *   cursor: {
 *     show(label: string, box: object, sessionID: string): Promise<number | void>,
 *     ready?(sessionID: string): Promise<void>,
 *   },
 *   signedIn: (url: string) => boolean,
 *   active: { get(sessionID: string): string | undefined, set(sessionID: string, tabId: string | undefined): void },
 *   sidecar?: () => string | undefined,
 *   sleep?: (ms: number) => Promise<void>,
 *   timeoutMs?: number,
 *   kill?: (pid: number) => void,
 *   crop?: any,
 *   pollMs?: number,
 *   settleMs?: number,
 * }} options
 * `active` is the conversation's active website tab (the pane shows it); an
 * agent command without `tab` acts on it.
 */
export function createWebExecutor({
  pages,
  gate,
  cursor,
  signedIn,
  active,
  sidecar = () => undefined,
  sleep,
  timeoutMs,
  kill,
  crop,
  pollMs = POLL_MS,
  settleMs = SETTLE_MS,
  capMs = COMMAND_CAP_MS,
}) {
  const core = createCore({ sleep, timeoutMs, kill, crop })
  const pause = (ms) => delay(ms)
  /** contents -> sessionId -> a flattened child target ({ sessionId, targetId, type, url }). */
  const targets = new WeakMap()
  const tracked = new WeakSet()
  /** contents -> the debugger worlds (session, context) where an act set the password guard. */
  const armed = new WeakMap()
  /** contents -> the agent's load still running behind a held request. */
  const inflight = new WeakMap()

  const keyOf = (sessionID, tabId) => `${sessionID}\n${tabId}`
  /**
   * sessionID -> the next ref number, for all of the conversation's tabs: a
   * ref names one element of one document of one tab, never another's. Each
   * snapshot reserves a block (as many as it may list), so two at once, or one
   * that timed out, never hand out the same numbers. Kept for the
   * conversation: starting again on a tab's close would let a closed tab's
   * refs name elements of the next tab.
   */
  const refsNext = new Map()
  const split = (key) => {
    const at = key.indexOf("\n")
    return [key.slice(0, at), key.slice(at + 1)]
  }
  // The page a hung command crashes and loads again: the command's tab.
  const recoverPages = {
    contents: (key) => pages.contents(...split(key)),
    withRendering: (key, fn) => pages.withRendering(...split(key), fn),
  }

  function childrenOf(contents) {
    let map = targets.get(contents)
    if (!map) targets.set(contents, (map = new Map()))
    return map
  }

  // Child targets come and go with the page: each new one auto-attaches its
  // own children, gets the tracker in its frames' debugger world, and is let run.
  function track(contents) {
    if (tracked.has(contents)) return
    tracked.add(contents)
    const dbg = contents.debugger
    const children = childrenOf(contents)
    dbg.on("message", (_event, method, params) => {
      try {
        if (method === "Target.attachedToTarget") {
          const sessionId = params?.sessionId
          const info = params?.targetInfo ?? {}
          if (typeof sessionId !== "string") return
          children.set(sessionId, { sessionId, targetId: info.targetId, type: info.type, url: info.url ?? "" })
          const send = (name, args) => {
            try {
              Promise.resolve(dbg.sendCommand(name, args, sessionId)).catch(() => {})
            } catch {}
          }
          if (info.type === "iframe") {
            send("Page.addScriptToEvaluateOnNewDocument", {
              source: PASSWORD_TRACKER,
              worldName: WEB_WORLD_NAME,
              runImmediately: true,
            })
            // Keys land on the element the frame keeps focused, window focus or not.
            send("Emulation.setFocusEmulationEnabled", { enabled: true })
          }
          send("Target.setAutoAttach", AUTO_ATTACH)
          send("Runtime.runIfWaitingForDebugger")
        } else if (method === "Target.detachedFromTarget") {
          children.delete(params?.sessionId)
        } else if (method === "Target.targetInfoChanged") {
          const info = params?.targetInfo
          for (const child of children.values())
            if (child.targetId === info?.targetId) child.url = info.url ?? child.url
        }
      } catch {
        // A malformed event must never throw out of the debugger's emitter.
      }
    })
    dbg.on("detach", () => {
      if (!dbg.isAttached()) children.clear()
    })
  }

  async function autoAttach(ctx) {
    // A new attach knows none of the old one's child sessions.
    childrenOf(ctx.contents).clear()
    // The tab acts as focused although the person's keyboard is in the chat:
    // focus and the focused element behave as in a focused window.
    await ctx.call("Emulation.setFocusEmulationEnabled", { enabled: true })
    await ctx.call("Page.addScriptToEvaluateOnNewDocument", {
      source: PASSWORD_TRACKER,
      worldName: WEB_WORLD_NAME,
      runImmediately: true,
    })
    await ctx.call("Target.setAutoAttach", AUTO_ATTACH)
  }

  function attachWeb(ctx, contents) {
    track(contents)
    return core.attachTo(ctx, contents, { label: "the website tab", enable: autoAttach })
  }

  function callIn(ctx, session, method, params) {
    if (session === undefined) return ctx.call(method, params)
    if (ctx.stopped) return Promise.reject(new Error("cancelled"))
    return ctx.race(Promise.resolve(ctx.dbg.sendCommand(method, params, session)))
  }

  /** Runs `code` in the shell's world of the tab's main frame. */
  async function inWorld(ctx, contents, code) {
    let answer
    try {
      answer = await ctx.race(
        Promise.resolve().then(() =>
          contents.executeJavaScriptInIsolatedWorld(WEB_WORLD, [{ code: caught(code) }], false),
        ),
      )
    } catch (error) {
      if (ctx.stopped) throw error
      throw pageError(error instanceof Error ? error.message : String(error))
    }
    // The page script threw: its own message (a stale ref, a bad selector), which
    // Electron would have replaced with its generic "Script failed to execute".
    if (answer && typeof answer === "object" && "thrown" in answer) throw pageError(answer.thrown)
    return answer?.value
  }

  /** A frame's address and security origin as the frame tree reports them now (`frameId` undefined: the session's main frame). */
  async function frameInfo(ctx, session, frameId) {
    const tree = (await callIn(ctx, session, "Page.getFrameTree"))?.frameTree
    const find = (node) => {
      if (!node) return undefined
      if (frameId === undefined || node.frame?.id === frameId)
        return { url: node.frame?.url ?? "", origin: node.frame?.securityOrigin ?? "" }
      for (const child of node.childFrames ?? []) {
        const found = find(child)
        if (found !== undefined) return found
      }
    }
    return find(tree) ?? { url: "", origin: "" }
  }

  /** The debugger world of a frame (`frameId` undefined: the session's main frame), once per command. */
  async function frameWorld(ctx, frame) {
    const key = `${frame.session ?? ""} ${frame.frameId ?? ""}`
    ctx.worlds ??= new Map()
    if (ctx.worlds.has(key)) return ctx.worlds.get(key)
    const frameId = frame.frameId ?? (await callIn(ctx, frame.session, "Page.getFrameTree")).frameTree.frame.id
    const { executionContextId } = await callIn(ctx, frame.session, "Page.createIsolatedWorld", {
      frameId,
      worldName: WEB_WORLD_NAME,
    })
    ctx.worlds.set(key, executionContextId)
    return executionContextId
  }

  async function evalIn(ctx, frame, expression) {
    const reply = await callIn(ctx, frame.session, "Runtime.evaluate", {
      expression,
      contextId: await frameWorld(ctx, frame),
      returnByValue: true,
      awaitPromise: true,
    })
    if (reply?.exceptionDetails) throw pageError(exceptionText(reply.exceptionDetails))
    return reply?.result?.value
  }

  /**
   * Frames the shell's world cannot reach: other origins in this process, and
   * every out-of-process frame. An out-of-process frame whose tree could not be
   * read is listed with `unread: true` (nothing else is known of it).
   */
  async function debuggerFrames(ctx, contents, { all = false } = {}) {
    const out = []
    const mainOrigin = originOf(contents.getURL())
    // `all`: every frame, the main one and those the shell's world reaches as
    // well (an <embed>'s page it cannot), each in its debugger world.
    if (all) out.push({ ...mainFrame(contents), reachable: false })
    const children = [...childrenOf(contents).values()].filter((child) => child.type === "iframe")
    const remote = new Set(children.map((child) => child.targetId))
    const walk = (node, same, session) => {
      for (const child of node?.childFrames ?? []) {
        const frame = child.frame ?? {}
        if (remote.has(frame.id)) continue
        const url = frame.url ?? ""
        const origin = frame.securityOrigin ?? ""
        const reach = same && (origin || originOf(url)) === mainOrigin
        if (!reach || all) out.push({ session, frameId: frame.id, url, origin, reachable: false, main: false })
        walk(child, reach, session)
      }
    }
    walk((await ctx.call("Page.getFrameTree"))?.frameTree, true, undefined)
    for (const child of children) {
      const tree = (
        await callIn(ctx, child.sessionId, "Page.getFrameTree").catch((error) => {
          if (ctx.stopped) throw error
        })
      )?.frameTree
      if (!tree?.frame) {
        out.push({
          session: child.sessionId,
          frameId: undefined,
          url: "",
          origin: "",
          reachable: false,
          main: false,
          unread: true,
        })
        continue
      }
      // The address it has now: a cached one is only as fresh as the last target event.
      out.push({
        session: child.sessionId,
        frameId: tree.frame.id,
        url: tree.frame.url ?? "",
        origin: tree.frame.securityOrigin ?? "",
        reachable: false,
        main: false,
      })
      walk(tree, false, child.sessionId)
    }
    return out
  }

  /** The main frame, as frameAt and focusedFrame start from it. */
  const mainFrame = (contents) => ({
    session: undefined,
    frameId: undefined,
    url: contents.getURL(),
    origin: originOf(contents.getURL()),
    reachable: true,
    main: true,
  })

  /**
   * The child frame a frame element (`objectId`, in `frame`'s session) shows,
   * read now from the frame's own tree: it may have navigated since it attached.
   */
  async function childFrame(ctx, contents, frame, frameId) {
    const mainOrigin = originOf(contents.getURL())
    const child = [...childrenOf(contents).values()].find((entry) => entry.targetId === frameId)
    const info = child ? await frameInfo(ctx, child.sessionId, undefined) : await frameInfo(ctx, frame.session, frameId)
    const next = { url: info.url, origin: info.origin }
    return {
      session: child ? child.sessionId : frame.session,
      frameId: child ? undefined : frameId,
      ...next,
      reachable: frame.reachable && !child && originOf(judgedURL(next)) === mainOrigin,
      main: false,
    }
  }

  /**
   * What the closed shadow roots of a node hold (nodes the page's scripts
   * cannot reach, the debugger can): `frames`, every frame owner in them
   * (any tag that may hold one counts, the safe side); `passwords`, every
   * password field. Not narrowed to a point: the debugger's boxes are in
   * another frame's coordinates there (the safe side again).
   */
  async function closedNodes(ctx, session, node) {
    const found = { frames: [], passwords: [] }
    const walk = (entry, closed) => {
      if (!entry) return
      if (closed && (entry.frameId || FRAME_TAG.test(String(entry.nodeName ?? "")))) found.frames.push(entry)
      if (closed && passwordNode(entry)) found.passwords.push(entry)
      for (const kid of entry.children ?? []) walk(kid, closed)
      for (const root of entry.shadowRoots ?? []) walk(root, closed || root.shadowRootType === "closed")
      if (entry.contentDocument) walk(entry.contentDocument, false)
    }
    for (const root of node.shadowRoots ?? []) {
      if (root.shadowRootType !== "closed") continue
      const tree = (
        await callIn(ctx, session, "DOM.describeNode", { backendNodeId: root.backendNodeId, depth: -1, pierce: true })
      )?.node
      walk(tree ?? root, true)
    }
    return found
  }

  /**
   * The frames of a closed root that input at `point` may reach. Without a
   * point (keys follow the focus), or outside the main frame (a same-process
   * subframe's boxes are in main-frame coordinates, its point is not), all of
   * them. In the main frame, one whose box is known and away from the point
   * takes no input there; one with no box answered still counts (failing
   * closed). An <object> or <embed> (it may hold a page) is judged as any
   * frame, by its box.
   */
  async function closedFramesAt(ctx, frame, frames, point) {
    if (!point || !frame.main || frame.session !== undefined) return frames
    const out = []
    for (const entry of frames) {
      const quad = await callIn(ctx, frame.session, "DOM.getBoxModel", { backendNodeId: entry.backendNodeId })
        .then((reply) => reply?.model?.border)
        .catch((error) => {
          if (ctx.stopped) throw error
        })
      if (!Array.isArray(quad) || quad.length < 8) {
        out.push(entry)
        continue
      }
      const xs = [quad[0], quad[2], quad[4], quad[6]]
      const ys = [quad[1], quad[3], quad[5], quad[7]]
      if (
        point.x >= Math.min(...xs) &&
        point.x <= Math.max(...xs) &&
        point.y >= Math.min(...ys) &&
        point.y <= Math.max(...ys)
      )
        out.push(entry)
    }
    return out
  }

  /**
   * The node an element handle names, with its shadow roots. A frame inside a
   * closed shadow root there cannot be judged: refused, failing closed; so is
   * a password field there when `typing` (keys may go into it).
   */
  async function nodeOf(ctx, frame, objectId, typing, point) {
    const node = (await callIn(ctx, frame.session, "DOM.describeNode", { objectId, depth: 1, pierce: true }))?.node
    if (!node) return undefined
    const closed = await closedNodes(ctx, frame.session, node)
    if ((await closedFramesAt(ctx, frame, closed.frames, point)).length > 0) throw new Error(CLOSED_FRAME_COPY)
    if (typing && closed.passwords.length > 0) throw new Error(PASSWORD_COPY)
    return node
  }

  /**
   * The frame under a point and the point in its coordinates, found from the
   * layout through the debugger's worlds (nothing of the page is read), into
   * open shadow roots; a frame inside a closed one under the point is refused.
   */
  async function frameAt(ctx, contents, point, typing = false) {
    let frame = mainFrame(contents)
    let x = point.x
    let y = point.y
    for (let depth = 0; ; depth++) {
      ctx.grouped = true
      const reply = await callIn(ctx, frame.session, "Runtime.evaluate", {
        expression: hitExpression(x, y),
        contextId: await frameWorld(ctx, frame),
        returnByValue: false,
        objectGroup: ctx.group,
      })
      const objectId = reply?.exceptionDetails ? undefined : reply?.result?.objectId
      if (!objectId) break
      const node = await nodeOf(ctx, frame, objectId, typing, { x, y })
      // Any element holding a frame (an iframe, an <object>, an <embed>) is entered.
      if (!node?.frameId) break
      // Deeper than can be followed: the frame under the point is not judged, so it is refused.
      if (depth >= MAX_FRAME_DEPTH) throw new Error(DEEP_FRAME_COPY)
      const offset = (
        await callIn(ctx, frame.session, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: CONTENT_OFFSET,
          returnByValue: true,
        })
      )?.result?.value
      if (!offset) throw new Error(UNCHECKED_COPY)
      frame = await childFrame(ctx, contents, frame, node.frameId)
      x -= offset.x
      y -= offset.y
    }
    return { frame, point: { x, y } }
  }

  /**
   * The frame keys go to: down from the main frame through each focused frame
   * owner (an iframe, an <object>, an <embed>; into open shadow roots). A
   * focused element holding a closed shadow root with a frame or a password
   * field in it is refused, failing closed, as are frames nested too deep.
   */
  async function focusedFrame(ctx, contents) {
    let frame = mainFrame(contents)
    for (let depth = 0; ; depth++) {
      ctx.grouped = true
      const reply = await callIn(ctx, frame.session, "Runtime.evaluate", {
        expression: FOCUSED_ELEMENT,
        contextId: await frameWorld(ctx, frame),
        returnByValue: false,
        objectGroup: ctx.group,
      })
      if (reply?.exceptionDetails) throw new Error(UNCHECKED_COPY)
      const objectId = reply?.result?.objectId
      if (!objectId) break
      // Keys go into a closed shadow root's password field as into any other: refused.
      const node = await nodeOf(ctx, frame, objectId, true)
      if (!node?.frameId) {
        // A focused frame that cannot be named is not judged approved.
        if (FRAME_ONLY.test(String(node?.nodeName ?? ""))) throw new Error(UNCHECKED_COPY)
        break
      }
      if (depth >= MAX_FRAME_DEPTH) throw new Error(DEEP_FRAME_COPY)
      frame = await childFrame(ctx, contents, frame, node.frameId)
    }
    return frame
  }

  /**
   * The frames under the points an act's input goes to: the centre of each
   * box given (the element aimed at, or a point's 1x1 box, centred on it; none
   * for an act at the viewport). The refusal of the first one on an unapproved
   * site, else the frame under the first box.
   */
  async function sitesAt(ctx, contents, lists, boxes, typing = false) {
    const centre = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 })
    let hit
    for (const targetBox of boxes) {
      if (!targetBox) continue
      const at = await frameAt(ctx, contents, centre(targetBox), typing)
      const refused = at.frame.main ? undefined : refusal(judgedURL(at.frame), lists)
      if (refused) return { refused }
      hit ??= at
    }
    return { hit }
  }

  /**
   * Sends an act's keys or text, judging before each piece (a key, or a chunk
   * of text) where the focus is: a password field fails the act, a frame of an
   * unapproved site gives its refusal. Meanwhile the tracker in every frame
   * stops keys bound for a password field (see passwordTracker), for what the
   * page does between a check and the keys.
   * The checks and the guard's renewal run again whenever half the guard's
   * time has gone by since the last (a slow page), so the guard never lapses
   * while keys go. With `stay` (a `type` at an element), before every key the
   * focus must still be in that element: when the page moved it, nothing more
   * is sent and the act fails saying how much was typed.
   * @param {{ check: () => Promise<unknown>, field: string }} [stay]
   * @returns {Promise<object | undefined>} a refusal, when one stopped the keys
   */
  async function typeGuarded(ctx, contents, lists, events, stay) {
    const pieces = []
    // Events that mark their pieces (a `type`) are split there; a key combo at each key down.
    const marked = events.some((event) => event.piece)
    for (const event of events) {
      if (
        marked
          ? event.piece
          : event.method === "Input.insertText" ||
            event.params?.type === "keyDown" ||
            event.params?.type === "rawKeyDown"
      )
        pieces.push([event])
      else if (pieces.length > 0) pieces.at(-1).push(event)
      else pieces.push([event])
    }
    let renewed = 0
    const judge = async () => {
      // Renewed first, then the checks: the guard holds from before them until after the keys.
      await guardFrames(ctx, contents, TYPING_GUARD_MS)
      const focus = await focusedPassword(ctx, contents)
      if (focus) throw new Error(focus === "password" ? PASSWORD_COPY : UNCHECKED_COPY)
      const frame = await focusedFrame(ctx, contents)
      const refused = frame.main ? undefined : refusal(judgedURL(frame), lists)
      if (refused) return refused
      // Renewed again right before the keys, in the frame that takes them:
      // the checks above may have used up much of the guard's 1.5 s.
      await renewGuard(ctx, contents, frame)
      renewed = Date.now()
      return undefined
    }
    const key = (event) =>
      event.method === "Input.insertText" || event.params?.type === "keyDown" || event.params?.type === "rawKeyDown"
    let typed = 0
    try {
      for (const piece of pieces) {
        const refused = await judge()
        if (refused) return refused
        for (const event of piece) {
          if (Date.now() - renewed > TYPING_GUARD_MS / 2) {
            const late = await judge()
            if (late) return late
          }
          if (stay && key(event)) {
            const inside = await stay.check()
            if (inside === "password") throw new Error(PASSWORD_COPY)
            if (inside !== true) {
              const focus = await focusedPassword(ctx, contents)
              if (focus) throw new Error(focus === "password" ? PASSWORD_COPY : UNCHECKED_COPY)
              throw new Error(
                `The focus left ${stay.field} while typing, after ${typed} characters; nothing more was typed. ` +
                  "Click the field and type the rest, or read the page.",
              )
            }
          }
          await ctx.send(event)
          if (event.method === "Input.insertText" || event.params?.type === "keyDown") typed++
        }
      }
      return undefined
    } finally {
      // However the act ended (a take-over or an abort stops ctx): not awaited, as the input release.
      disarm(contents)
    }
  }

  /**
   * Sets the password guard in every frame: the shell's world in this origin's
   * frames, a debugger world in the others. A frame that cannot take it is
   * passed over: the focus checks still judge it before each piece.
   */
  async function guardFrames(ctx, contents, ms) {
    await inWorld(ctx, contents, inFrames(guardExpression(ms)))
    let worlds = armed.get(contents)
    if (!worlds) armed.set(contents, (worlds = new Map()))
    for (const frame of await debuggerFrames(ctx, contents, { all: true })) {
      if (frame.unread) continue
      const contextId = await frameWorld(ctx, frame).catch((error) => {
        if (ctx.stopped) throw error
      })
      if (contextId === undefined) continue
      worlds.set(`${frame.session ?? ""} ${contextId}`, { session: frame.session, contextId })
      await evalIn(ctx, frame, guardExpression(ms)).catch((error) => {
        if (ctx.stopped) throw error
      })
    }
  }

  /**
   * Renews the password guard in the frame that takes the keys, in its
   * debugger world as guardFrames set it there (kept for disarm), and, for a
   * frame the shell's world reaches, there as well: that world's tracker is
   * the one that remembers a field that was a password, now shown as text.
   */
  async function renewGuard(ctx, contents, frame) {
    if (frame.main || frame.reachable) await inWorld(ctx, contents, inFrames(guardExpression(TYPING_GUARD_MS)))
    const contextId = await frameWorld(ctx, frame).catch((error) => {
      if (ctx.stopped) throw error
    })
    if (contextId === undefined) return
    let worlds = armed.get(contents)
    if (!worlds) armed.set(contents, (worlds = new Map()))
    worlds.set(`${frame.session ?? ""} ${contextId}`, { session: frame.session, contextId })
    await evalIn(ctx, frame, guardExpression(TYPING_GUARD_MS)).catch((error) => {
      if (ctx.stopped) throw error
    })
  }

  /**
   * Lifts the password guard wherever an act set it, without waiting and
   * whatever stopped the act: the person's own keys must never be held. Sent
   * straight to the debugger (a stopped command's calls are refused), and to
   * the shell's world, which needs no debugger. What cannot be reached lapses
   * on its own (TYPING_GUARD_MS).
   */
  function disarm(contents) {
    const worlds = armed.get(contents)
    armed.delete(contents)
    try {
      if (!contents.isDestroyed?.())
        Promise.resolve(
          contents.executeJavaScriptInIsolatedWorld(WEB_WORLD, [{ code: inFrames(guardExpression(0)) }], false),
        ).catch(() => {})
    } catch {}
    for (const { session, contextId } of worlds?.values() ?? []) {
      try {
        Promise.resolve(
          contents.debugger.sendCommand("Runtime.evaluate", { expression: guardExpression(0), contextId }, session),
        ).catch(() => {})
      } catch {}
    }
  }

  /** The frameTreeNodeId of the one frame at `url`, for the gate's frame window; else undefined. */
  function frameNode(contents, url) {
    try {
      const found = (contents.mainFrame?.framesInSubtree ?? []).filter(
        (frame) => frame !== contents.mainFrame && frame.url === url,
      )
      return found.length === 1 ? found[0].frameTreeNodeId : undefined
    } catch {
      return undefined
    }
  }

  /**
   * What the frame that has the focus has on it: "password" (a tracked
   * password field), "unchecked" (the check threw or gave no answer, or the
   * frame tree could not be read: still refused, the safe side) or false.
   */
  async function focusedPassword(ctx, contents) {
    const own = await inWorld(ctx, contents, inFrames(FOCUSED_PASSWORD))
    if (!Array.isArray(own) || own.length === 0) return "unchecked"
    if (own.some((entry) => entry.value === true)) return "password"
    // A frame that could not be checked counts only when the keys go to it: one
    // elsewhere on the page (an ad or embed mid-navigation) takes none of them
    // ("Could not check this frame" on ordinary pages). Should the focus move
    // into it, the next piece's checks follow the focus there. Within a piece
    // it is unguarded (an unread frame cannot take the guard): a page that
    // moves the focus into it between those checks and the keys gets the rest
    // of that piece, the agent's own text, as with the frame-site check's gap.
    let unchecked = own.some((entry) => typeof entry.value !== "boolean")
    for (const frame of await debuggerFrames(ctx, contents, { all: true })) {
      if (frame.unread) {
        unchecked = true
        continue
      }
      const value = await evalIn(ctx, frame, FOCUSED_PASSWORD).catch((error) => {
        if (ctx.stopped) throw error
        return undefined
      })
      if (value === true) return "password"
      if (value !== false) unchecked = true
    }
    if (!unchecked) return false
    // Judged where the keys go: the frame that has the focus (following it
    // fails closed), the main frame by the shell's world, which tracks its fields.
    // A frame on the way to the focus that cannot be followed: not checked.
    const target = await focusedFrame(ctx, contents).catch((error) => {
      if (ctx.stopped || (error instanceof Error && error.message === DEEP_FRAME_COPY)) throw error
    })
    if (!target) return "unchecked"
    const value = target.main
      ? own[0]?.value
      : await evalIn(ctx, target, FOCUSED_PASSWORD).catch((error) => {
          if (ctx.stopped) throw error
        })
    if (value === true) return "password"
    return value === false ? false : "unchecked"
  }

  // The page's reads, merged: the main frame's title, its text and links first,
  // then those of frames on approved sites; every frame's fields (`frame` names
  // the origin of a field outside the main frame) and sign-in fields.
  async function readFrames(ctx, contents, lists) {
    const own = await inWorld(ctx, contents, inFrames(readExpression(READ_CAPS)))
    const main = Array.isArray(own) ? own[0] : undefined
    // No answer from the main frame is a failed read, never a site to ask about.
    if (!main?.href) throw new Error(`Could not read the page: ${main?.error ?? "no answer"}`)
    // The document read is the one judged: the tab may have moved on since the check.
    const moved = pageRefusal(contents, String(main.href), lists)
    if (moved) return { refused: moved }
    if (!main?.value) throw new Error(`Could not read the page: ${main?.error ?? "no answer"}`)
    const parts = [{ frame: undefined, value: main.value, approved: true }]
    for (const entry of own.slice(1))
      if (entry.value) parts.push({ frame: entry.origin, value: entry.value, approved: true })
    for (const frame of await debuggerFrames(ctx, contents)) {
      const value = await evalIn(ctx, frame, readExpression(READ_CAPS)).catch((error) => {
        if (ctx.stopped) throw error
      })
      if (value)
        parts.push({
          frame: originOf(judgedURL(frame)) || frame.url,
          value,
          approved: !refusal(judgedURL(frame), lists),
        })
    }
    const first = parts[0].value
    let text = String(first.text ?? "")
    let truncated = Boolean(first.truncated)
    const links = [...(first.links ?? [])]
    const fields = [...(first.fields ?? [])]
    const signIn = { password: Boolean(first.signIn?.password), otp: Boolean(first.signIn?.otp) }
    for (const part of parts.slice(1)) {
      const value = part.value
      signIn.password ||= Boolean(value.signIn?.password)
      signIn.otp ||= Boolean(value.signIn?.otp)
      truncated ||= Boolean(value.truncated)
      for (const field of value.fields ?? []) fields.push({ ...field, frame: part.frame })
      if (!part.approved) continue
      if (value.text) text = text ? `${text}\n\n${value.text}` : String(value.text)
      links.push(...(value.links ?? []))
    }
    if (text.length > READ_CAPS.text) {
      text = text.slice(0, READ_CAPS.text)
      truncated = true
    }
    if (links.length > READ_CAPS.links || fields.length > READ_CAPS.fields) truncated = true
    return {
      data: {
        title: first.title,
        text,
        links: links.slice(0, READ_CAPS.links),
        fields: fields.slice(0, READ_CAPS.fields),
        signIn,
        truncated,
      },
    }
  }

  /**
   * Whether a password or one-time-code field is in view now, in the main
   * frame, a frame it reaches, or a cross-site frame (each judged in its own
   * world, by the password tracker and readPage's code-field test). A capture
   * is not taken then: the image would be of a sign-in page. No answer from
   * the main frame is no clearance.
   */
  async function signInInView(ctx, contents, area) {
    // The main frame is judged on the area captured; a frame on its own
    // viewport (wherever the frame is: refusing more, never less).
    const main = readExpression({ ...SIGN_IN_CAPS, ...(area ? { region: area } : {}) })
    const own = await inWorld(ctx, contents, inFrames(main, readExpression(SIGN_IN_CAPS)))
    const entries = Array.isArray(own) ? own : []
    if (!entries[0]?.value) return true
    // A field in view, or a walk that could not finish: no image (fail closed).
    const shows = (value) =>
      !value?.signIn || Boolean(value.signIn.password || value.signIn.otp || value.signIn.incomplete)
    if (entries.some((entry) => shows(entry.value))) return true
    for (const frame of await debuggerFrames(ctx, contents)) {
      let value
      try {
        value = await evalIn(ctx, frame, readExpression(SIGN_IN_CAPS))
      } catch (error) {
        if (ctx.stopped) throw error
        return true
      }
      if (shows(value)) return true
    }
    return false
  }

  function tabOf(sessionID, tabId) {
    const tab = tabId ?? active.get(sessionID)
    if (tab === undefined) throw new Error("No website tab is open in this conversation: open one first.")
    if (typeof tab !== "string" || !pages.list(sessionID).some((entry) => entry.id === tab))
      throw new Error(`No website tab ${String(tab)} in this conversation`)
    return tab
  }

  function base(tab, contents, extra = {}) {
    const live = Boolean(contents) && !contents.isDestroyed()
    // The plain page for a refused first page has no address of its own (as the tab list says).
    const shown = live ? contents.getURL() : ""
    const url = shown === NOT_OPENED_PAGE ? "" : shown
    // The tab's last navigation the gate refused (nothing committed since): the
    // tab still shows `url`, and the agent is told, not left guessing.
    const refusedTo = live ? gate.lastRefused?.(contents) : undefined
    return {
      tab,
      url,
      title: live ? contents.getTitle() : "",
      signedIn: signedIn(url),
      ...(live ? { document: documentOf(contents) } : {}),
      ...(refusedTo ? { notApproved: refusedTo } : {}),
      ...extra,
    }
  }

  /** Pending items the gate queued for the conversation, gathered into the command's list. */
  function collect(ctx, sessionID) {
    ctx.pending ??= []
    for (const item of gate.take(sessionID)) ctx.pending.push(item)
    return ctx.pending.length > 0
  }

  // The command's result: the tab as it is now, the pending items, and what
  // the gate reports (a blocked site is the one refusal shape; errors fail the command).
  function finish(ctx, sessionID, tab, contents, extra = {}, images, report = gate.report(sessionID)) {
    collect(ctx, sessionID)
    if (report.errors?.length) throw new Error(report.errors.join("; "))
    const result = base(tab, contents, extra)
    if (ctx.pending.length) result.pending = ctx.pending
    if (report.refused?.length && result.refused === undefined) result.refused = report.refused[0]
    if (report.saved?.length) result.saved = report.saved
    if (report.fileChooser) result.fileChooser = true
    return images ? { result, images } : { result }
  }

  /**
   * The page as it is now, for the agent to act on by ref (snapshotPage):
   * headings and the visible interactive elements. Best effort: a page that
   * does not answer within SNAPSHOT_MS, failed, or is not approved (now, or by
   * the time it answered) gives none.
   */
  async function snapshotOf(ctx, sessionID, contents, lists) {
    if (!contents || contents.isDestroyed() || ctx.stopped) return undefined
    if (refusal(contents.getURL(), lists)) return undefined
    const start = refsNext.get(sessionID) ?? 1
    const reserved = start + SNAPSHOT_CAPS.elements
    refsNext.set(sessionID, reserved)
    let timer
    try {
      const read = await Promise.race([
        inWorld(ctx, contents, withHref(snapshotExpression(start))),
        new Promise((done) => (timer = setTimeout(done, SNAPSHOT_MS))),
      ])
      if (!read || typeof read !== "object" || refusal(String(read.href ?? ""), lists)) return undefined
      const { next, ...snapshot } = read.value ?? {}
      // Nothing reserved since: the numbers this one did not use are given back.
      if (refsNext.get(sessionID) === reserved && Number.isFinite(next) && next >= start && next <= reserved)
        refsNext.set(sessionID, next)
      // The page moved on meanwhile (a navigation committed): the result's
      // address would not be the snapshot's page.
      const unhashed = (url) => String(url).replace(/#.*$/, "")
      if (contents.isDestroyed() || unhashed(contents.getURL()) !== unhashed(read.href)) return undefined
      return Array.isArray(snapshot.elements) ? snapshot : undefined
    } catch (error) {
      if (ctx.stopped) throw error
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** `extra` with the page's snapshot when there is one. */
  async function snapshotted(ctx, sessionID, tab, contents, lists, extra = {}) {
    const snapshot = await snapshotOf(ctx, sessionID, contents, lists)
    return snapshot ? { ...extra, snapshot } : extra
  }

  /**
   * The refusal for a tab's own page, as refusal() gives it, marked insecure
   * when it is an http page on a host that fell back to http in this tab: the
   * backend's question then says the connection is insecure.
   */
  function pageRefusal(contents, url, lists) {
    const refused = refusal(url, lists)
    if (refused?.reason === "unapproved" && pages.insecure?.(url, contents) === true) refused.insecure = true
    return refused
  }

  /** Whether the contents is loading, or about to load an upgrade's http fallback. */
  const busyLoading = (contents) => contents.isLoading() || pages.fallingBack?.(contents) === true

  /** Records whether a load starts on the contents while the agent's input settles. */
  function loadWatch(contents) {
    const watch = { started: false, stop: () => {} }
    const onStart = () => (watch.started = true)
    contents.on("did-start-loading", onStart)
    watch.stop = () => contents.removeListener("did-start-loading", onStart)
    return watch
  }

  // After the agent's input: a navigation it caused starts within settleMs and
  // is waited for until it ends or the gate holds something.
  async function settleAfter(ctx, sessionID, contents, watch) {
    const start = Date.now()
    while (Date.now() - start < settleMs) {
      if (collect(ctx, sessionID)) return
      if (watch.started || busyLoading(contents)) break
      await ctx.race(pause(pollMs))
    }
    // An upgraded navigation that stalls is stopped and its http fallback
    // started a moment later: waited through, so its question is this command's.
    const end = Date.now() + NAVIGATION_MS
    while (!contents.isDestroyed() && busyLoading(contents)) {
      if (collect(ctx, sessionID) || Date.now() >= end) return
      await ctx.race(pause(pollMs))
    }
    collect(ctx, sessionID)
  }

  // A load the agent started: done, failed, or held (a pending item).
  async function waitLoad(ctx, sessionID, contents, loading) {
    let state
    loading.then(
      (value) => (state = { value }),
      (error) => (state = { error }),
    )
    const end = Date.now() + core.timeoutMs
    for (;;) {
      await ctx.race(pause(pollMs))
      if (state) {
        collect(ctx, sessionID)
        return state.error ? { failed: state.error } : { loaded: state.value }
      }
      if (collect(ctx, sessionID)) return { pending: true }
      if (Date.now() >= end) {
        if (!contents.isDestroyed()) contents.stop()
        throw new Error("The page did not finish loading within 30 seconds")
      }
    }
  }

  function remember(contents, loading) {
    inflight.set(contents, loading)
    loading.then(
      () => inflight.get(contents) === loading && inflight.delete(contents),
      () => inflight.get(contents) === loading && inflight.delete(contents),
    )
  }

  // Shown only where someone can see it; the action itself is sent either way.
  // A tab the pane is about to show (just revealed) is waited for first, so
  // the first act after an open is seen too. The cursor glides from where it
  // was (show() answers how long), then the target is shown for the pause.
  async function showCursor(ctx, sessionID, tab, label, box) {
    if (cursor.ready) await ctx.race(cursor.ready(sessionID))
    if (!pages.isAttached(sessionID, tab)) return
    const glide = await ctx.race(cursor.show(label, box, sessionID))
    if (typeof glide === "number" && glide > 0) await ctx.race(core.sleep(glide))
    await ctx.race(core.sleep(CURSOR_PAUSE_MS))
  }

  /** Runs `fn` with the tab loaded and painting, its debugger attached. */
  function onTab(ctx, command, hang, fn) {
    const tab = tabOf(command.sessionID, command.args.tab)
    hang.key = keyOf(command.sessionID, tab)
    return ctx.race(
      pages.withRendering(command.sessionID, tab, async (view) => {
        // Loading the tab can take minutes: a command that ended meanwhile (a
        // take-over, a cancel) does nothing on it, not a download, an attach
        // or a navigation of the page the person now has.
        if (ctx.stopped) throw new Error("cancelled")
        const contents = view.webContents
        try {
          return await fn(tab, contents)
        } catch (error) {
          // The tab was closed while the command ran: Electron's objects throw
          // on use ("Object has been destroyed"), said here in the tool's words.
          const message = error instanceof Error ? error.message : String(error)
          if (contents.isDestroyed() || /Object has been destroyed/.test(message))
            throw new Error(`Website tab ${tab} was closed`)
          // Any other raw text for a page that went away mid-command: said plainly.
          if (GONE.test(message) && !message.startsWith("Could not"))
            throw new Error("The page navigated, reloaded or closed while the command ran; read it again.")
          throw error
        }
      }),
    )
  }

  async function navigation(ctx, command, hang, go) {
    const lists = sitesOf(command.args.sites)
    return onTab(ctx, command, hang, async (tab, contents) => {
      // Not waited for: on a tab whose first load is still held, enabling the Page domain waits for it.
      attachWeb(ctx, contents).catch(() => {})
      const close = gate.agentWindow(command.sessionID, contents, lists, [], command.directory)
      const watch = loadWatch(contents)
      try {
        go(contents)
        await settleAfter(ctx, command.sessionID, contents, watch)
        return finish(
          ctx,
          command.sessionID,
          tab,
          contents,
          await snapshotted(ctx, command.sessionID, tab, contents, lists),
        )
      } finally {
        watch.stop()
        close()
      }
    })
  }

  const history = (contents) => contents.navigationHistory ?? contents

  /** @type {Record<string, (ctx: any, command: any, hang: { key: string }) => Promise<{ result: any, images?: any[] }>>} */
  const actions = {
    async browser_open(ctx, command, hang) {
      const { sessionID, args } = command
      const lists = sitesOf(args.sites)
      const url = args.url
      if (typeof url !== "string" || !/^https?:\/\//i.test(url))
        throw new Error("open needs `url` as an http(s) address")
      const why = refusedURL(url, sidecar())
      if (why) throw new Error(`The browser never opens this address: ${why}`)
      /** @type {Record<string, any>} */
      const extra = {}
      const reuse = args.newTab !== true && (args.tab !== undefined || active.get(sessionID) !== undefined)
      let tab = reuse ? tabOf(sessionID, args.tab) : undefined
      if (tab === undefined) {
        const opened = pages.open(sessionID)
        tab = opened.tabId
        if (opened.closed !== undefined) extra.closed = [opened.closed]
      }
      active.set(sessionID, tab)
      hang.key = keyOf(sessionID, tab)
      ctx.deadline(core.timeoutMs + OPEN_GRACE_MS)
      // A tab with a page is watched before its load starts; an unloaded one gets its page from the load.
      const before = pages.contents(sessionID, tab)
      let enabling = before ? attachWeb(ctx, before) : undefined
      let close = before ? gate.agentWindow(sessionID, before, lists, [], command.directory) : undefined
      try {
        const loading = pages.load(sessionID, tab, url)
        loading.catch(() => {})
        const contents = pages.contents(sessionID, tab)
        close ??= gate.agentWindow(sessionID, contents, lists, [], command.directory)
        enabling ??= attachWeb(ctx, contents)
        remember(contents, loading)
        const outcome = await waitLoad(ctx, sessionID, contents, loading)
        if (outcome.loaded) {
          await ctx.race(enabling)
          if (outcome.loaded.status !== undefined) extra.status = outcome.loaded.status
        }
        const report = gate.report(sessionID)
        if (outcome.failed && !report.refused?.length) {
          const code = outcome.failed?.code ?? "the load failed"
          throw new Error(`The page did not load (${code})`)
        }
        const snapshot = report.refused?.length ? undefined : await snapshotOf(ctx, sessionID, contents, lists)
        if (snapshot) extra.snapshot = snapshot
        return finish(ctx, sessionID, tab, contents, extra, undefined, report)
      } finally {
        close?.()
      }
    },

    async browser_read(ctx, command, hang) {
      const lists = sitesOf(command.args.sites)
      return onTab(ctx, command, hang, async (tab, contents) => {
        const refused = pageRefusal(contents, contents.getURL(), lists)
        if (refused) return { result: base(tab, contents, { refused }) }
        await ctx.race(attachWeb(ctx, contents))
        const read = await readFrames(ctx, contents, lists)
        if (read.refused) return { result: base(tab, contents, { refused: read.refused }) }
        return finish(
          ctx,
          command.sessionID,
          tab,
          contents,
          await snapshotted(ctx, command.sessionID, tab, contents, lists, { data: read.data }),
        )
      })
    },

    async browser_extract(ctx, command, hang) {
      const lists = sitesOf(command.args.sites)
      const selector = selectorOf(command.args.selector)
      if (!EXTRACT_KINDS.has(command.args.kind)) throw new Error("extract needs `kind`: table, list or links")
      return onTab(ctx, command, hang, async (tab, contents) => {
        const refused = pageRefusal(contents, contents.getURL(), lists)
        if (refused) return { result: base(tab, contents, { refused }) }
        const read = await inWorld(ctx, contents, withHref(extractExpression(selector, command.args.kind)))
        const moved = pageRefusal(contents, String(read?.href ?? ""), lists)
        if (moved) return { result: base(tab, contents, { refused: moved }) }
        return finish(ctx, command.sessionID, tab, contents, { data: read?.value })
      })
    },

    async browser_capture(ctx, command, hang) {
      const lists = sitesOf(command.args.sites)
      const selector = selectorOf(command.args.selector)
      return onTab(ctx, command, hang, async (tab, contents) => {
        const refused = pageRefusal(contents, contents.getURL(), lists)
        if (refused) return { result: base(tab, contents, { refused }) }
        await ctx.race(attachWeb(ctx, contents))
        // A tab nobody sees was just parked: let it draw first.
        if (!pages.isAttached(command.sessionID, tab)) await core.isolated(ctx, TWO_FRAMES)
        // A ref is the snapshot's, kept in the shell's world: located there.
        const locate = isRef(selector)
          ? (_ctx, target, scroll) => inWorld(ctx, contents, locateExpression(target, scroll))
          : undefined
        // A sign-in page is not captured: judged on the area the capture takes,
        // after the element was scrolled into view. The agent is told, and can hand over.
        const image = await core.captureImage(ctx, selector ?? null, selector, undefined, locate, (area) =>
          signInInView(ctx, contents, area),
        )
        if (!image) return finish(ctx, command.sessionID, tab, contents, { notCaptured: true })
        return finish(ctx, command.sessionID, tab, contents, {}, [image])
      })
    },

    async browser_act(ctx, command, hang) {
      const { args, sessionID } = command
      const lists = sitesOf(args.sites)
      const act = args.act
      if (!act || typeof act !== "object") throw new Error("act needs `act`")
      const selector = selectorOf(args.selector)
      if (act.kind === "set" && selector === undefined) throw new Error("act set needs `selector`")
      if (act.kind === "drag" && !act.to?.selector && !act.to?.point) throw new Error("act drag needs `act.to`")
      // The pointer goes to a named target only: never the middle of the view.
      if (
        (act.kind === "click" || act.kind === "dblclick" || act.kind === "hover" || act.kind === "drag") &&
        selector === undefined &&
        !args.point
      )
        throw new Error(`act ${act.kind} needs a target: a ref, a selector or a point`)
      // One target each: the site checks judge exactly where the input goes.
      if (selector !== undefined && args.point) throw new Error(BOTH_TARGETS_COPY)
      if (selectorOf(act.to?.selector) !== undefined && act.to?.point) throw new Error(BOTH_TARGETS_COPY)
      checkPoint(args.point)
      checkPoint(act.to?.point)
      return onTab(ctx, command, hang, async (tab, contents) => {
        // The gate's window is open before the first check: whatever the page
        // does from here on (a navigation, a submit) is held as the agent's.
        const opened = gate.agentWindow(sessionID, contents, lists, [], command.directory)
        try {
          const top = pageRefusal(contents, contents.getURL(), lists)
          if (top) return { result: base(tab, contents, { refused: top }) }
          await ctx.race(attachWeb(ctx, contents))
          // A tab nobody sees was just parked: it draws first, so that its size,
          // the hit test and the input all hold (input sent before its first
          // frames is dropped). Still not drawn after a second bounded wait:
          // nothing is sent, and the command asks for a retry rather than
          // reporting a lost click done.
          if (!pages.isAttached(sessionID, tab)) {
            const drawn =
              (await core.isolated(ctx, TWO_FRAMES)) === true || (await core.isolated(ctx, TWO_FRAMES)) === true
            if (!drawn) throw new Error(NOT_DRAWN_COPY)
          }
          // The act's element is kept in the world the password tracker lives in:
          // the password check, the focus, a set and the check before the input
          // all judge that one element.
          const run = (expression) => inWorld(ctx, contents, expression)
          const budget = core.aimBudget()
          const typing = act.kind === "type" || act.kind === "key"
          // A hover is the pointer's move alone: judged like a click's, nothing pressed or focused.
          const pointer = act.kind === "click" || act.kind === "dblclick" || act.kind === "hover" || act.kind === "drag"
          // Aimed again once when the target changed during the checks, the glide and the pause.
          for (let round = 0; ; round++) {
            // The first match the act can use (visible, enabled, not covered),
            // waited for briefly; none: the act fails before any input.
            const { box, aimed } = await core.aimAt(ctx, args, act.kind, { run, slot: "target", budget, scroll: true })
            // The target is not scrolled: that could move the source out of view.
            const to =
              act.kind === "drag"
                ? {
                    ...(await core.aimAt(ctx, act.to, "drop", { run, slot: "to", budget, scroll: false })),
                    selector: selectorOf(act.to.selector),
                  }
                : undefined
            // Input lands only in frames of approved sites: the frame under each
            // point, or under the centre of each element a selector names.
            // The boxes input goes to: an element's or a point's (an act at the viewport has none).
            // A scroll at the viewport turns the wheel at its centre: judged there too.
            const aims = [
              aimed || args.point || act.kind === "scroll" ? box : undefined,
              to && (to.aimed || act.to.point) ? to.box : undefined,
            ]
            const sites = await sitesAt(ctx, contents, lists, aims, typing || act.kind === "set")
            if (sites.refused) return { result: base(tab, contents, { refused: sites.refused }) }
            // Typing at a point is judged in the frame under it.
            const hit = args.point ? sites.hit : undefined
            // A password field is refused before anything moves the focus into it.
            if (typing || act.kind === "set") {
              let target = aimed
                ? await run(refuseExpression({ aimed: "target" }))
                : hit?.frame.reachable
                  ? await run(refuseAtPoint(args.point))
                  : hit
                    ? await evalIn(ctx, hit.frame, refuseExpression({ point: hit.point }))
                    : false
              // Over a frame this world cannot reach (an <embed>'s page): asked in that frame's own world.
              if (target === null && hit && !hit.frame.main)
                target = await evalIn(ctx, hit.frame, refuseExpression({ point: hit.point }))
              if (target === true) throw new Error(PASSWORD_COPY)
              // No answer is no clearance: refused, the safe side.
              if (target !== false) throw new Error(UNCHECKED_COPY)
            }
            // The person's card names the field: by a ref, its label on the page in
            // quotes, then its kind and the site, never "ref=e12"; the page's words
            // never stand alone where the app's own would.
            // The aimed field's label, kind and whether it is a search field.
            const aimedField =
              (typing || act.kind === "set") && aimed
                ? await run(aimedLabelExpression("target")).catch(() => undefined)
                : undefined
            const named = async () => {
              const label = String(aimedField?.label ?? "").replace(/["“”]/g, "")
              const kind = String(aimedField?.kind ?? "field")
              const site = hostOf(hit && !hit.frame.main ? hit.frame.url : contents.getURL())
              return `${label ? `“${label}” ` : ""}${kind}${site ? ` on ${site}` : ""}`
            }
            const field =
              selector === undefined ? "the focused field" : isRef(selector) && aimed ? await named() : selector
            const typed =
              act.kind === "type"
                ? [{ field, value: String(act.text ?? "") }]
                : act.kind === "set"
                  ? [{ field, value: String(act.value ?? "") }]
                  : []
            const frame = hit && !hit.frame.main ? frameNode(contents, hit.frame.url) : undefined
            // The same window, now with what is typed and where.
            const close = gate.agentWindow(
              sessionID,
              contents,
              lists,
              typed,
              command.directory,
              frame === undefined ? {} : { frame },
            )
            try {
              await showCursor(ctx, sessionID, tab, String(act.label ?? ""), box)
              if (typing && aimed) await core.focusAimed(run, "target", selector, PASSWORD_COPY)
              // Whatever the target, the keys go where the focus is: in the frame that has it.
              if (typing) {
                const focus = await focusedPassword(ctx, contents)
                if (focus) throw new Error(focus === "password" ? PASSWORD_COPY : UNCHECKED_COPY)
              }
              // The tab may have left the approved site while the checks ran: judged again, last, before any input.
              const moved = pageRefusal(contents, contents.getURL(), lists)
              if (moved) return { result: base(tab, contents, { refused: moved }) }
              // A `type` replaces what the field holds, key by key; `set` writes the value by script.
              const events =
                act.kind === "set"
                  ? []
                  : act.kind === "type"
                    ? replaceTextEvents(String(act.text ?? ""))
                    : inputEvents(act, box, to?.box)
              // The pointer arrives (the hover) before the last checks: anything the page
              // does on it (a frame moved under the cursor) is judged before the press.
              // A hover's move is the act itself: sent last, after the checks below,
              // so the page's reaction to it (a preview over the target) fails nothing.
              const hover =
                pointer && act.kind !== "hover" && events[0]?.params?.type === "mouseMoved" ? events.shift() : undefined
              if (hover) {
                // The hover is input too: it goes only into a frame judged now, after the pause.
                const now = await sitesAt(ctx, contents, lists, aims)
                if (now.refused) return { result: base(tab, contents, { refused: now.refused }) }
                await ctx.send(hover)
              }
              // Still the element hit, where the cursor showed it, now that the input goes.
              const changed = await core.changedTargets(run, act.kind, pointer && aimed && { selector, box }, to)
              if (changed) {
                if (round === 0 && budget.polls > 0) continue
                throw changedBeforeInput(changed.selector, changed.reason)
              }
              // And the frame there is still of an approved site: a frame put in
              // the target, or one that navigated, during the pause takes no input.
              if (pointer || act.kind === "scroll") {
                const final = await sitesAt(ctx, contents, lists, aims)
                if (final.refused) return { result: base(tab, contents, { refused: final.refused }) }
              }
              // A `type` with no target goes where the focus is: only into a text field,
              // never a select-all of the page around a button.
              // A frame of an unapproved site is left to the typing's own refusal.
              if (act.kind === "type" && !aimed) {
                const frame = await focusedFrame(ctx, contents)
                if (frame.main || !refusal(judgedURL(frame), lists)) {
                  const editable = await evalIn(ctx, frame, FOCUSED_EDITABLE).catch((error) => {
                    if (ctx.stopped) throw error
                  })
                  if (editable !== true) throw new Error(NOT_EDITABLE_COPY)
                }
              }
              const watch = loadWatch(contents)
              try {
                if (act.kind === "set") {
                  const outcome = await core.setAimed(run, "target", String(act.value ?? ""))
                  if (outcome === "password") throw new Error(PASSWORD_COPY)
                  if (outcome !== true) throw new Error(goneBeforeSet(selector))
                } else if (typing) {
                  // A `type` at an element: the focus must stay in it for every key.
                  const stay =
                    act.kind === "type" && aimed
                      ? { check: () => run(onAimedExpression("target", "inside")), field }
                      : undefined
                  const refused = await typeGuarded(ctx, contents, lists, events, stay)
                  if (refused) return { result: base(tab, contents, { refused }) }
                } else for (const event of events) await ctx.send(event)
                await settleAfter(ctx, sessionID, contents, watch)
              } finally {
                watch.stop()
              }
              // A sign-in page in view after the act: no image of it.
              const image = act.capture
                ? await core.captureImage(ctx, null, undefined, undefined, undefined, (area) =>
                    signInInView(ctx, contents, area),
                  )
                : undefined
              const signIn = act.capture === true && !image
              const images = image ? [image] : undefined
              const extra = await snapshotted(ctx, sessionID, tab, contents, lists, {
                done: act.kind,
                ...(signIn ? { notCaptured: true } : {}),
                // Typed into a search field: what was typed is the agent's own search (usage logging).
                ...((act.kind === "type" || act.kind === "set") && aimedField?.search === true
                  ? { searchField: true }
                  : {}),
              })
              return finish(ctx, sessionID, tab, contents, extra, images)
            } finally {
              close()
            }
          }
        } finally {
          opened()
        }
      })
    },

    browser_back: (ctx, command, hang) =>
      navigation(ctx, command, hang, (contents) => {
        if (!history(contents).canGoBack()) throw new Error("There is no earlier page in this tab")
        history(contents).goBack()
      }),

    browser_forward: (ctx, command, hang) =>
      navigation(ctx, command, hang, (contents) => {
        if (!history(contents).canGoForward()) throw new Error("There is no later page in this tab")
        history(contents).goForward()
      }),

    browser_reload: (ctx, command, hang) => navigation(ctx, command, hang, (contents) => contents.reload()),

    async browser_tabs(ctx, command) {
      const { sessionID, args } = command
      const op = args.op ?? "list"
      if (op === "switch" || op === "close") {
        if (typeof args.tab !== "string") throw new Error(`tabs ${op} needs \`tab\``)
        const tab = tabOf(sessionID, args.tab)
        if (op === "switch") active.set(sessionID, tab)
        else {
          pages.close(sessionID, tab)
          if (active.get(sessionID) === tab) active.set(sessionID, pages.list(sessionID).at(-1)?.id)
        }
      } else if (op !== "list") throw new Error("tabs needs `op`: list, switch or close")
      const tabs = pages.list(sessionID)
      const current = tabs.find((entry) => entry.id === active.get(sessionID))
      // Taken with the tab drawn (a parked tab may report no viewport), as any command on it.
      const snapshot =
        op === "switch" && current?.loaded
          ? await ctx
              .race(
                pages.withRendering(sessionID, current.id, (view) =>
                  snapshotOf(ctx, sessionID, view.webContents, sitesOf(args.sites)),
                ),
              )
              .catch((error) => {
                if (ctx.stopped) throw error
              })
          : undefined
      return {
        result: {
          tab: current?.id ?? "",
          url: current?.url ?? "",
          title: current?.title ?? "",
          signedIn: current ? signedIn(current.url) : false,
          tabs,
          ...(snapshot ? { snapshot } : {}),
        },
      }
    },

    async browser_download(ctx, command, hang) {
      const lists = sitesOf(command.args.sites)
      return onTab(ctx, command, hang, async (tab, contents) => {
        const url = command.args.url ?? contents.getURL()
        if (typeof url !== "string" || !/^https?:\/\//i.test(url))
          throw new Error("download needs `url` as an http(s) address, or a file open in the tab")
        const why = refusedURL(url, sidecar())
        if (why) throw new Error(`The browser never downloads from this address: ${why}`)
        const close = gate.agentWindow(command.sessionID, contents, lists, [], command.directory)
        try {
          ctx.deadline(core.timeoutMs + OPEN_GRACE_MS)
          const expected = gate.expectDownload(contents, url)
          contents.downloadURL(url)
          if (!(await ctx.race(expected))) throw new Error("No file came from that address")
          return finish(ctx, command.sessionID, tab, contents)
        } finally {
          close()
        }
      })
    },

    async browser_upload(ctx, command, hang) {
      const lists = sitesOf(command.args.sites)
      let selector = selectorOf(command.args.selector)
      if (selector === undefined) throw new Error("upload needs `selector` or `ref`")
      const file = command.args.file
      if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("upload needs `file` as an absolute path")
      return onTab(ctx, command, hang, async (tab, contents) => {
        const top = pageRefusal(contents, contents.getURL(), lists)
        if (top) return { result: base(tab, contents, { refused: top }) }
        await ctx.race(attachWeb(ctx, contents))
        // The file field is set by CSS: a ref becomes its element's CSS path.
        if (isRef(selector)) selector = await inWorld(ctx, contents, refPathExpression(selector))
        const close = gate.agentWindow(command.sessionID, contents, lists, [], command.directory)
        try {
          // The file is copied to a private snapshot now; the backend's checks are made again on it.
          await ctx.race(
            Promise.resolve(gate.upload(command.sessionID, contents, selector, file, lists, command.directory)),
          )
          return finish(ctx, command.sessionID, tab, contents)
        } finally {
          close()
        }
      })
    },

    async browser_confirm(ctx, command, hang) {
      const { sessionID, args } = command
      const lists = sitesOf(args.sites)
      if (typeof args.id !== "string" || !args.id) throw new Error("confirm needs `id`")
      const tab = args.tab ?? active.get(sessionID)
      if (tab !== undefined) hang.key = keyOf(sessionID, tab)
      const contents = tab === undefined ? undefined : pages.contents(sessionID, tab)
      const close = contents
        ? gate.agentWindow(sessionID, contents, lists, [], command.directory, { confirm: true })
        : undefined
      const watch = contents ? loadWatch(contents) : undefined
      try {
        // An allowed download is received before the answer settles.
        ctx.deadline(ANSWER_MS)
        await ctx.race(Promise.resolve(gate.answer(args.id, args.allow === true)))
        ctx.deadline(core.timeoutMs + OPEN_GRACE_MS)
        /** @type {Record<string, any>} */
        const extra = {}
        const loading = contents ? inflight.get(contents) : undefined
        if (loading) {
          const outcome = await waitLoad(ctx, sessionID, contents, loading)
          if (outcome.loaded?.status !== undefined) extra.status = outcome.loaded.status
        } else if (contents) await settleAfter(ctx, sessionID, contents, watch)
        // The page the answer leaves the tab on, for the agent's next refs.
        const shown = contents ? await snapshotted(ctx, sessionID, tab, contents, lists, extra) : extra
        return finish(ctx, sessionID, tab ?? "", contents, shown)
      } finally {
        watch?.stop()
        close?.()
      }
    },
  }

  function execute(command, signal) {
    const action = actions[command.action]
    if (!action) return Promise.reject(new Error(`Unknown website action: ${command.action}`))
    // A `ref` names its element as the `ref=` selector does (findAll), never
    // dropped for no target at all.
    const ref = command.args?.ref
    if (ref !== undefined) {
      if (typeof ref !== "string" || !/^e\d+$/.test(ref))
        return Promise.reject(new Error("a ref is like e12, from the page's latest snapshot"))
      if (command.args.selector !== undefined || command.args.point !== undefined)
        return Promise.reject(new Error(BOTH_TARGETS_COPY))
      const { ref: _ref, ...rest } = command.args
      command = { ...command, args: { ...rest, selector: `ref=${ref}` } }
    }
    const tab = typeof command.args?.tab === "string" ? command.args.tab : active.get(command.sessionID)
    const hang = { key: keyOf(command.sessionID, tab ?? ""), pages: recoverPages }
    // A reload after a crash is bounded by its own limits, so it is waited for
    // before the command's timer starts.
    const reload = tab === undefined ? undefined : core.reloading(hang.key)
    if (UNCAPPED.has(command.action)) {
      const run = () => core.guarded(command, signal, (ctx) => action(ctx, command, hang), hang)
      return reload ? reload.then(run) : run()
    }
    // The overall deadline: past it the command is stopped as a cancel stops it
    // (nothing left pressed, the tab released) and fails in plain words.
    const cap = new AbortController()
    const timer = setTimeout(() => cap.abort(), capMs)
    const stop = signal ? AbortSignal.any([signal, cap.signal]) : cap.signal
    const capped = new Promise((_resolve, reject) =>
      cap.signal.addEventListener("abort", () => reject(new Error("deadline")), { once: true }),
    )
    capped.catch(() => {})
    let running
    const run = () => core.guarded(command, stop, (ctx) => ((running = ctx), action(ctx, command, hang)), hang)
    return (reload ? Promise.race([reload, capped]).then(run) : run())
      .catch((error) => {
        if (!cap.signal.aborted || signal?.aborted) throw error
        // Held steps this command already gathered would never reach a card
        // (its result is lost with the error): they are refused, so the pane
        // does not say it waits on an approval nobody is asked for.
        for (const item of running?.pending ?? []) Promise.resolve(gate.answer(item.id, false)).catch(() => {})
        throw new Error(
          `The page did not answer in ${capMs / 1000} s; the command was stopped and the tab released. ` +
            "Read the tab again, or open an approved page.",
        )
      })
      .finally(() => clearTimeout(timer))
  }

  return {
    execute,
    /** Attaches the debugger to a website tab again (hand-back), auto-attach included. */
    attach(contents) {
      try {
        return attachWeb(core.createContext(), contents)
      } catch (error) {
        return Promise.reject(error)
      }
    },
    /** Lets a website tab's debugger go (take-over): its child sessions go with it. */
    detach(contents) {
      if (contents.isDestroyed?.()) return
      // The person takes over: no guard of the agent's typing may hold their keys.
      disarm(contents)
      const state = core.stateFor(contents)
      state.attached = false
      state.enabling = undefined
      state.world = undefined
      childrenOf(contents).clear()
      try {
        if (contents.debugger.isAttached()) contents.debugger.detach()
      } catch {}
    },
    /**
     * Sets a file input's file for the gate's upload: the first match of
     * `selector` in the main frame, else in an out-of-process frame, through
     * that frame's own debugger session. An out-of-process frame takes the file
     * only while it is on `origin` (the site the person confirmed the upload
     * to): never a third-party frame the card did not name.
     */
    async setFiles(contents, selector, file, { origin } = {}) {
      const dbg = contents.debugger
      const sessions = [
        undefined,
        ...[...childrenOf(contents).values()]
          .filter((child) => child.type === "iframe")
          .map((child) => child.sessionId),
      ]
      for (const session of sessions) {
        const send = (method, params) =>
          session === undefined ? dbg.sendCommand(method, params) : dbg.sendCommand(method, params, session)
        if (session !== undefined) {
          const tree = await Promise.resolve(send("Page.getFrameTree")).catch(() => undefined)
          const frame = tree?.frameTree?.frame
          const at = frame
            ? originOf(judgedURL({ url: frame.url ?? "", origin: frame.securityOrigin ?? "" }))
            : undefined
          if (!origin || !at || at !== origin) continue
        }
        const found = await Promise.resolve()
          .then(async () => {
            const { root } = await send("DOM.getDocument", { depth: 0 })
            return (await send("DOM.querySelector", { nodeId: root.nodeId, selector })).nodeId
          })
          .catch(() => 0)
        if (!found) continue
        const { object } = await send("DOM.resolveNode", { nodeId: found })
        await send("DOM.setFileInputFiles", { files: [file], objectId: object.objectId })
        return
      }
      throw noMatch(selector)
    },
  }
}
