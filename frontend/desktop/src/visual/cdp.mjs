// Executes the agent's visual commands on a conversation's page through
// Chromium's DevTools Protocol (webContents.debugger). No "electron" import:
// pages, control and cursor are passed in, so the module is tested from bun.
import fs from "node:fs/promises"
import path from "node:path"
import { inputEvents, releaseFor } from "./cdp-input.mjs"
import { LOAD_TIMEOUT_CODE } from "./policy.mjs"
import {
  FOCUS,
  HAS_CLOCK,
  STATE,
  TWO_FRAMES,
  describeExpression,
  locateExpression,
  queryExpression,
  setTimeExpression,
} from "./cdp-page.mjs"
import { HOOK_WAIT_MS, figureVisual } from "./figure.mjs"
import { exportVisual, recordVisual } from "./output.mjs"

export { inputEvents, releaseFor } from "./cdp-input.mjs"
export { describeElements } from "./cdp-page.mjs"

export const ACTION_TIMEOUT_MS = 30_000
export const CURSOR_PAUSE_MS = 500
// Loading a page is bounded by the load's own 30 s timeout; while it runs the
// guard waits a little longer, so the load is stopped before the guard reloads the page.
const OPEN_GRACE_MS = 5_000
// After a forced crash: how long to wait for the renderer to be gone (asked
// first, then killed), and for the page to load again.
const CRASH_MS = 2_000
const GONE_MS = 5_000
const RELOAD_MS = 30_000
/** Each step after a recovery reload (restoring the state, a frame drawn) is bounded on its own. */
const RECOVER_STEP_MS = 5_000
/**
 * A page parked for a command grows from 0x0 to its size. Pages handle the
 * resize late: Mol* debounces it by 50 ms and throttles it by 100 ms, then
 * draws on a frame. Two frames, this long, and two more come before anything is
 * taken of a parked page.
 */
export const PARKED_SETTLE_MS = 300

/** Waits for `promise`, at most `ms`, never rejecting. */
function settle(promise, ms) {
  let timer
  const limit = new Promise((resolve) => (timer = setTimeout(resolve, ms)))
  return Promise.race([Promise.resolve(promise).catch(() => undefined), limit]).finally(() => clearTimeout(timer))
}
const killProcess = (pid) => process.kill(pid, "SIGKILL")
const MAX_FRAMES = 8
const MAX_ERRORS = 50
const ERROR_CHARS = 500
const MIME = "image/png"
const HUNG = "The page stopped responding and was reloaded."
const NO_TIME = "This page has no time control: expose window.visualTime or pass the scrubber selector"

/** The scale that keeps an image's longest side at or under `max` pixels. */
export function scaleFor(width, height, max = 2000) {
  const longest = Math.max(width, height)
  if (longest <= max) return 1
  // Rounded down so Chromium's rounding of the output size cannot pass `max`.
  return Math.floor((max / longest) * 1e6) / 1e6
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Crops a PNG (base64) to `rect` and scales it to `size`, both in device pixels,
 * with Electron's image decoder (loaded only when used, so tests can supply their own).
 * @param {string} data @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {{ width: number, height: number }} size
 */
async function cropImage(data, rect, size) {
  const { nativeImage } = await import("electron")
  let image = nativeImage.createFromBuffer(Buffer.from(data, "base64"))
  const full = image.getSize()
  const x = Math.min(rect.x, full.width - 1)
  const y = Math.min(rect.y, full.height - 1)
  const within = { x, y, width: Math.min(rect.width, full.width - x), height: Math.min(rect.height, full.height - y) }
  if (within.x !== 0 || within.y !== 0 || within.width !== full.width || within.height !== full.height)
    image = image.crop(within)
  if (size.width !== within.width || size.height !== within.height) image = image.resize({ ...size, quality: "best" })
  return image.toPNG().toString("base64")
}

/** @param {any} details */
function exceptionText(details) {
  return String(details?.exception?.description ?? details?.text ?? "unknown error").slice(0, ERROR_CHARS)
}

/** @param {string} method @param {any} params */
function consoleText(method, params) {
  let text
  if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
    text = (params.args ?? [])
      .map((/** @type {any} */ a) =>
        typeof a.value === "string"
          ? a.value
          : a.value !== undefined
            ? JSON.stringify(a.value)
            : (a.description ?? a.unserializableValue ?? a.type),
      )
      .join(" ")
  } else if (method === "Runtime.exceptionThrown") {
    text = exceptionText(params?.exceptionDetails)
  } else return undefined
  return String(text).slice(0, ERROR_CHARS)
}

/** @param {unknown} selector */
function selectorOf(selector) {
  if (selector === undefined) return undefined
  if (typeof selector !== "string" || !selector) throw new Error("selector must be a non-empty string")
  return selector
}

/** Never trust the backend: the file must be an .html file whose real path lies in the project. */
async function checkFile(file, directory) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("open needs `file` as an absolute path")
  const html = /\.html?$/i
  if (!html.test(file)) throw new Error("The visual file must be an .html or .htm file")
  let realDir
  let realFile
  try {
    realDir = await fs.realpath(directory)
  } catch {
    throw new Error("The project folder does not exist")
  }
  try {
    realFile = await fs.realpath(file)
  } catch {
    throw new Error(`The visual file does not exist: ${file}`)
  }
  if (!realFile.startsWith(realDir.endsWith(path.sep) ? realDir : realDir + path.sep)) {
    throw new Error("The visual file must be inside the project folder")
  }
  if (!html.test(realFile)) throw new Error("The visual file must be an .html or .htm file")
  // As the backend's visual tool: nothing in or under a dot folder, as named or
  // as resolved ("..", from a file named outside the folder that resolves inside, is not one).
  const hidden = (from, to) =>
    path
      .relative(from, to)
      .split(path.sep)
      .some((segment) => segment.startsWith(".") && segment !== "..")
  if (hidden(path.resolve(directory), path.resolve(file)) || hidden(realDir, realFile)) {
    throw new Error("The visual file cannot be in or under a hidden (dot) folder or have a dot-prefixed name")
  }
  if (!(await fs.stat(realFile)).isFile()) throw new Error("The visual file is not a file")
  return realFile
}

/**
 * @param {{
 *   pages: {
 *     ensure(sessionID: string, projectDir: string): { webContents: any },
 *     load(sessionID: string, fileAbs: string): Promise<{ title: string }>,
 *     withRendering<T>(sessionID: string, fn: (view: any) => Promise<T>): Promise<T>,
 *     contents(sessionID: string): any,
 *     isAttached(sessionID: string): boolean,
 *   },
 *   control: { setFile(sessionID: string, file: string): void, state(sessionID: string): { file?: string } },
 *   cursor: { show(label: string, box: object, sessionID: string): Promise<void> },
 *   sleep?: (ms: number) => Promise<void>,
 *   timeoutMs?: number,
 *   recorder?: { record(view: any, options: { durationMs: number, signal: AbortSignal },
 *     sink: (chunk: Buffer) => Promise<void>): Promise<{ elapsedMs: number }> },
 *   libDir?: string,
 *   freeze?: (sessionID: string, pngBase64: string) => Promise<() => Promise<void>>,
 *   figureTimeoutMs?: number,
 *   hookWaitMs?: number,
 * }} options
 * @returns {(command: { sessionID: string, directory: string, action: string, args: Record<string, any> },
 *   signal?: AbortSignal) => Promise<{ result: any, images?: { mime: string, data: string, label?: string }[] }>}
 */
export function createExecutor({
  pages,
  control,
  cursor,
  sleep = delay,
  timeoutMs = ACTION_TIMEOUT_MS,
  kill = killProcess,
  crop = cropImage,
  recorder,
  libDir,
  freeze,
  figureTimeoutMs,
  hookWaitMs,
}) {
  /** Per webContents: debugger attachment, console errors, isolated world. */
  const states = new WeakMap()
  let groups = 0

  function stateFor(contents) {
    let s = states.get(contents)
    if (s) return s
    s = { attached: false, errors: /** @type {string[]} */ ([]), world: /** @type {number | undefined} */ (undefined) }
    const state = s
    const dbg = contents.debugger
    dbg.on("message", (_event, method, params) => {
      try {
        if (method === "Runtime.executionContextsCleared") state.world = undefined
        else if (method === "Runtime.executionContextDestroyed") {
          if (params?.executionContextId === state.world) state.world = undefined
        } else {
          const text = consoleText(method, params)
          if (text === undefined) return
          state.errors.push(text)
          if (state.errors.length > MAX_ERRORS) state.errors.splice(0, state.errors.length - MAX_ERRORS)
        }
      } catch {
        // A malformed event must never throw out of the debugger's emitter.
      }
    })
    dbg.on("detach", () => {
      // A late event for a session already replaced is ignored.
      if (!dbg.isAttached()) state.attached = false
    })
    contents.on("render-process-gone", () => {
      state.attached = false
    })
    states.set(contents, s)
    return s
  }

  /** The per-command context: every call and wait stops at once when the guard trips. */
  function createContext() {
    /** @type {(error: Error) => void} */
    let stop = () => {}
    const halted = new Promise((_, reject) => (stop = reject))
    halted.catch(() => {})
    const ctx = {
      stopped: false,
      /** Element handles of this command live in this object group, released when it ends. */
      group: `openscience-visual-${++groups}`,
      grouped: false,
      /** Re-arms the guard's timer to fire `ms` from now; set by guarded(). */
      deadline: (/** @type {number} */ _ms) => {},
      /** @type {import("./cdp-input.mjs").CdpEvent[]} */
      sent: [],
      contents: /** @type {any} */ (undefined),
      dbg: /** @type {any} */ (undefined),
      state: /** @type {any} */ (undefined),
      /** The conversation the command is for; set by guarded(). */
      sessionID: /** @type {string | undefined} */ (undefined),
      /** Takes down a still shown over the page (freezeView), while one is up. */
      frozen: /** @type {(() => Promise<void>) | undefined} */ (undefined),
      /** Set when the page is being crashed and reloaded: the reload takes the still down. */
      recovering: false,
      /** What a crash-and-reload brings back: the URL, and the main-world code that restores its state. */
      recovery: /** @type {{ url: string, restore?: string } | undefined} */ (undefined),
      halt() {
        ctx.stopped = true
        stop(new Error("cancelled"))
      },
      /** @template T @param {Promise<T>} promise @returns {Promise<T>} */
      race(promise) {
        if (ctx.stopped) return Promise.reject(new Error("cancelled"))
        return /** @type {Promise<T>} */ (Promise.race([promise, halted]))
      },
      /** @param {string} method @param {object} [params] */
      call(method, params) {
        if (ctx.stopped) return Promise.reject(new Error("cancelled"))
        return ctx.race(ctx.dbg.sendCommand(method, params))
      },
      /** Input is recorded before it is sent, so the release covers an event in flight. */
      async send(/** @type {import("./cdp-input.mjs").CdpEvent} */ event) {
        if (ctx.stopped) throw new Error("cancelled")
        ctx.sent.push(event)
        const reply = await ctx.call(event.method, event.params)
        if (reply?.exceptionDetails)
          throw new Error(`Could not set the value: ${exceptionText(reply.exceptionDetails)}`)
        return reply
      },
    }
    return ctx
  }

  /** Not awaited, like the input release: a hung renderer may never answer. */
  function releaseGroup(ctx) {
    if (!ctx.grouped || !ctx.dbg) return
    try {
      ctx.dbg.sendCommand("Runtime.releaseObjectGroup", { objectGroup: ctx.group }).catch(() => {})
    } catch {}
  }

  /** @param {ReturnType<typeof createContext>} ctx */
  function release(ctx) {
    if (!ctx.dbg) return
    // Not awaited: a hung renderer may never answer.
    for (const event of releaseFor(ctx.sent)) {
      try {
        ctx.dbg.sendCommand(event.method, event.params).catch(() => {})
      } catch {}
    }
  }

  /**
   * Attaches the debugger now (throwing at once if DevTools holds the page) and
   * returns the promise of enabling Runtime and Page. On a page that never
   * navigated, that promise waits for the first load.
   * @param {ReturnType<typeof createContext>} ctx @param {any} contents
   * @returns {Promise<void>}
   */
  function attachTo(ctx, contents) {
    ctx.contents = contents
    ctx.dbg = contents.debugger
    ctx.state = stateFor(contents)
    if (ctx.state.attached && ctx.dbg.isAttached()) return Promise.resolve()
    ctx.state.attached = false
    if (ctx.dbg.isAttached()) {
      try {
        ctx.dbg.detach()
      } catch {}
    }
    try {
      ctx.dbg.attach("1.3")
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Cannot drive the page because DevTools is already attached to it (${reason}). Close DevTools on the visual and try again.`,
      )
    }
    ctx.state.world = undefined
    const state = ctx.state
    const enabling = (async () => {
      await ctx.call("Runtime.enable")
      await ctx.call("Page.enable")
      state.attached = true
    })()
    enabling.catch(() => {})
    return enabling
  }

  async function world(ctx) {
    if (ctx.state.world === undefined) {
      const { frameTree } = await ctx.call("Page.getFrameTree")
      const { executionContextId } = await ctx.call("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: "openscience-visual",
      })
      ctx.state.world = executionContextId
    }
    return ctx.state.world
  }

  async function isolated(ctx, expression) {
    const reply = await ctx.call("Runtime.evaluate", {
      expression,
      contextId: await world(ctx),
      returnByValue: true,
      awaitPromise: true,
    })
    if (reply.exceptionDetails) throw new Error(`Could not read the page: ${exceptionText(reply.exceptionDetails)}`)
    return reply.result?.value
  }

  async function mainWorld(ctx, expression) {
    const reply = await ctx.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
    if (reply.exceptionDetails) {
      throw new Error(`The page's own script failed (page content): ${exceptionText(reply.exceptionDetails)}`)
    }
    return reply.result?.value
  }

  async function elementHandle(ctx, selector) {
    const contextId = await world(ctx)
    ctx.grouped = true
    const reply = await ctx.call("Runtime.evaluate", {
      expression: queryExpression(selector),
      contextId,
      returnByValue: false,
      objectGroup: ctx.group,
    })
    if (reply.exceptionDetails) throw new Error(`Could not read the page: ${exceptionText(reply.exceptionDetails)}`)
    if (!reply.result?.objectId) throw new Error(`No element matches ${selector}`)
    return reply.result.objectId
  }

  /** @returns {Promise<{ box: any, view: any }>} */
  const locateIn = (ctx, selector, scroll) => isolated(ctx, locateExpression(selector, scroll))

  /** The box an act or frame aims at: a selector's first match, a point, or the viewport. */
  async function targetBox(ctx, target, scroll) {
    const selector = selectorOf(target.selector)
    if (selector !== undefined) {
      const { box } = await locateIn(ctx, selector, scroll)
      if (!box) throw new Error(`No element matches ${selector}`)
      return box
    }
    if (target.point) {
      const { x, y } = target.point
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("point needs numeric x and y")
      return { x: x - 0.5, y: y - 0.5, width: 1, height: 1 }
    }
    return (await locateIn(ctx, null, false)).box
  }

  // Shown only where someone can see it; the action itself is sent either way.
  async function showCursor(ctx, sessionID, label, box) {
    if (!pages.isAttached(sessionID)) return
    await ctx.race(cursor.show(label, box, sessionID))
    await ctx.race(sleep(CURSOR_PAUSE_MS))
  }

  /**
   * Shows a still of the page as drawn over it, while an operation that
   * distorts the view runs (a clip capture, a device-metrics override, paper
   * mode). Only for a page in a window: a parked page is seen by nobody. The
   * returned function takes the still down; after a hang the reload in
   * recover() takes it down instead, once the page is back.
   * @returns {Promise<() => Promise<void>>}
   */
  async function freezeView(ctx, sessionID) {
    const none = async () => {}
    if (!freeze || !sessionID || !pages.isAttached(sessionID)) return none
    const { data } = await ctx.call("Page.captureScreenshot", { format: "png" })
    const shown = Promise.resolve().then(() => freeze(sessionID, data))
    shown.catch(() => {})
    let done = false
    const hide = async () => {
      if (done) return
      done = true
      if (ctx.frozen === hide) ctx.frozen = undefined
      const remove = await shown.catch(() => undefined)
      await Promise.resolve()
        .then(() => remove?.())
        .catch(() => {})
    }
    ctx.frozen = hide
    const unfreeze = async () => {
      if (!ctx.recovering) await hide()
    }
    try {
      await ctx.race(shown)
    } catch (error) {
      await unfreeze()
      throw error
    }
    return unfreeze
  }

  async function captureImage(ctx, selector, label) {
    const { box, view } = await locateIn(ctx, selector, true)
    if (!box) throw new Error(`No element matches ${selector}`)
    if (!(box.width > 0 && box.height > 0)) throw new Error(`The element matching ${selector} has no size`)
    const scale = scaleFor(box.width * view.dpr, box.height * view.dpr)
    const inside =
      box.x >= -0.5 && box.y >= -0.5 && box.x + box.width <= view.width + 0.5 && box.y + box.height <= view.height + 0.5
    let data
    if (inside) {
      // The view as it is on screen, cut down here. A clip makes Chromium resize
      // the page's viewport to it while it draws, which a person watching the
      // pane sees: the page blanks and the element jumps to its corner (seen in
      // the smoke's screen recording).
      const shot = await ctx.call("Page.captureScreenshot", { format: "png" })
      const rect = {
        x: Math.max(0, Math.round(box.x * view.dpr)),
        y: Math.max(0, Math.round(box.y * view.dpr)),
        width: Math.max(1, Math.round(box.width * view.dpr)),
        height: Math.max(1, Math.round(box.height * view.dpr)),
      }
      const size = {
        width: Math.max(1, Math.floor(rect.width * scale)),
        height: Math.max(1, Math.floor(rect.height * scale)),
      }
      data = await ctx.race(Promise.resolve(crop(shot.data, rect, size)))
    } else {
      // Part of it is outside the viewport: only Chromium can draw that, by the
      // clip, which distorts the view while it draws: a person watching sees a
      // still of the view as it was meanwhile.
      const clip = { x: box.x + view.scrollX, y: box.y + view.scrollY, width: box.width, height: box.height, scale }
      const unfreeze = await freezeView(ctx, ctx.sessionID)
      try {
        data = (await ctx.call("Page.captureScreenshot", { format: "png", clip })).data
        await isolated(ctx, TWO_FRAMES)
      } finally {
        await unfreeze()
      }
    }
    return label === undefined ? { mime: MIME, data } : { mime: MIME, data, label }
  }

  /** Opens `file` (as the backend named it) in the conversation's page. */
  async function openFile(ctx, command, file) {
    ctx.deadline(timeoutMs + OPEN_GRACE_MS)
    const real = await checkFile(file, command.directory)
    const view = pages.ensure(command.sessionID, command.directory)
    const enabling = attachTo(ctx, view.webContents)
    // Errors of the page shown before are not this page's.
    ctx.state.errors.length = 0
    ctx.state.world = undefined
    let title
    try {
      ;({ title } = await ctx.race(pages.load(command.sessionID, real)))
    } catch (error) {
      // A load that ran out its time means a hung or stuck page: crash and reload it,
      // after the load's own timer has stopped the load (so nothing stops the reload).
      if (!ctx.stopped && error?.code === LOAD_TIMEOUT_CODE) {
        ctx.halt()
        recover(command.sessionID, ctx)
        throw new Error(HUNG)
      }
      throw error
    }
    // Loaded: the rest of the command has the plain action timeout.
    ctx.deadline(timeoutMs)
    await enabling
    control.setFile(command.sessionID, file)
    return { title, file, consoleErrors: [...ctx.state.errors] }
  }

  /** Binds the conversation's page; one destroyed while idle is reopened from its file. */
  async function bindPage(ctx, command) {
    const contents = pages.contents(command.sessionID)
    if (contents) return attachTo(ctx, contents)
    const file = control.state(command.sessionID).file
    if (!file) throw new Error("No visual is open in this conversation: open one first.")
    await openFile(ctx, command, file)
  }

  /**
   * Runs `fn` while the page paints. A page nobody sees is parked for it, which
   * resizes it from 0x0; it is let settle first (see PARKED_SETTLE_MS; each frame
   * wait is bounded, see TWO_FRAMES), so a WebGL page that redraws after a
   * resize is not taken blank.
   */
  const rendering = (ctx, command, fn) => {
    const parked = !pages.isAttached(command.sessionID)
    return ctx.race(
      pages.withRendering(command.sessionID, async (view) => {
        // A page whose frames do not come (frozen) waits out one bound only.
        if (parked && (await isolated(ctx, TWO_FRAMES)) === true) {
          await ctx.race(sleep(PARKED_SETTLE_MS))
          await isolated(ctx, TWO_FRAMES)
        }
        return fn(view)
      }),
    )
  }

  /** What record, figure and export (output.mjs, figure.mjs) drive the page with. */
  function driver(ctx, command) {
    const loadURL = async (url, race) => {
      await race(ctx.contents.loadURL(url))
      ctx.state.world = undefined
    }
    return {
      ctx,
      directory: command.directory,
      recorder,
      libDir,
      figureTimeoutMs,
      hookWaitMs,
      /** A still over the page while it is distorted; see freezeView. */
      freeze: () => freezeView(ctx, command.sessionID),
      /** The file named (opened when it is not the page's), else the page as it is. */
      async open() {
        const file = command.args.file
        const current = control.state(command.sessionID).file
        if (file !== undefined && (file !== current || !pages.contents(command.sessionID)))
          await openFile(ctx, command, file)
        else await bindPage(ctx, command)
      },
      file: () => control.state(command.sessionID).file,
      contents: () => ctx.contents,
      rendering: (fn) => rendering(ctx, command, fn),
      call: (method, params) => ctx.call(method, params),
      main: (expression) => mainWorld(ctx, expression),
      isolated: (expression) => isolated(ctx, expression),
      load: (url) => loadURL(url, ctx.race),
      /** Calls outside the command's race, for giving the page back after it stopped. */
      raw: () => ({
        call: (method, params) => ctx.dbg.sendCommand(method, params),
        load: (url) => loadURL(url, (p) => p),
        main: (expression) =>
          ctx.dbg.sendCommand("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }),
        /** Two frames drawn, waited for in a fresh isolated world (the page may have replaced its own timers). */
        frame: async () => {
          const { frameTree } = await ctx.dbg.sendCommand("Page.getFrameTree")
          const { executionContextId } = await ctx.dbg.sendCommand("Page.createIsolatedWorld", {
            frameId: frameTree.frame.id,
            worldName: "openscience-visual",
          })
          await ctx.dbg.sendCommand("Runtime.evaluate", {
            expression: TWO_FRAMES,
            contextId: executionContextId,
            returnByValue: true,
            awaitPromise: true,
          })
        },
      }),
    }
  }

  /** @type {Record<string, (ctx: ReturnType<typeof createContext>, command: any) => Promise<{ result: any, images?: any[] }>>} */
  const actions = {
    async open(ctx, command) {
      return { result: await openFile(ctx, command, command.args.file) }
    },

    async capture(ctx, command) {
      const selector = selectorOf(command.args.selector)
      await bindPage(ctx, command)
      return rendering(ctx, command, async () => ({
        result: {},
        images: [await captureImage(ctx, selector ?? null, selector)],
      }))
    },

    async inspect(ctx, command) {
      const selector = selectorOf(command.args.selector)
      await bindPage(ctx, command)
      const elements = selector === undefined ? [] : await isolated(ctx, describeExpression(selector))
      /** @type {Record<string, any>} */
      const result = { consoleErrors: [], state: null, elements }
      try {
        result.state = (await mainWorld(ctx, STATE)) ?? null
      } catch (error) {
        if (ctx.stopped) throw error
        result.stateError = error instanceof Error ? error.message : String(error)
      }
      result.consoleErrors = ctx.state.errors.splice(0)
      const file = control.state(command.sessionID).file
      if (file) result.file = file
      return { result }
    },

    async act(ctx, command) {
      const { args, sessionID } = command
      const act = args.act
      if (!act || typeof act !== "object") throw new Error("act needs `act`")
      const selector = selectorOf(args.selector)
      if (act.kind === "set" && selector === undefined) throw new Error("act set needs `selector`")
      if (act.kind === "drag" && !act.to?.selector && !act.to?.point) throw new Error("act drag needs `act.to`")
      await bindPage(ctx, command)
      return rendering(ctx, command, async () => {
        const box = await targetBox(ctx, args, true)
        // The target is not scrolled: that could move the source out of view.
        const toBox = act.kind === "drag" ? await targetBox(ctx, act.to, false) : undefined
        await showCursor(ctx, sessionID, String(act.label ?? ""), box)
        let events = inputEvents(act, box, toBox)
        if (act.kind === "set") {
          const objectId = await elementHandle(ctx, selector)
          events = events.map((e) => ({ ...e, params: { ...e.params, objectId } }))
        }
        if ((act.kind === "type" || act.kind === "key") && selector !== undefined) {
          const objectId = await elementHandle(ctx, selector)
          await ctx.call("Runtime.callFunctionOn", { objectId, functionDeclaration: FOCUS })
        }
        for (const event of events) await ctx.send(event)
        if (!act.capture) return { result: { done: act.kind } }
        return { result: { done: act.kind }, images: [await captureImage(ctx, null)] }
      })
    },

    async frames(ctx, command) {
      const { args, sessionID } = command
      const positions = args.positions
      if (!Array.isArray(positions) || positions.length === 0) throw new Error("frames needs `positions`")
      if (positions.length > MAX_FRAMES) throw new Error(`frames takes at most ${MAX_FRAMES} positions`)
      if (!positions.every((t) => typeof t === "number" && Number.isFinite(t))) {
        throw new Error("frames positions must be numbers")
      }
      const selector = selectorOf(args.selector)
      await bindPage(ctx, command)
      return rendering(ctx, command, async () => {
        const clock = (await mainWorld(ctx, HAS_CLOCK)) === true
        if (!clock && selector === undefined) throw new Error(NO_TIME)
        const objectId = clock ? undefined : await elementHandle(ctx, selector)
        const images = []
        for (const t of positions) {
          const label = `t=${t}`
          if (clock) await mainWorld(ctx, setTimeExpression(t))
          else {
            // Moving a scrubber is shown by the cursor first, like an act.
            const { box } = await locateIn(ctx, selector, false)
            if (box) await showCursor(ctx, sessionID, label, box)
            const [event] = inputEvents({ kind: "set", value: String(t) }, box ?? { x: 0, y: 0, width: 0, height: 0 })
            await ctx.send({ ...event, params: { ...event.params, objectId } })
          }
          await isolated(ctx, TWO_FRAMES)
          images.push(await captureImage(ctx, null, label))
        }
        return { result: { positions }, images }
      })
    },

    record: (ctx, command) => recordVisual(driver(ctx, command), command),
    figure: (ctx, command) => figureVisual(driver(ctx, command), command),
    // The pane's Export menu, never the agent's (the channel does not pass it on).
    export: (ctx, command) => exportVisual(driver(ctx, command), command),
  }

  /** Runs one command against a 30 s timer (a load, record or figure re-arms it) and the abort signal. */
  async function guarded(command, signal, run) {
    if (signal?.aborted) throw new Error("cancelled")
    const ctx = createContext()
    ctx.sessionID = command.sessionID
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const onAbort = () => trip("abort")
    /** @type {(why: "timeout" | "abort") => void} */
    let trip = () => {}
    const tripped = new Promise((resolve) => (trip = resolve))
    ctx.deadline = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => trip("timeout"), ms)
    }
    ctx.deadline(timeoutMs)
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const outcome = await Promise.race([run(ctx).then((value) => ({ value })), tripped])
      if (typeof outcome === "object") return outcome.value
      ctx.halt()
      release(ctx)
      if (outcome === "abort") throw new Error("cancelled")
      recover(command.sessionID, ctx)
      throw new Error(HUNG)
    } catch (error) {
      // Whatever ended the command, nothing it pressed stays pressed.
      if (!ctx.stopped) {
        ctx.halt()
        release(ctx)
      }
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      releaseGroup(ctx)
    }
  }

  /** sessionID -> the reload after a forced crash; the conversation's next command waits for it. */
  const recovering = new Map()

  // A hung renderer is killed and, once it is gone, its page is loaded again in
  // a new process (a reload issued at once never finished). On Linux the crash
  // is asked of the renderer itself, which a renderer in a tight loop was
  // measured to ignore, so a renderer still there after 2 s is killed by its
  // process id. The page keeps rendering until the load settles, and the next
  // command attaches the debugger afresh. The command that hung does not wait
  // for any of this.
  function recover(sessionID, ctx) {
    if (ctx.state) {
      ctx.state.attached = false
      ctx.state.world = undefined
    }
    // A still shown over the page comes down once the page is back (below), not before.
    ctx.recovering = true
    const unfreeze = ctx.frozen ?? (async () => {})
    const contents = ctx.contents ?? pages.contents(sessionID)
    if (!contents || contents.isDestroyed()) {
      void unfreeze()
      return
    }
    // The action may name the page to come back to (a figure: the normal page, not paper mode).
    const recovery = ctx.recovery
    const url = recovery?.url ?? contents.getURL()
    const pid = contents.getOSProcessId()
    let isGone = false
    const gone = new Promise((resolve) => {
      const timers = [
        setTimeout(() => {
          // Never a process that is no longer this page's renderer.
          if (isGone || !pid || contents.isDestroyed() || contents.getOSProcessId() !== pid) return
          try {
            kill(pid)
          } catch {}
        }, CRASH_MS),
        setTimeout(resolve, GONE_MS),
      ]
      contents.once("render-process-gone", () => {
        isGone = true
        for (const timer of timers) clearTimeout(timer)
        resolve(undefined)
      })
    })
    contents.forcefullyCrashRenderer()
    const reload = pages
      .withRendering(sessionID, async () => {
        await gone
        if (contents.isDestroyed() || !url) return
        let timer
        const limit = new Promise((resolve) => (timer = setTimeout(() => resolve("late"), RELOAD_MS)))
        const outcome = await Promise.race([contents.loadURL(url).catch(() => undefined), limit])
        clearTimeout(timer)
        // A load still running is stopped, as a page load that runs out its time is.
        if (outcome === "late" && !contents.isDestroyed()) contents.stop()
        else if (!contents.isDestroyed()) {
          // The page's state as the action found it, then one frame drawn, before the still comes down.
          // The restore may first wait for the page to define its hooks.
          if (recovery?.restore)
            await settle(contents.executeJavaScript(recovery.restore), (hookWaitMs ?? HOOK_WAIT_MS) + RECOVER_STEP_MS)
          await settle(contents.executeJavaScript(TWO_FRAMES), RECOVER_STEP_MS)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        void unfreeze()
        if (recovering.get(sessionID) === reload) recovering.delete(sessionID)
      })
    recovering.set(sessionID, reload)
  }

  return function execute(command, signal) {
    const action = actions[command.action]
    if (!action) return Promise.reject(new Error(`Unknown visual action: ${command.action}`))
    // A reload after a crash is bounded by its own limits, so it is waited for
    // before the command's timer starts.
    const reload = recovering.get(command.sessionID)
    const run = () => guarded(command, signal, (ctx) => action(ctx, command))
    return reload ? reload.then(run) : run()
  }
}
