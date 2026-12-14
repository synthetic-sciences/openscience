// The gate of website tabs: it holds what the agent causes until the person
// answers, and lets everything else through. The shell never decides an
// approval: each agent command opens an "agent window" on its tab carrying the
// backend's site lists, and anything outside them becomes a pending item the
// backend asks the person about and answers with browser_confirm.
//
// Inside an agent window (and never while the person has control):
// - a main-frame (or the agent's target frame) request to a blocked site is
//   cancelled and reported; to a site that is not approved it is held (site);
// - a non-GET navigation in any frame is held (submit), with what the agent typed;
// - a GET form submission is held (submit) when it carries a password or a
//   file, or goes to a site that is not approved;
// - downloads and uploads wait for an answer; a PDF from an approved site saves
//   at once.
// At most one item is pending per host per window; a host denied in a window
// is cancelled at once afterwards. Outside a window nothing is held.
//
// No "electron" import: contents, requests and DownloadItems are passed in, so
// this is tested from bun.
import { randomUUID } from "node:crypto"
import fs, { constants } from "node:fs"
import fsp from "node:fs/promises"
import { fdPath, nativeFileChecks, regularName } from "./descriptor.mjs"
import path from "node:path"
import { createDownloadBudget, isPDF, safeDownloadName } from "./downloads.mjs"
import { outputDir } from "./output.mjs"
import { NOT_OPENED_PAGE } from "./policy.mjs"
import { siteOf, siteState } from "./web-policy.mjs"

/** Shell-side safety: a hold nobody answers is cancelled after this long. */
export const HOLD_MS = 6 * 60_000
/** How long after an agent command's last input navigations still count as the agent's. */
export const AGENT_GRACE_MS = 1_000
/** How long a GET main-frame request waits for the page's submit record. */
export const SUBMIT_SETTLE_MS = 100
/** How long expectDownload waits for the will-download it expects. */
export const EXPECT_DOWNLOAD_MS = 30_000
/** An agent window whose command never closed it closes after this long. */
export const COMMAND_MS = 10 * 60_000
/** The largest file the agent may upload. */
export const UPLOAD_MAX_BYTES = 512 * 1024 * 1024

const PASS = Object.freeze({ cancel: false })
const CANCEL = Object.freeze({ cancel: true })
const COPY_CHUNK = 1024 * 1024
const MAX_SUFFIX = 99
// Chromium codes: a request the gate cancelled, and a stopped load.
const ERR_BLOCKED_BY_CLIENT = -20
const ERR_ABORTED = -3
// Exclusive create that never follows a link at the final name.
const CREATE = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
// link() is refused on file systems without hard links: the copy fallback is used there.
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EMLINK", "ENOSYS"])

/**
 * @typedef {{ origins: string[], domains: string[], blocked: string[] }} Lists
 * @typedef {{ field: string, value: string }} Typed
 * @typedef {{
 *   id: string,
 *   kind: "site" | "submit" | "download" | "upload",
 *   url: string,
 *   host: string,
 *   method?: string,
 *   values?: Typed[],
 *   file?: { name: string, size?: number, mime?: string },
 *   frame?: string, // a sub-frame's: the origin of the page that embeds it
 *   insecure?: boolean, // an http site whose https failed (web-policy.mjs createUpgrades)
 * }} Pending
 * @typedef {{ method: string, action: string, password: boolean, file: boolean, at: number }} SubmitRecord
 * @typedef {{ refused?: { reason: "blocked", host: string }[], saved?: string[], errors?: string[], fileChooser?: true }} Report
 * @typedef {{ ok: boolean, path?: string, error?: string }} PersonDownload
 */

// The host a request goes to, for http(s) URLs only: lower case, punycode, no trailing dot.
function hostOf(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return
    const name = parsed.hostname
    return name.endsWith(".") ? name.slice(0, -1) : name
  } catch {
    return
  }
}

// Origin and path: a GET form's request replaces the action's query with the form's.
function actionKey(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return
  }
}

function originOf(url) {
  try {
    return siteOf(url)
  } catch {
    return
  }
}

function sameURL(a, b) {
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return a === b
  }
}

function removeFile(file) {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // Already gone or never written.
  }
}

// Copies `from` into the open handle `to`, refusing more than `max` bytes.
async function copyInto(from, to, max) {
  const source = await fsp.open(from, "r")
  try {
    const chunk = Buffer.allocUnsafe(COPY_CHUNK)
    let total = 0
    for (;;) {
      const { bytesRead } = await source.read(chunk, 0, chunk.length, null)
      if (!bytesRead) break
      total += bytesRead
      if (total > max) throw Object.assign(new Error("size"), { size: true })
      await to.write(chunk, 0, bytesRead)
    }
  } finally {
    await source.close().catch(() => {})
  }
}

// Gives the finished `part` file its name in `dir`: `<base>.<ext>`, else
// `<base>-2.<ext>` … whichever is free. link() never replaces an existing
// entry (a link at that name included), so nothing is written over.
async function claim(dir, base, ext, part) {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const stem = n === 1 ? base : `${base}-${n}`
    const target = path.join(dir, ext ? `${stem}.${ext}` : stem)
    try {
      await fsp.link(part, target)
      return target
    } catch (error) {
      const code = error?.code
      if (code === "EEXIST") continue
      if (!NO_LINK.has(code)) throw error
      // No hard links here: an exclusive create and a copy.
      let out
      try {
        out = await fsp.open(target, CREATE, 0o644)
      } catch (failure) {
        if (failure?.code === "EEXIST" || failure?.code === "ELOOP") continue
        throw failure
      }
      try {
        if ((await fdPath(out)) !== target) throw new Error("The folder moved during the save")
        await copyInto(part, out, Infinity)
        await out.close()
        return target
      } catch (failure) {
        await out.close().catch(() => {})
        removeFile(target)
        throw failure
      }
    }
  }
  throw new Error(`${base} already has ${MAX_SUFFIX} numbered copies`)
}

/**
 * Writes a received file into the real folder `dir` under a free name: first
 * a hidden part file (exclusive, checked to be where it was asked for), then
 * its final name, so no partial file ever carries a real name.
 */
async function place(dir, base, ext, received, max) {
  const part = path.join(dir, `.openscience-${randomUUID()}.part`)
  const out = await fsp.open(part, CREATE, 0o644)
  try {
    if ((await fdPath(out).catch(() => undefined)) !== part) throw new Error("The folder moved during the save")
    await copyInto(received, out, max)
    await out.close()
    return await claim(dir, base, ext, part)
  } finally {
    await out.close().catch(() => {})
    removeFile(part)
  }
}

/**
 * Sets a file input's file over the tab's debugger, in its main frame: the
 * element is found through the DOM domain, not page script. The executor
 * (Task 11) passes a frame-aware one for an input inside a child target.
 */
async function setFilesByDebugger(contents, selector, file) {
  const dbg = contents.debugger
  const { root } = await dbg.sendCommand("DOM.getDocument", { depth: 0 })
  const { nodeId } = await dbg.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector })
  if (!nodeId) throw new Error(`No element matches ${selector}`)
  const { object } = await dbg.sendCommand("DOM.resolveNode", { nodeId })
  await dbg.sendCommand("DOM.setFileInputFiles", { files: [file], objectId: object.objectId })
}

/**
 * @param {{
 *   now?: () => number,
 *   timers?: { set(fn: () => void, ms: number): unknown, clear(id: unknown): void },
 *   holdMs?: number,
 *   graceMs?: number,
 *   submitSettleMs?: number,
 *   control: { has(sessionID: string): boolean, idle?(sessionID: string): boolean },
 *   files?: boolean,
 *   downloadsDir: () => string,
 *   downloadTemp: () => string,
 *   uploadTemp?: () => string,
 *   privatePaths?: () => string[],
 *   budget?: ReturnType<typeof createDownloadBudget>,
 *   setFiles?: (contents: any, selector: string, file: string, opts?: { origin?: string }) => Promise<void>,
 *   sessionOf?: (contents: any) => string | undefined,
 *   onTransfers?: (sessionID: string) => void,
 *   onPersonDownload?: (outcome: PersonDownload, sessionID: string, contents: any) => void,
 *   commandMs?: number,
 *   fdPath?: ((handle: import("node:fs/promises").FileHandle) => Promise<string>) | null,
 * }} options
 *
 * `downloadTemp()` is the private folder downloads are received in
 * (`<userData>/web-downloads`, made 0o700 and emptied on first use);
 * `uploadTemp()` the private folder upload snapshots are kept in
 * (`<userData>/web-uploads`, default beside `downloadTemp()`, emptied when the
 * gate starts); `privatePaths()` folders never uploaded from (default the
 * user-data folder `downloadTemp()` sits in);
 * `downloadsDir()` the system Downloads folder for the person's own downloads;
 * `sessionOf(contents)` the conversation a website tab belongs to (for the
 * person's downloads in a tab the agent never drove); `control.has` says the
 * person has control, `control.idle` that no agent command runs in the
 * conversation (a download outside an agent window is then the person's own);
 * `onPersonDownload` hears how each of the person's own downloads ended, in
 * which conversation and tab (the pane shows it), except one the pane asked
 * for with `expectPersonDownload`, which answers its caller instead;
 * `commandMs` closes an agent window whose command never closed it;
 * `fdPath` names the file an open descriptor reads (Linux's /proc or a native handle; null where
 * there is none, and the name is resolved again).
 */
export function createGate({
  now = Date.now,
  timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(/** @type {any} */ (id)) },
  holdMs = HOLD_MS,
  graceMs = AGENT_GRACE_MS,
  submitSettleMs = SUBMIT_SETTLE_MS,
  control,
  files = true,
  downloadsDir,
  downloadTemp,
  uploadTemp = () => path.join(path.dirname(downloadTemp()), "web-uploads"),
  privatePaths = () => [path.dirname(downloadTemp())],
  budget = createDownloadBudget(),
  setFiles = setFilesByDebugger,
  sessionOf = () => undefined,
  onPersonDownload = () => {},
  onTransfers = () => {},
  commandMs = COMMAND_MS,
  fdPath: openedPath = fdPath,
  onHolds = () => {},
}) {
  // contents -> its open agent window (a pop-up shares its opener's).
  const windows = new Map()
  // contents -> the conversation an agent window last named for it.
  const sessions = new WeakMap()
  // id -> a live hold.
  const holds = new Map()
  // sessionID -> pendings not yet taken.
  const queues = new Map()
  // sessionID -> what happened since the last report.
  const reports = new Map()
  // contents -> the tab host's latest submit record, and who waits for one.
  const records = new WeakMap()
  const recordWaiters = new WeakMap()
  // Downloads being received (agent's after an allow, or the person's).
  const jobs = new Set()
  // expectDownload calls not yet met.
  const expected = new Set()
  const watched = new WeakSet()
  // Tabs an agent window drove, until the person's own input there (a mouse
  // or key press while no agent window is open, or their address-bar
  // browsing): a download such a tab starts while the agent is idle may be a
  // timer the agent's click set off, so it is not saved as the person's.
  const touched = new WeakSet()
  const loaded = new WeakSet()
  const intercepting = new WeakSet()

  // The private folder downloads are received in, emptied now: what a
  // previous run left there was never allowed or saved.
  function prepareTemp() {
    const dir = downloadTemp()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  try {
    prepareTemp()
  } catch {
    // Tried again on the first download.
  }
  // The same for upload snapshots: what a previous run left is never set again.
  function prepareUploads() {
    const dir = uploadTemp()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  try {
    prepareUploads()
  } catch {
    // Tried again on the first upload.
  }

  // --- Windows ---------------------------------------------------------------

  function openWindow(win) {
    return win && !win.closed ? win : undefined
  }

  function scheduleClose(win) {
    if (win.closed || win.tokens > 0 || win.live.size > 0 || win.timer !== undefined) return
    win.timer = timers.set(() => {
      win.timer = undefined
      if (win.tokens === 0 && win.live.size === 0) closeWindow(win)
    }, graceMs)
  }

  function closeWindow(win, cancelled = false) {
    if (win.closed) return
    win.closed = true
    win.cancelled = cancelled
    if (win.timer !== undefined) timers.clear(win.timer)
    win.timer = undefined
    for (const contents of win.members) {
      if (windows.get(contents) === win) windows.delete(contents)
      chooser(contents, false)
    }
  }

  function join(win, contents) {
    win.members.add(contents)
    windows.set(contents, win)
    touched.add(contents)
    watch(contents)
    chooser(contents, true)
  }

  /**
   * Opens (or extends) the agent window of a tab for one command. Returns its
   * close: the window closes `graceMs` after the last close, and stays open
   * while one of its holds is live.
   * @param {string} sessionID @param {any} contents @param {Lists} lists
   * @param {Typed[]} typed what the agent typed in this command (shown with a submit)
   * @param {string} directory the command's project directory (downloads go to its sources/)
   * @param {{ frame?: number, confirm?: boolean }} [opts] `frame`: the frameTreeNodeId of the frame the
   *   agent acts in, when not the main one; `confirm`: this is browser_confirm, so the submit answers
   *   given so far in this window stand (another command's window drops them: a submit Allow
   *   covers the hops of its own command only)
   */
  function agentWindow(sessionID, contents, lists, typed, directory, opts = {}) {
    sessions.set(contents, sessionID)
    let win = openWindow(windows.get(contents))
    if (win && win.sessionID !== sessionID) {
      cancelWindow(win)
      win = undefined
    }
    if (win) {
      Object.assign(win, { lists, typed: typed ?? [], directory, frame: opts.frame })
      if (!opts.confirm)
        for (const key of [...win.answers.keys()]) if (key.startsWith("submit ")) win.answers.delete(key)
    } else {
      win = {
        sessionID,
        lists,
        typed: typed ?? [],
        directory,
        frame: opts.frame,
        members: new Set(),
        tokens: 0,
        timer: undefined,
        closed: false,
        cancelled: false,
        // live holds; host -> its live site/submit hold; "kind host" -> answer; denied and refused hosts
        live: new Set(),
        active: new Map(),
        answers: new Map(),
        denied: new Set(),
        refused: new Set(),
        blocked: new Set(),
      }
      join(win, contents)
    }
    win.tokens += 1
    if (win.timer !== undefined) timers.clear(win.timer)
    win.timer = undefined
    let done = false
    const opened = win
    const close = () => {
      if (done) return
      done = true
      timers.clear(deadline)
      opened.tokens -= 1
      scheduleClose(opened)
    }
    const deadline = timers.set(close, commandMs)
    return close
  }

  /**
   * A pop-up takes its opener's open agent window, and its opener's mark: a
   * pop-up a page opens on a timer after the agent's click comes when that
   * window has closed, and is still none of the person's doing.
   */
  function inherit(opener, popup) {
    if (!popup) return
    carry(opener, popup)
    const win = openWindow(windows.get(opener))
    if (!win) return
    sessions.set(popup, win.sessionID)
    join(win, popup)
  }

  // --- Contents: load state and the file chooser ---------------------------------

  function watch(contents) {
    if (watched.has(contents)) return
    watched.add(contents)
    try {
      if (!contents.isLoading?.() && contents.getURL?.()) loaded.add(contents)
    } catch {
      // A destroyed contents never loads.
    }
    contents.on?.("did-finish-load", () => {
      loaded.add(contents)
      if (openWindow(windows.get(contents))) chooser(contents, true)
    })
    contents.on?.("destroyed", () => {
      for (const hold of [...holds.values()]) if (hold.contents === contents) quietly(settle(hold, false))
      const win = windows.get(contents)
      windows.delete(contents)
      win?.members.delete(contents)
    })
    contents.debugger?.on?.("message", (_event, method) => {
      if (method !== "Page.fileChooserOpened") return
      const win = openWindow(windows.get(contents))
      if (win) note(win.sessionID, "fileChooser")
    })
    contents.debugger?.on?.("detach", () => intercepting.delete(contents))
    // Electron 44 reports keys and mouse buttons as two events.
    contents.on?.("before-input-event", (_event, input) => {
      if (input?.type === "keyDown" || input?.type === "rawKeyDown") personInput(contents)
    })
    contents.on?.("before-mouse-event", (_event, mouse) => {
      if (mouse?.type === "mouseDown") personInput(contents)
    })
  }

  /** A tab's page rebuilt in new contents (an unloaded tab shown again) keeps the agent's mark. */
  function carry(from, to) {
    if (!from || !to || !touched.has(from)) return
    touched.add(to)
    watch(to)
  }

  /** The person acted in the tab (input, or their own browsing from the pane): its downloads are theirs again. */
  function personInput(contents) {
    if (!openWindow(windows.get(contents))) touched.delete(contents)
  }

  /** Whether an agent window (an agent command, or its grace after it) is open on the tab. */
  function driving(contents) {
    return Boolean(openWindow(windows.get(contents)))
  }

  // A download the person may start in `contents` now: no agent window drives it
  // and nothing of the agent's runs in its conversation (or the person has control).
  function personMay(contents) {
    if (openWindow(windows.get(contents))) return false
    const sessionID = sessionOf(contents) ?? sessions.get(contents)
    return sessionID === undefined || control.has(sessionID) || control.idle?.(sessionID) !== false
  }

  // While the agent drives, a file chooser opens no dialog: the page gets none
  // and the agent is told to use upload. Sent only after the tab's first load
  // (Page domain calls hang before it, Task 2 spike g); the executor enables
  // the Page domain when it attaches.
  function chooser(contents, enabled) {
    const dbg = contents.debugger
    if (enabled ? intercepting.has(contents) || !loaded.has(contents) : !intercepting.has(contents)) return
    try {
      if (!dbg?.isAttached?.()) return
    } catch {
      return
    }
    if (enabled) intercepting.add(contents)
    else intercepting.delete(contents)
    Promise.resolve()
      .then(() => dbg.sendCommand("Page.setInterceptFileChooserDialog", { enabled }))
      .catch(() => {})
  }

  // --- Pendings and reports ----------------------------------------------------

  // Adds to what the next report of a conversation says; lists accumulate.
  function note(sessionID, key, value) {
    const out = reports.get(sessionID) ?? {}
    reports.set(sessionID, out)
    if (key === "fileChooser") out.fileChooser = true
    else (out[key] ??= []).push(value)
  }

  function queue(sessionID, pending) {
    const list = queues.get(sessionID) ?? []
    list.push(pending)
    queues.set(sessionID, list)
  }

  function unqueue(sessionID, id) {
    const list = queues.get(sessionID)
    if (!list) return
    const kept = list.filter((pending) => pending.id !== id)
    if (kept.length) queues.set(sessionID, kept)
    else queues.delete(sessionID)
  }

  /** @returns {Pending[]} the pendings of a conversation new since the last take */
  function take(sessionID) {
    const list = queues.get(sessionID) ?? []
    queues.delete(sessionID)
    return list
  }

  /** @returns {Report} what happened in a conversation since the last report */
  function report(sessionID) {
    const out = reports.get(sessionID) ?? {}
    reports.delete(sessionID)
    return out
  }

  // A blocked host, reported once per window.
  function refuse(win, host) {
    if (win.blocked.has(host)) return
    win.blocked.add(host)
    win.refused.add(host)
    note(win.sessionID, "refused", { reason: "blocked", host })
  }

  /** Whether a host was refused (denied, blocked, unanswered) in an open window of this conversation. */
  function refusedInCall(sessionID, host) {
    for (const win of new Set(windows.values())) {
      if (win.sessionID === sessionID && !win.closed && win.refused.has(host)) return true
    }
    return false
  }

  // --- Holds -------------------------------------------------------------------

  /**
   * A live hold: `act(allow)` runs once on its answer (for a request, it
   * releases or cancels its waiters). It keeps its window open.
   */
  function newHold({ win, contents, sessionID, kind, host, key = host, pending, act }) {
    let resolveDone
    const hold = {
      id: pending.id,
      win,
      contents,
      sessionID,
      kind,
      host,
      // What a window remembers its answer under: the origin (scheme, host,
      // port) for a navigation, so an answer for https never stands for http.
      key,
      pending,
      act,
      waiters: [],
      settled: false,
      result: undefined,
      done: new Promise((resolve) => (resolveDone = resolve)),
      resolveDone: () => resolveDone(),
      timer: undefined,
    }
    hold.timer = timers.set(() => quietly(settle(hold, false)), holdMs)
    holds.set(hold.id, hold)
    win?.live.add(hold)
    queue(sessionID, pending)
    told(sessionID)
    return hold
  }

  // The conversation's pane hears that what waits for the person changed (see waiting()).
  function told(sessionID) {
    try {
      onHolds(sessionID)
    } catch {}
  }

  /**
   * The navigations of a conversation that wait for the person's answer (a
   * new site, a form): the pane says so while they do.
   * @returns {{ kind: "site" | "submit", origin: string, url: string }[]}
   */
  function waiting(sessionID) {
    const out = []
    for (const hold of holds.values()) {
      if (hold.sessionID !== sessionID || (hold.kind !== "site" && hold.kind !== "submit")) continue
      const origin = originOf(hold.pending.url)
      if (origin) out.push({ kind: hold.kind, origin, url: hold.pending.url })
    }
    return out
  }

  function quietly(promise) {
    promise?.catch?.(() => {})
  }

  function settle(hold, allow) {
    if (hold.settled) return hold.result
    hold.settled = true
    timers.clear(hold.timer)
    holds.delete(hold.id)
    unqueue(hold.sessionID, hold.id)
    const win = hold.win
    if (win) {
      win.live.delete(hold)
      if (win.active.get(hold.key) === hold) win.active.delete(hold.key)
      if (hold.kind === "site" || hold.kind === "submit") {
        win.answers.set(`${hold.kind} ${hold.key}`, allow)
        if (!allow) {
          win.denied.add(hold.key)
          win.refused.add(hold.host)
        }
      }
    }
    hold.result = Promise.resolve().then(() => hold.act(allow))
    hold.resolveDone()
    if (win) scheduleClose(win)
    told(hold.sessionID)
    return hold.result
  }

  /** The person's answer to a pending item (through browser_confirm). Unknown or settled ids do nothing. */
  async function answer(id, allow) {
    const hold = holds.get(id)
    if (!hold) return
    await settle(hold, allow === true)
  }

  function cancelWindow(win) {
    for (const hold of [...win.live]) quietly(settle(hold, false))
    closeWindow(win, true)
  }

  /**
   * Take-over ("person") or a stopped conversation ("stopped"): every hold of
   * the conversation is cancelled (held downloads deleted), its agent
   * downloads stop, the downloads its commands still expect are forgotten,
   * and its windows close.
   * @param {string} sessionID @param {"person" | "stopped"} _reason
   */
  function cancelAll(sessionID, _reason) {
    for (const hold of [...holds.values()]) if (hold.sessionID === sessionID) quietly(settle(hold, false))
    for (const job of [...jobs]) if (job.sessionID === sessionID && !job.person) job.abort()
    // The agent's downloads still expected: the person clicking the same link
    // now must get their own download, not have it cancelled as the agent's.
    for (const entry of [...expected]) {
      if (entry.person || (entry.sessionID ?? sessionOf(entry.contents) ?? sessions.get(entry.contents)) !== sessionID)
        continue
      expected.delete(entry)
      timers.clear(entry.timer)
      entry.resolve(false)
    }
    for (const win of new Set(windows.values())) if (win.sessionID === sessionID) cancelWindow(win)
    queues.delete(sessionID)
  }

  // --- Requests ------------------------------------------------------------------

  // The tab host's latest submit record, if it is fresh and is for this
  // request; else one that arrives within submitSettleMs. A record decides one
  // navigation only, and a stale one (a submit the page cancelled) none.
  function submitRecord(contents, url) {
    const key = actionKey(url)
    const fresh = () => {
      const record = records.get(contents)
      if (!record || String(record.method).toLowerCase() !== "get") return
      if (!(now() - Number(record.at) <= graceMs) || actionKey(record.action) !== key) return
      records.delete(contents)
      return record
    }
    const hit = fresh()
    if (hit || submitSettleMs <= 0) return Promise.resolve(hit)
    return new Promise((resolve) => {
      const waiters = recordWaiters.get(contents) ?? new Set()
      recordWaiters.set(contents, waiters)
      let timer
      const finish = (record) => {
        waiters.delete(check)
        timers.clear(timer)
        resolve(record)
      }
      const check = () => {
        const record = fresh()
        if (record) finish(record)
      }
      waiters.add(check)
      timer = timers.set(() => finish(undefined), submitSettleMs)
    })
  }

  /** The tab host hands over each submitWatch record of a tab (Task 9). */
  function submitted(contents, record) {
    if (!contents || !record) return
    records.set(contents, record)
    for (const check of [...(recordWaiters.get(contents) ?? [])]) check()
  }

  function contentsOf(details) {
    if (details.webContents) return details.webContents
    if (details.webContentsId === undefined) return
    for (const contents of windows.keys()) if (contents.id === details.webContentsId) return contents
  }

  /** @returns {Promise<{ cancel: boolean }>} */
  async function request(details) {
    const contents = contentsOf(details)
    const win = contents ? openWindow(windows.get(contents)) : undefined
    if (!win) return PASS
    const main = details.resourceType === "mainFrame"
    // The tab's newest navigation (Electron keeps a request's id across its redirects).
    const navigation = details.id ?? details.url
    if (main) latestNavigation.set(contents, navigation)
    const answer = await decide(win, contents, details)
    // A refused page never commits: cancelled, Chromium would commit an empty
    // error page at the refused address (a black pane showing that address).
    // Stopped first, the tab keeps the page it shows, drawn. Only while it is
    // still the tab's navigation: a refusal that settles late never stops a
    // newer one.
    if (answer === CANCEL && main && latestNavigation.get(contents) === navigation) {
      refusedNavigation(contents, details.url)
      try {
        if (!contents.isDestroyed?.()) contents.stop?.()
      } catch {}
    }
    return answer
  }

  // contents -> the id of its newest main-frame request.
  const latestNavigation = new WeakMap()

  // contents -> the address of its last navigation refused here, until a page
  // commits, a newer main-frame navigation starts or the tab fails for another
  // reason: what the tab then shows or reports is that, not the refusal.
  const refusedTo = new WeakMap()
  const watchedCommits = new WeakSet()
  function refusedNavigation(contents, url) {
    refusedTo.set(contents, url)
    if (watchedCommits.has(contents) || typeof contents.on !== "function") return
    watchedCommits.add(contents)
    contents.on("did-navigate", (_event, url) => {
      // The plain page shown for a refused first page (web-pages.mjs) is not a move.
      if (url !== NOT_OPENED_PAGE) refusedTo.delete(contents)
    })
    // Starts after the refusal was recorded: the refused navigation's own start came first.
    contents.on("did-start-navigation", (details) => {
      if (details?.isMainFrame && !details.isSameDocument && details.url !== NOT_OPENED_PAGE) refusedTo.delete(contents)
    })
    // A refusal's own failure (ERR_BLOCKED_BY_CLIENT) and a stop (ERR_ABORTED) are not another reason.
    const failed = (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== ERR_BLOCKED_BY_CLIENT && code !== ERR_ABORTED) refusedTo.delete(contents)
    }
    contents.on("did-fail-load", failed)
    contents.on("did-fail-provisional-load", failed)
  }

  /** The address of the tab's last navigation the gate refused, while nothing has committed since. */
  function lastRefused(contents) {
    return contents ? refusedTo.get(contents) : undefined
  }

  async function decide(win, contents, details) {
    if (win.closed) return win.cancelled ? CANCEL : PASS
    const host = hostOf(details.url)
    // about:blank, data: and blob: have no host to ask about.
    if (host === undefined) return PASS
    const main = details.resourceType === "mainFrame"
    const sub = details.resourceType === "subFrame"
    const target = sub && win.frame !== undefined && details.frame?.frameTreeNodeId === win.frame
    // Only a frame's navigation counts: background requests (fetch, XHR,
    // beacons, preflights) are never held.
    const post = (main || sub) && String(details.method ?? "GET").toUpperCase() !== "GET"
    if (!main && !target && !post) return PASS
    if (control.has(win.sessionID)) return PASS
    if (siteState(details.url, win.lists) === "blocked") {
      refuse(win, host)
      return CANCEL
    }
    // A window remembers answers per origin: allowing https://old.example
    // never lets http://old.example through. An http load whose https failed
    // (web-policy.mjs) is its own question, always asked with the insecure card.
    const insecure = details.insecure === true
    const key = `${insecure ? "insecure " : ""}${originOf(details.url) || host}`
    if (win.denied.has(key)) return CANCEL
    let kind = "submit"
    if (!post) {
      const record = main ? await submitRecord(contents, details.url) : undefined
      if (win.closed) return win.cancelled ? CANCEL : PASS
      if (control.has(win.sessionID)) return PASS
      if (win.denied.has(key)) return CANCEL
      const approved =
        (!insecure && siteState(details.url, win.lists) === "approved") || win.answers.get(`site ${key}`) === true
      if (record) kind = record.password || record.file || !approved ? "submit" : undefined
      else kind = approved ? undefined : "site"
    }
    if (!kind) return PASS
    const answered = win.answers.get(`${kind} ${key}`)
    if (answered !== undefined) return answered ? PASS : CANCEL
    const active = win.active.get(key)
    if (active) {
      // One pending per host: this request follows that answer (the same
      // kind's answer stands; another kind is asked about only then).
      await active.done
      return decide(win, contents, details)
    }
    return new Promise((resolve) => {
      const pending = { id: randomUUID(), kind, url: details.url, host }
      // An http site whose https failed (web-policy.mjs): the card says the connection is insecure.
      if (details.insecure === true) pending.insecure = true
      if (kind === "submit") {
        pending.method = String(details.method ?? "GET").toUpperCase()
        pending.values = win.typed.map(({ field, value }) => ({ field, value }))
      }
      if (details.resourceType === "subFrame") {
        const embedding = originOf(contents.getURL?.() ?? "")
        if (embedding) pending.frame = embedding
      }
      const hold = newHold({
        win,
        contents,
        sessionID: win.sessionID,
        kind,
        host,
        key,
        pending,
        act: (allow) => {
          for (const release of hold.waiters) release(allow ? PASS : CANCEL)
        },
      })
      hold.waiters.push(resolve)
      win.active.set(key, hold)
    })
  }

  // --- Downloads -------------------------------------------------------------------

  // A fresh file name in the private folder downloads are received in
  // (emptied when the gate started; made again if it went missing).
  function tempFile() {
    const dir = downloadTemp()
    if (!fs.existsSync(dir)) prepareTemp()
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700) throw new Error("The download folder is not private")
    return path.join(dir, randomUUID())
  }

  function meet(contents, item) {
    const urls = [item.getURL?.(), ...(item.getURLChain?.() ?? [])].filter(Boolean)
    for (const entry of expected) {
      if (entry.contents !== contents || !urls.some((url) => sameURL(url, entry.url))) continue
      // The pane's request never claims a download the agent's command started.
      if (entry.person && !personMay(contents)) continue
      expected.delete(entry)
      timers.clear(entry.timer)
      return entry
    }
  }

  /**
   * The pane's "Download this file" calls this before `contents.downloadURL(url)`:
   * that download is the person's (their Downloads folder, the size cap only),
   * even inside an agent window. Resolves with its outcome, or false when no
   * download came within `waitMs`.
   * @returns {Promise<PersonDownload | false>}
   */
  function expectPersonDownload(contents, url, waitMs = EXPECT_DOWNLOAD_MS) {
    return new Promise((resolve) => {
      const entry = { contents, url, resolve, person: true, timer: undefined }
      entry.timer = timers.set(() => {
        expected.delete(entry)
        resolve(false)
      }, waitMs)
      expected.add(entry)
    })
  }

  /**
   * The agent's download action calls this before `contents.downloadURL(url)`
   * and keeps its agent window open until it resolves: true once the gate has
   * handled that download (its pending queued, or the approved-site PDF saved,
   * or it was refused), false when no download came within `waitMs`.
   */
  function expectDownload(contents, url, waitMs = EXPECT_DOWNLOAD_MS) {
    return new Promise((resolve) => {
      const sessionID = windows.get(contents)?.sessionID ?? sessionOf(contents) ?? sessions.get(contents)
      const entry = { contents, url, resolve, timer: undefined, sessionID }
      entry.timer = timers.set(() => {
        expected.delete(entry)
        resolve(false)
      }, waitMs)
      expected.add(entry)
    })
  }

  // Receives an item into the temp file; `finished` resolves with Chromium's
  // final state ("cancelled" too when over the size cap, with `over` set).
  function receive(item, sessionID, person) {
    const temp = tempFile()
    item.setSavePath(temp)
    let resolveFinished
    const job = {
      item,
      temp,
      sessionID,
      person,
      over: false,
      finished: new Promise((resolve) => (resolveFinished = resolve)),
      abort() {
        try {
          item.cancel()
        } catch {
          // Already finished.
        }
        removeFile(temp)
      },
    }
    jobs.add(job)
    item.on("updated", () => {
      if (Number(item.getReceivedBytes?.() ?? 0) <= budget.maxBytes) return
      job.over = true
      job.abort()
    })
    item.once("done", (_event, state) => {
      jobs.delete(job)
      if (state !== "completed" || job.over) removeFile(temp)
      resolveFinished(job.over ? "cancelled" : state)
    })
    return job
  }

  // Puts a finished download into the folder `where()` names (its real
  // path, and the path to report). Resolves { saved } or { error }.
  async function store(job, where, base, ext) {
    const state = await job.finished
    try {
      if (state !== "completed") return { error: job.over ? "size" : state }
      const { dir, shown } = await where()
      const target = await place(dir, base, ext, job.temp, budget.maxBytes)
      return { saved: path.join(shown, path.basename(target)) }
    } catch (error) {
      return { error: error?.size ? "size" : error instanceof Error ? error.message : String(error) }
    } finally {
      removeFile(job.temp)
    }
  }

  /** `will-download` of the web session. */
  function download(item, contents) {
    let entry
    try {
      // A navigation can start a download even when no file command is offered.
      if (!files) {
        item.cancel()
        personDownload(
          { ok: false, error: "Use your system browser to download files on this platform." },
          sessionOf(contents),
          contents,
        )
        return
      }
      entry = meet(contents, item)
      handleDownload(item, contents, entry)
    } catch {
      try {
        item.cancel()
      } catch {
        // Nothing to cancel.
      }
      entry?.resolve(entry.person ? { ok: false, error: "The download could not start" } : true)
    }
  }

  /**
   * A file the person saves from the pane (a capture) into their Downloads
   * folder, as their downloads are saved: a new name, never a partial file.
   * @returns {Promise<string>} its path
   */
  async function savePersonFile(base, ext, data, sessionID) {
    const temp = tempFile()
    const complete = track(sessionID, `${base}.${ext}`, data.length)
    try {
      await fsp.writeFile(temp, data, { flag: "wx", mode: 0o600 })
      const { dir, shown } = await downloadsFolder()
      const target = await place(dir, base, ext, temp, budget.maxBytes)
      const file = path.join(shown, path.basename(target))
      complete({ ok: true, path: file })
      return file
    } catch (error) {
      complete({ ok: false })
      throw error
    } finally {
      removeFile(temp)
    }
  }

  // Only the pane sees these. Never include URLs, temporary paths or
  // downloads requested by the agent in the person's history.
  const transfers = new Map()
  function track(sessionID, name, total, item) {
    if (sessionID === undefined) return () => {}
    const row = { id: randomUUID(), name, received: 0, ...(total > 0 ? { total } : {}), status: "receiving" }
    transfers.set(sessionID, [row, ...(transfers.get(sessionID) ?? []).slice(0, 19)])
    const notify = () => {
      try {
        onTransfers(sessionID)
      } catch {
        // Losing a pane must not interrupt file delivery.
      }
    }
    notify()
    const current = () => transfers.get(sessionID)?.includes(row) && row.status === "receiving"
    let last = -Infinity
    const progress = () => {
      if (!current() || now() - last < 200) return
      last = now()
      row.received = Math.max(0, Number(item.getReceivedBytes?.()) || 0)
      notify()
    }
    item?.on("updated", progress)
    return (outcome) => {
      if (!current()) return
      if (outcome.ok) {
        Object.assign(row, { status: "saved", path: outcome.path, name: path.basename(outcome.path) })
      } else {
        const error = ["size", "cancelled", "interrupted"].includes(outcome.error) ? outcome.error : "failed"
        Object.assign(row, { status: "failed", error })
      }
      notify()
    }
  }

  function personDownload(outcome, sessionID, contents) {
    try {
      onPersonDownload(outcome, sessionID, contents)
    } catch {
      // A broken listener never breaks downloads.
    }
  }

  // The person's Downloads folder, by its real path: it may be a link, sit
  // under a hidden folder or be the home folder itself; it is theirs.
  async function downloadsFolder() {
    const dir = await fsp.realpath(downloadsDir())
    if (!(await fsp.stat(dir)).isDirectory()) throw new Error("The Downloads folder is not a folder")
    return { dir, shown: dir }
  }

  function handleDownload(item, contents, entry) {
    const win = openWindow(windows.get(contents))
    const sessionID = win?.sessionID ?? sessionOf(contents) ?? sessions.get(contents)
    // The pane's own request, the person's control, or a download no agent
    // command can have caused: no agent window, nothing of the agent's
    // running, and the person's own input in the tab since the agent drove it.
    // The agent's own download (its expectDownload entry) is never the
    // person's: one that starts after the person took control is cancelled.
    const agentEntry = entry !== undefined && entry.person !== true
    if (agentEntry && sessionID !== undefined && control.has(sessionID)) {
      item.cancel()
      entry.resolve(true)
      return
    }
    const person =
      entry?.person === true ||
      (!agentEntry &&
        sessionID !== undefined &&
        (control.has(sessionID) || (!win && control.idle?.(sessionID) === true && !touched.has(contents))))
    const total = Number(item.getTotalBytes?.() ?? 0) || undefined
    const chain = item.getURLChain?.() ?? []
    const url = chain.at(-1) ?? item.getURL()
    const mime = item.getMimeType?.() || undefined
    const { base, ext } = safeDownloadName(item.getFilename?.() ?? "", mime)
    const done = () => entry?.resolve(true)

    if (person) {
      // The person's own download: their Downloads folder, no prompt, size cap only.
      // Told once: to the pane's request that asked for it, else to the pane.
      const complete = track(sessionID, ext ? `${base}.${ext}` : base, total, item)
      const tell = (outcome) => {
        complete(outcome)
        if (entry?.person) entry.resolve(outcome)
        else personDownload(outcome, sessionID, contents)
      }
      if (!entry?.person) done()
      if (budget.take(sessionID, total, { person: true }) !== "ok") {
        item.cancel()
        return tell({ ok: false, error: "size" })
      }
      try {
        const job = receive(item, sessionID, true)
        store(job, downloadsFolder, base, ext).then((outcome) =>
          tell(outcome.saved ? { ok: true, path: outcome.saved } : { ok: false, error: outcome.error }),
        )
      } catch {
        tell({ ok: false, error: "The download could not start" })
        item.cancel()
      }
      return
    }
    if (!win) {
      done()
      item.cancel()
      // Told to the pane: the person can take over and start it themselves.
      // (The agent's own, its command already over, is not the pane's to hear of.)
      if (sessionID !== undefined && !agentEntry)
        personDownload({ ok: false, error: "unconfirmed" }, sessionID, contents)
      return
    }

    const host = hostOf(url) ?? ""
    const state = siteState(url, win.lists)
    if (state === "blocked") {
      refuse(win, host)
      item.cancel()
      return done()
    }
    const verdict = budget.check(sessionID, total)
    if (verdict !== "ok") {
      note(sessionID, "errors", verdict)
      item.cancel()
      return done()
    }
    const directory = win.directory
    const sources = async () => {
      const shown = path.join(directory, "sources")
      return { dir: (await outputDir(shown, directory)).target, shown }
    }
    const save = async (job) => {
      const outcome = await store(job, sources, base, ext)
      if (outcome.saved) note(sessionID, "saved", outcome.saved)
      else note(sessionID, "errors", outcome.error)
    }

    if (isPDF(item.getFilename?.() ?? "", mime) && state === "approved") {
      budget.take(sessionID, total)
      const job = receive(item, sessionID, false)
      save(job).then(done, done)
      return
    }

    const job = receive(item, sessionID, false)
    item.pause()
    const name = ext ? `${base}.${ext}` : base
    const file = { name }
    if (total !== undefined) file.size = total
    if (mime) file.mime = mime
    newHold({
      win,
      contents,
      sessionID,
      kind: "download",
      host,
      pending: { id: randomUUID(), kind: "download", url, host, file },
      act: async (allow) => {
        if (!allow) return job.abort()
        const spend = budget.take(sessionID, total)
        if (spend !== "ok") {
          note(sessionID, "errors", spend)
          return job.abort()
        }
        item.resume()
        await save(job)
      },
    })
    done()
  }

  // --- Uploads ---------------------------------------------------------------------

  /** Whether `child` is `parent` or inside it (both resolved). */
  function within(parent, child) {
    const relative = path.relative(parent, child)
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  }

  /**
   * A private copy of the file the agent uploads, taken when the upload is
   * held: Chromium reads a picked file lazily (after Allow, and whenever the
   * page reads it), so the project file could be swapped for a link to the
   * web profile or a secret by then. The file is opened without following a
   * link at its name, must be a regular file whose real path (from the open
   * descriptor) is inside the project and outside the private folders, and
   * is copied from that descriptor.
   * @returns {Promise<{ dir: string, file: string, name: string, size: number }>}
   */
  async function snapshot(file, directory) {
    if (typeof directory !== "string" || !path.isAbsolute(directory))
      throw new Error("The upload names no project folder; nothing was uploaded")
    if (process.platform === "win32" && (!/^[a-z]:\\/i.test(file) || !file.slice(3).split(/[\\/]/).every(regularName)))
      throw new Error("The upload requires a regular local file")
    let source
    try {
      // O_NOFOLLOW is not defined on Windows; the identity check below still holds there.
      source = await fsp.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code
      throw new Error(
        code === "ELOOP" ? "The upload file is a link; nothing was uploaded" : "The upload file cannot be read",
      )
    }
    let dir
    try {
      const stat = await source.stat()
      if (!stat.isFile()) throw new Error("The upload file is not a regular file; nothing was uploaded")
      if (stat.size > UPLOAD_MAX_BYTES)
        throw new Error("The upload file is too large to upload (over 512 MiB); nothing was uploaded")
      const opened = openedPath ? await openedPath(source).catch(() => undefined) : undefined
      if (!opened && nativeFileChecks())
        throw new Error("The selected file could not be verified; nothing was uploaded")
      const real = opened ?? (await fsp.realpath(file))
      // The path checked below must name the very file the descriptor reads:
      // resolving the name again (off Linux) could follow a parent link
      // swapped in after the open.
      const named = await fsp.stat(real).catch(() => undefined)
      if (!named || named.dev !== stat.dev || named.ino !== stat.ino)
        throw new Error("The upload file changed while it was checked; nothing was uploaded")
      const root = await fsp.realpath(directory)
      if (!within(root, real)) throw new Error("The upload file is not inside the project; nothing was uploaded")
      if (
        path
          .relative(root, real)
          .split(path.sep)
          .some((segment) => segment.startsWith("."))
      )
        throw new Error("The upload file is in a hidden folder; nothing was uploaded")
      for (const entry of privatePaths()) {
        const resolved = await fsp.realpath(entry).catch(() => path.resolve(entry))
        if (within(resolved, real) || within(path.resolve(entry), real))
          throw new Error("The upload file is in the browser's private storage; nothing was uploaded")
      }
      const base = uploadTemp()
      if (!fs.existsSync(base)) prepareUploads()
      const folder = fs.lstatSync(base)
      if (!folder.isDirectory() || (folder.mode & 0o777) !== 0o700) throw new Error("The upload folder is not private")
      dir = path.join(base, randomUUID())
      await fsp.mkdir(dir, { mode: 0o700 })
      const name = path.basename(real)
      const target = path.join(dir, name)
      const copy = await fsp.open(target, CREATE, 0o600)
      let size = 0
      // At most the size checked above: a file that grows meanwhile is copied
      // only up to it, never to whatever EOF it reaches.
      const limit = Math.min(stat.size, UPLOAD_MAX_BYTES)
      try {
        const buffer = Buffer.allocUnsafe(COPY_CHUNK)
        while (size < limit) {
          const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, limit - size), size)
          if (bytesRead === 0) break
          await copy.write(buffer, 0, bytesRead)
          size += bytesRead
        }
      } finally {
        await copy.close()
      }
      return { dir, file: target, name, size }
    } catch (error) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
      throw error
    } finally {
      await source.close()
    }
  }

  /**
   * The agent's upload: a pending item; on allow the file's private snapshot
   * (taken now) is set into the input `selector` (in the frame `setFiles`
   * reaches), but only while the tab is still on the site the person
   * confirmed. The snapshot is removed when the hold is denied or expires, or
   * when the tab it was given to closes.
   * @returns {Promise<Pending | undefined>} the item (also returned by take), or undefined when refused
   */
  async function upload(sessionID, contents, selector, file, lists, directory) {
    const url = contents.getURL()
    const host = hostOf(url)
    if (!host) throw new Error("Files are uploaded only to a website")
    const win = openWindow(windows.get(contents))
    if (siteState(url, lists) === "blocked") {
      if (win) refuse(win, host)
      else note(sessionID, "refused", { reason: "blocked", host })
      return
    }
    const copy = await snapshot(file, directory)
    let removed = false
    const remove = () => {
      if (removed) return
      removed = true
      fs.rmSync(copy.dir, { recursive: true, force: true })
    }
    // The copy took a while: no card for a command that ended or a person
    // who took control meanwhile.
    // (A window whose commands all ended has no tokens left, though it lingers for its grace.)
    if ((win && (win.closed || win.tokens === 0)) || control.has(sessionID)) {
      remove()
      return
    }
    const pending = { id: randomUUID(), kind: "upload", url, host, file: { name: copy.name, size: copy.size } }
    const confirmed = originOf(url)
    newHold({
      win,
      contents,
      sessionID,
      kind: "upload",
      host,
      pending,
      act: async (allow) => {
        if (!allow) return remove()
        const current = originOf(contents.getURL?.() ?? "")
        if (!confirmed || current !== confirmed) {
          remove()
          note(sessionID, "errors", "The tab left the site the upload was confirmed for; no file was set")
          return
        }
        try {
          await setFiles(contents, selector, copy.file, { origin: confirmed })
        } catch (error) {
          remove()
          throw error
        }
        // The page may read the file until the tab closes.
        if (contents.isDestroyed?.()) remove()
        else contents.once?.("destroyed", remove)
      },
    })
    return pending
  }

  return {
    request,
    waiting,
    lastRefused,
    download,
    agentWindow,
    inherit,
    submitted,
    take,
    report,
    answer,
    cancelAll,
    refusedInCall,
    upload,
    expectDownload,
    driving,
    expectPersonDownload,
    personInput,
    carry,
    savePersonFile,
    transfers: (sessionID) => transfers.get(sessionID)?.map((row) => ({ ...row })),
    clearTransfers: (sessionID) => (sessionID === undefined ? transfers.clear() : transfers.delete(sessionID)),
  }
}
