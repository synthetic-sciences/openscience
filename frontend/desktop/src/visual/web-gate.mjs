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
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { createDownloadBudget, isPDF, safeDownloadName } from "./downloads.mjs"
import { newFile } from "./output.mjs"
import { siteOf, siteState } from "./web-policy.mjs"

/** Shell-side safety: a hold nobody answers is cancelled after this long. */
export const HOLD_MS = 6 * 60_000
/** How long after an agent command's last input navigations still count as the agent's. */
export const AGENT_GRACE_MS = 1_000
/** How long a GET main-frame request waits for the page's submit record. */
export const SUBMIT_SETTLE_MS = 100
/** How long expectDownload waits for the will-download it expects. */
export const EXPECT_DOWNLOAD_MS = 30_000

const PASS = Object.freeze({ cancel: false })
const CANCEL = Object.freeze({ cancel: true })
const COPY_CHUNK = 1024 * 1024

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
 * }} Pending
 * @typedef {{ method: string, action: string, password: boolean, file: boolean, at: number }} SubmitRecord
 * @typedef {{ refused?: { reason: "blocked", host: string }, saved?: string, fileChooser?: true, error?: "size" | "count" | string }} Report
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
 *   control: { has(sessionID: string): boolean },
 *   downloadsDir: () => string,
 *   downloadTemp: () => string,
 *   budget?: ReturnType<typeof createDownloadBudget>,
 *   setFiles?: (contents: any, selector: string, file: string) => Promise<void>,
 *   sessionOf?: (contents: any) => string | undefined,
 * }} options
 *
 * `downloadTemp()` is the private folder downloads are received in
 * (`<userData>/web-downloads`, made 0o700 and emptied on first use);
 * `downloadsDir()` the system Downloads folder for the person's own downloads;
 * `sessionOf(contents)` the conversation a website tab belongs to (for the
 * person's downloads in a tab the agent never drove).
 */
export function createGate({
  now = Date.now,
  timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(/** @type {any} */ (id)) },
  holdMs = HOLD_MS,
  graceMs = AGENT_GRACE_MS,
  submitSettleMs = SUBMIT_SETTLE_MS,
  control,
  downloadsDir,
  downloadTemp,
  budget = createDownloadBudget(),
  setFiles = setFilesByDebugger,
  sessionOf = () => undefined,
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
  const loaded = new WeakSet()
  const intercepting = new WeakSet()
  let tempReady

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
   * @param {{ frame?: number }} [opts] the frameTreeNodeId of the frame the agent acts in, when not the main one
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
      }
      join(win, contents)
    }
    win.tokens += 1
    if (win.timer !== undefined) timers.clear(win.timer)
    win.timer = undefined
    let done = false
    const opened = win
    return () => {
      if (done) return
      done = true
      opened.tokens -= 1
      scheduleClose(opened)
    }
  }

  /** A pop-up takes its opener's open agent window. */
  function inherit(opener, popup) {
    const win = openWindow(windows.get(opener))
    if (!win || !popup) return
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
      const win = windows.get(contents)
      windows.delete(contents)
      win?.members.delete(contents)
    })
    contents.debugger?.on?.("message", (_event, method) => {
      if (method !== "Page.fileChooserOpened") return
      const win = openWindow(windows.get(contents))
      if (win) note(win.sessionID, { fileChooser: true })
    })
    contents.debugger?.on?.("detach", () => intercepting.delete(contents))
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

  function note(sessionID, fields) {
    reports.set(sessionID, { ...reports.get(sessionID), ...fields })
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

  function refuse(win, host) {
    win.refused.add(host)
    note(win.sessionID, { refused: { reason: "blocked", host } })
  }

  /** Whether a host was refused (denied, blocked, unanswered) in an open window, of one conversation when named. */
  function refusedInCall(host, sessionID) {
    for (const win of new Set(windows.values())) {
      if (sessionID !== undefined && win.sessionID !== sessionID) continue
      if (!win.closed && win.refused.has(host)) return true
    }
    return false
  }

  // --- Holds -------------------------------------------------------------------

  /**
   * A live hold: `act(allow)` runs once on its answer (for a request, it
   * releases or cancels its waiters). It keeps its window open.
   */
  function newHold({ win, sessionID, kind, host, pending, act }) {
    let resolveDone
    const hold = {
      id: pending.id,
      win,
      sessionID,
      kind,
      host,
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
    return hold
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
      if (win.active.get(hold.host) === hold) win.active.delete(hold.host)
      if (hold.kind === "site" || hold.kind === "submit") {
        win.answers.set(`${hold.kind} ${hold.host}`, allow)
        if (!allow) {
          win.denied.add(hold.host)
          win.refused.add(hold.host)
        }
      }
    }
    hold.result = Promise.resolve().then(() => hold.act(allow))
    hold.resolveDone()
    if (win) scheduleClose(win)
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
   * downloads stop, and its windows close.
   * @param {string} sessionID @param {"person" | "stopped"} _reason
   */
  function cancelAll(sessionID, _reason) {
    for (const hold of [...holds.values()]) if (hold.sessionID === sessionID) quietly(settle(hold, false))
    for (const job of [...jobs]) if (job.sessionID === sessionID && !job.person) job.abort()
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
    return decide(win, contents, details)
  }

  async function decide(win, contents, details) {
    if (win.closed) return win.cancelled ? CANCEL : PASS
    const host = hostOf(details.url)
    // about:blank, data: and blob: have no host to ask about.
    if (host === undefined) return PASS
    const main = details.resourceType === "mainFrame"
    const target =
      details.resourceType === "subFrame" && win.frame !== undefined && details.frame?.frameTreeNodeId === win.frame
    const post = String(details.method ?? "GET").toUpperCase() !== "GET"
    if (!main && !target && !post) return PASS
    if (siteState(details.url, win.lists) === "blocked") {
      refuse(win, host)
      return CANCEL
    }
    if (control.has(win.sessionID)) return PASS
    if (win.denied.has(host)) return CANCEL
    let kind = "submit"
    if (!post) {
      const record = main ? await submitRecord(contents, details.url) : undefined
      if (win.cancelled) return CANCEL
      if (control.has(win.sessionID)) return PASS
      if (win.denied.has(host)) return CANCEL
      const approved = siteState(details.url, win.lists) === "approved" || win.answers.get(`site ${host}`) === true
      if (record) kind = record.password || record.file || !approved ? "submit" : undefined
      else kind = approved ? undefined : "site"
    }
    if (!kind) return PASS
    const answered = win.answers.get(`${kind} ${host}`)
    if (answered !== undefined) return answered ? PASS : CANCEL
    const active = win.active.get(host)
    if (active) {
      // One pending per host: this request follows that answer (the same
      // kind's answer stands; another kind is asked about only then).
      await active.done
      return decide(win, contents, details)
    }
    return new Promise((resolve) => {
      const pending = { id: randomUUID(), kind, url: details.url, host }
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
        sessionID: win.sessionID,
        kind,
        host,
        pending,
        act: (allow) => {
          for (const release of hold.waiters) release(allow ? PASS : CANCEL)
        },
      })
      hold.waiters.push(resolve)
      win.active.set(host, hold)
    })
  }

  // --- Downloads -------------------------------------------------------------------

  // A fresh file name in the private folder downloads are received in. On
  // first use the folder is emptied: what a previous run left there was never
  // allowed or saved.
  function tempFile() {
    const dir = downloadTemp()
    if (tempReady !== dir) {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.chmodSync(dir, 0o700)
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("The download folder is not a folder")
      tempReady = dir
    }
    return path.join(dir, randomUUID())
  }

  function meet(contents, item) {
    const urls = [item.getURL?.(), ...(item.getURLChain?.() ?? [])].filter(Boolean)
    for (const entry of expected) {
      if (entry.contents !== contents || !urls.some((url) => sameURL(url, entry.url))) continue
      expected.delete(entry)
      timers.clear(entry.timer)
      return entry
    }
  }

  /**
   * The agent's download action calls this before `contents.downloadURL(url)`
   * and keeps its agent window open until it resolves: true once the gate has
   * handled that download (its pending queued, or the approved-site PDF saved,
   * or it was refused), false when no download came within `waitMs`.
   */
  function expectDownload(contents, url, waitMs = EXPECT_DOWNLOAD_MS) {
    return new Promise((resolve) => {
      const entry = { contents, url, resolve, timer: undefined }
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

  // Moves a finished download into `dir` (under `root`) as a new file.
  async function store(job, dir, base, ext, root) {
    const state = await job.finished
    if (state !== "completed") return { error: job.over ? "size" : state }
    let handle
    let source
    try {
      handle = await newFile(dir, base, ext, root)
      source = await fsp.open(job.temp, "r")
      const chunk = Buffer.allocUnsafe(COPY_CHUNK)
      let total = 0
      for (;;) {
        const { bytesRead } = await source.read(chunk, 0, chunk.length, null)
        if (!bytesRead) break
        total += bytesRead
        if (total > budget.maxBytes) throw Object.assign(new Error("over the size cap"), { size: true })
        await handle.write(chunk, 0, bytesRead)
      }
      await handle.close()
      return { saved: handle.path }
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => {})
        removeFile(handle.path)
      }
      return { error: error?.size ? "size" : error instanceof Error ? error.message : String(error) }
    } finally {
      await source?.close().catch(() => {})
      removeFile(job.temp)
    }
  }

  /** `will-download` of the web session. */
  function download(item, contents) {
    let entry
    try {
      entry = meet(contents, item)
      handleDownload(item, contents, entry)
    } catch {
      try {
        item.cancel()
      } catch {
        // Nothing to cancel.
      }
      entry?.resolve(true)
    }
  }

  function handleDownload(item, contents, entry) {
    const win = openWindow(windows.get(contents))
    const sessionID = win?.sessionID ?? sessionOf(contents) ?? sessions.get(contents)
    const person = sessionID !== undefined && control.has(sessionID)
    const total = Number(item.getTotalBytes?.() ?? 0) || undefined
    const chain = item.getURLChain?.() ?? []
    const url = chain.at(-1) ?? item.getURL()
    const mime = item.getMimeType?.() || undefined
    const { base, ext } = safeDownloadName(item.getFilename?.() ?? "", mime)
    const done = () => entry?.resolve(true)

    if (person) {
      // The person's own download: their Downloads folder, no prompt, size cap only.
      done()
      if (budget.take(sessionID, total, { person: true }) !== "ok") return item.cancel()
      const job = receive(item, sessionID, true)
      const dir = downloadsDir()
      quietly(store(job, dir, base, ext, path.dirname(dir)))
      return
    }
    if (!win) {
      done()
      return item.cancel()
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
      note(sessionID, { error: verdict })
      item.cancel()
      return done()
    }
    const sources = path.join(win.directory, "sources")
    const save = async (job) => {
      const outcome = await store(job, sources, base, ext, win.directory)
      note(sessionID, outcome)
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
      sessionID,
      kind: "download",
      host,
      pending: { id: randomUUID(), kind: "download", url, host, file },
      act: async (allow) => {
        if (!allow) return job.abort()
        const spend = budget.take(sessionID, total)
        if (spend !== "ok") {
          note(sessionID, { error: spend })
          return job.abort()
        }
        item.resume()
        await save(job)
      },
    })
    done()
  }

  // --- Uploads ---------------------------------------------------------------------

  /**
   * The agent's upload: a pending item; on allow the file is set into the
   * input `selector` (in the frame `setFiles` reaches).
   * @returns {Pending | undefined} the item (also returned by take), or undefined when refused
   */
  function upload(sessionID, contents, selector, file, lists) {
    const url = contents.getURL()
    const host = hostOf(url)
    if (!host) throw new Error("Files are uploaded only to a website")
    const win = openWindow(windows.get(contents))
    if (siteState(url, lists) === "blocked") {
      if (win) refuse(win, host)
      else note(sessionID, { refused: { reason: "blocked", host } })
      return
    }
    const info = { name: path.basename(file) }
    try {
      info.size = fs.statSync(file).size
    } catch {
      // The backend checked the file; a size is shown only when known.
    }
    const pending = { id: randomUUID(), kind: "upload", url, host, file: info }
    newHold({
      win,
      sessionID,
      kind: "upload",
      host,
      pending,
      act: async (allow) => {
        if (allow) await setFiles(contents, selector, file)
      },
    })
    return pending
  }

  return {
    request,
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
  }
}
