// The command core shared by the executors that drive a page through
// Chromium's DevTools Protocol (webContents.debugger): visual pages (cdp.mjs)
// and website tabs (web-cdp.mjs). Every command runs under a guard (a timer
// and the abort signal); a page that hangs is crashed and loaded again. No
// "electron" import: contents and pages are passed in, so this is tested from bun.
import { TWO_FRAMES, aimExpression, locateExpression, onAimedExpression, queryExpression } from "./cdp-page.mjs"
import { releaseFor } from "./cdp-input.mjs"
import { HOOK_WAIT_MS } from "./figure.mjs"

export const ACTION_TIMEOUT_MS = 30_000
/** Polls a target hidden outright (display: none, visibility: hidden, no size) is looked for again: 300 ms, not AIM_WAIT_MS. */
export const HIDDEN_POLLS = 3
/** Typing into a password field, on a website or a project's page: refused, with what to do instead. */
export const PASSWORD_COPY = "Typing into a password field is refused. Use the handover action so the person signs in."
/** How long the target stays marked (ring and label) before the input lands, so the person sees what is hit. */
export const CURSOR_PAUSE_MS = 600
/** How long an act waits for a match it can use (visible, enabled, not covered), polling. */
export const AIM_WAIT_MS = 2_000
export const AIM_POLL_MS = 100
/** How long the agent cursor glides from where it was to the next target, before the pause: at least this... */
export const CURSOR_GLIDE_MS = 450
/** ...longer over a long way, up to this (paced to be followed, as Codex's cursor is). */
export const CURSOR_GLIDE_MAX_MS = 700
/** The glide from `from` to `to` (viewport points), in ms: 450 up to 300 px, then longer, 700 from 1200 px. */
export function glideMs(from, to) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y)
  const extra = ((distance - 300) / 900) * (CURSOR_GLIDE_MAX_MS - CURSOR_GLIDE_MS)
  return Math.round(Math.min(CURSOR_GLIDE_MAX_MS, CURSOR_GLIDE_MS + Math.max(0, extra)))
}
// After a forced crash: how long to wait for the renderer to be gone (asked
// first, then killed), and for the page to load again.
const CRASH_MS = 2_000
const GONE_MS = 5_000
const RELOAD_MS = 30_000
/** Each step after a recovery reload (restoring the state, a frame drawn) is bounded on its own. */
const RECOVER_STEP_MS = 5_000
const MAX_ERRORS = 50
const ERROR_CHARS = 500
const MIME = "image/png"
export const HUNG = "The page stopped responding and was reloaded."

/** Waits for `promise`, at most `ms`, never rejecting. */
function settle(promise, ms) {
  let timer
  const limit = new Promise((resolve) => (timer = setTimeout(resolve, ms)))
  return Promise.race([Promise.resolve(promise).catch(() => undefined), limit]).finally(() => clearTimeout(timer))
}
const killProcess = (pid) => process.kill(pid, "SIGKILL")

/** The scale that keeps an image's longest side at or under `max` pixels. */
export function scaleFor(width, height, max = 2000) {
  const longest = Math.max(width, height)
  if (longest <= max) return 1
  // Rounded down so Chromium's rounding of the output size cannot pass `max`.
  return Math.floor((max / longest) * 1e6) / 1e6
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
export function exceptionText(details) {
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

/** No element for `selector`; a text selector says it looked for a visible one. */
export function noMatch(selector) {
  const text = /^\s*text=|:has-text\(/.test(String(selector))
  return new Error(`No ${text ? "visible " : ""}element matches ${selector}`)
}

/**
 * Matches there are, but none an act can use: no input is sent.
 * @param {string} selector @param {number} count @param {string[]} reasons
 */
export function notActionable(selector, count, reasons, revealer) {
  const why = reasons.length ? reasons.join("; ") : "none is visible"
  const next = revealer?.ref
    ? `It is likely revealed by ${revealer.ref} (${revealer.role}); act on it first.`
    : revealer?.name
      ? `It is likely revealed by ${revealer.name}; act on it first.`
      : "Open what reveals it first, or pick another element."
  return new Error(
    `Found ${count} match${count === 1 ? "" : "es"} for ${selector}, but none is visible/clickable (${why}). ${next}`,
  )
}

/**
 * The element aimed at changed between the aim and the input (covered, moved,
 * gone), and aiming again did not help: nothing is sent.
 * @param {string} selector @param {string} reason
 */
export function changedBeforeInput(selector, reason) {
  return new Error(
    `Nothing was sent: just before the input, the element for ${selector} was no longer usable (${reason}). ` +
      "Close what covers it, or pick another element.",
  )
}

/**
 * Raw Electron and DevTools-Protocol texts for a frame, a document or a
 * context that went away mid-call (a navigation, a reload, a closed tab).
 */
export const GONE =
  /Render frame was disposed|WebFrameMain could not be|Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Target closed|No target with given id|Session with given id not found|Object has been destroyed/

/** The error for a failed page script: a bad selector says so plainly, anything else is a failed read. */
export function pageError(text) {
  const at = String(text).indexOf("Not a valid selector:")
  if (at >= 0) return new Error(String(text).slice(at).split("\n")[0])
  // A ref the page's snapshot no longer has: said as it is.
  const ref = /Ref e\d+: [^\n]*/.exec(String(text))
  if (ref) return new Error(ref[0])
  // Electron's and the DevTools Protocol's words for a page that went away while it was read.
  if (GONE.test(String(text)))
    return new Error("Could not read the page: it navigated, reloaded or closed meanwhile; read it again.")
  // Electron's generic answer for a script that threw names no cause: never shown raw.
  if (/Script failed to execute/.test(String(text)))
    return new Error(
      "Could not read the page: its script failed (the page may have changed); try again or read it again.",
    )
  return new Error(`Could not read the page: ${text}`)
}

/** @param {unknown} selector */
export function selectorOf(selector) {
  if (selector === undefined) return undefined
  if (typeof selector !== "string" || !selector) throw new Error("selector must be a non-empty string")
  return selector
}

/**
 * @typedef {{
 *   contents(key: string): any,
 *   withRendering<T>(key: string, fn: (view: any) => Promise<T>): Promise<T>,
 * }} RecoverPages
 */

/**
 * @param {{
 *   sleep?: (ms: number) => Promise<void>,
 *   timeoutMs?: number,
 *   kill?: (pid: number) => void,
 *   hookWaitMs?: number,
 *   crop?: typeof cropImage,
 * }} [options]
 */
export function createCore({
  sleep = delay,
  timeoutMs = ACTION_TIMEOUT_MS,
  kill = killProcess,
  hookWaitMs,
  crop = cropImage,
  aimWaitMs = AIM_WAIT_MS,
} = {}) {
  /** Per webContents: debugger attachment, console errors, isolated world. */
  const states = new WeakMap()
  let groups = 0

  function stateFor(contents) {
    let s = states.get(contents)
    if (s) return s
    s = {
      attached: false,
      /** The attach in progress or done (Runtime, Page and the caller's enable), shared by every caller. */
      enabling: /** @type {Promise<void> | undefined} */ (undefined),
      errors: /** @type {string[]} */ ([]),
      world: /** @type {number | undefined} */ (undefined),
    }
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
      if (!dbg.isAttached()) {
        state.attached = false
        state.enabling = undefined
      }
    })
    contents.on("render-process-gone", () => {
      state.attached = false
      state.enabling = undefined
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
   * returns the promise of enabling Runtime and Page (then `enable`, when
   * given). On a page that never navigated, that promise waits for the first load.
   * An attach still enabling is shared, never started again: a second caller
   * (the next command, or a hand-back's re-attach) waits for the same one. The
   * enabling runs on its own context, so a cancelled command does not break it.
   * @param {ReturnType<typeof createContext>} ctx @param {any} contents
   * @param {{ label?: string, enable?: (ctx: ReturnType<typeof createContext>) => Promise<void> }} [options]
   *   `label` names the page in the DevTools refusal
   * @returns {Promise<void>}
   */
  function attachTo(ctx, contents, { label = "the visual", enable } = {}) {
    // A command that ended never attaches (the person may have the page now).
    if (ctx.stopped) return Promise.reject(new Error("cancelled"))
    ctx.contents = contents
    ctx.dbg = contents.debugger
    ctx.state = stateFor(contents)
    const state = ctx.state
    const shared = (promise) => {
      const raced = ctx.race(promise)
      raced.catch(() => {})
      return raced
    }
    if (state.enabling && ctx.dbg.isAttached()) return shared(state.enabling)
    state.attached = false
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
        `Cannot drive the page because DevTools is already attached to it (${reason}). Close DevTools on ${label} and try again.`,
      )
    }
    state.world = undefined
    const own = createContext()
    Object.assign(own, { contents, dbg: ctx.dbg, state, sessionID: ctx.sessionID })
    const enabling = (async () => {
      await own.call("Runtime.enable")
      await own.call("Page.enable")
      if (enable) await enable(own)
      state.attached = true
    })()
    state.enabling = enabling
    enabling.catch(() => {
      if (state.enabling === enabling) state.enabling = undefined
    })
    return shared(enabling)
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
    if (reply.exceptionDetails) throw pageError(exceptionText(reply.exceptionDetails))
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
    if (reply.exceptionDetails) throw pageError(exceptionText(reply.exceptionDetails))
    if (!reply.result?.objectId) throw noMatch(selector)
    return reply.result.objectId
  }

  /** @returns {Promise<{ box: any, view: any }>} */
  const locateIn = (ctx, selector, scroll) => isolated(ctx, locateExpression(selector, scroll))

  /** The box an act or frame aims at: a selector's first match, a point, or the viewport. */
  async function targetBox(ctx, target, scroll) {
    const selector = selectorOf(target.selector)
    if (selector !== undefined) {
      const { box } = await locateIn(ctx, selector, scroll)
      if (!box) throw noMatch(selector)
      return box
    }
    if (target.point) {
      const { x, y } = target.point
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("point needs numeric x and y")
      return { x: x - 0.5, y: y - 0.5, width: 1, height: 1 }
    }
    return (await locateIn(ctx, null, false)).box
  }

  /** Polls an act may spend aiming, shared by its targets and a second aim. */
  const aimBudget = () => ({ polls: Math.ceil(aimWaitMs / AIM_POLL_MS) })

  /**
   * Where an act of `kind` lands. For a selector: the first match it can use
   * (see aim in cdp-page.mjs), looked for again each AIM_POLL_MS while the
   * budget lasts; the element is kept under `slot` in the world `run`
   * evaluates in, and every later step uses that one element. A point or the
   * viewport as targetBox has them. No usable match: throws, and nothing is sent.
   * @param {(expression: string) => Promise<any>} run evaluates in the act's isolated world
   * @param {{ polls: number }} budget
   * @returns {Promise<{ box: any, aimed: boolean }>}
   */
  async function aimAt(ctx, target, kind, { run, slot, budget, scroll }) {
    const selector = selectorOf(target.selector)
    if (selector === undefined) return { box: await targetBox(ctx, target, scroll), aimed: false }
    // Scrolled into view on the first look only: polling never scrolls the page back and forth.
    let hidden = 0
    for (let first = true; ; first = false) {
      const found = await run(aimExpression({ selector, kind, slot, scroll: scroll && first }))
      if (found?.box) return { box: found.box, aimed: true }
      // Every match hidden outright (display, visibility, no size): a reveal
      // already under way (the menu the last click opens) gets HIDDEN_POLLS,
      // not the whole wait; then the act fails, naming what likely reveals it.
      if (found?.hidden && hidden++ >= HIDDEN_POLLS)
        throw notActionable(selector, found.count, found.reasons ?? [], found.revealer)
      if (budget.polls <= 0) {
        if (!found?.count) throw noMatch(selector)
        throw notActionable(selector, found.count, found.reasons ?? [])
      }
      // Counted in polls, not by the clock: the injected sleep is the clock.
      budget.polls--
      await ctx.race(sleep(AIM_POLL_MS))
    }
  }

  /**
   * The kept element just before the input: undefined when it is still usable
   * where the cursor showed it (`box`), else why not.
   * @returns {Promise<string | undefined>}
   */
  async function changed(run, slot, kind, box) {
    const now = await run(aimExpression({ recheck: slot, kind, box }))
    return now?.box ? undefined : String(now?.reason ?? "the element is gone")
  }

  /**
   * The first of an act's kept targets that changed before the input: the
   * pointer target (`target`, when hit-tested) and a drag's drop target (`to`).
   * @returns {Promise<{ selector: string, reason: string } | undefined>}
   */
  async function changedTargets(run, kind, target, to) {
    if (target) {
      const reason = await changed(run, "target", kind, target.box)
      if (reason) return { selector: target.selector, reason }
    }
    if (to?.aimed) {
      const reason = await changed(run, "to", "drop", to.box)
      if (reason) return { selector: to.selector, reason }
    }
    return undefined
  }

  /** Focuses the kept element; the focus must land in it, or nothing is typed. */
  async function focusAimed(run, slot, selector, passwordCopy = PASSWORD_COPY) {
    const outcome = await run(onAimedExpression(slot, "focus"))
    if (outcome === "password") throw new Error(passwordCopy)
    if (outcome !== true) {
      throw new Error(
        `The focus did not go into ${selector} (the page kept it elsewhere), so nothing was typed. ` +
          "Click the field first, or pick another element.",
      )
    }
  }

  /** Writes a value into the kept element by script. */
  const setAimed = (run, slot, value) => run(onAimedExpression(slot, "set", value))

  /**
   * An image of the view or of one element. `freeze()` puts a still over the
   * page while a clip capture distorts it, and returns its removal.
   * @param {() => Promise<() => Promise<void>>} [freeze]
   */
  /**
   * `refuse(area)`, when given, sees the area about to be captured (viewport
   * coordinates, after the element was scrolled into view; past the viewport
   * when a clip draws beyond it) and returns true to take no image: the
   * capture then answers undefined.
   */
  async function captureImage(ctx, selector, label, freeze = async () => async () => {}, locate = locateIn, refuse) {
    const { box, view } = await locate(ctx, selector, true)
    if (!box) throw noMatch(selector)
    if (!(box.width > 0 && box.height > 0)) throw new Error(`The element matching ${selector} has no size`)
    if (refuse && (await refuse({ x: box.x, y: box.y, width: box.width, height: box.height }))) return undefined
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
      const unfreeze = await freeze()
      try {
        data = (await ctx.call("Page.captureScreenshot", { format: "png", clip })).data
        await isolated(ctx, TWO_FRAMES)
      } finally {
        await unfreeze()
      }
    }
    return label === undefined ? { mime: MIME, data } : { mime: MIME, data, label }
  }

  /**
   * Runs one command against a 30 s timer (a load, record or figure re-arms it)
   * and the abort signal. A command that runs out its time has its page crashed
   * and loaded again: the page `hang.key` names in `hang.pages`.
   * @param {{ key: string, pages: RecoverPages }} hang
   */
  async function guarded(command, signal, run, hang) {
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
      recover(hang.key, ctx, hang.pages)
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

  /** key -> the reload after a forced crash; the page's next command waits for it. */
  const recovering = new Map()

  // A hung renderer is killed and, once it is gone, its page is loaded again in
  // a new process (a reload issued at once never finished). On Linux the crash
  // is asked of the renderer itself, which a renderer in a tight loop was
  // measured to ignore, so a renderer still there after 2 s is killed by its
  // process id. The page keeps rendering until the load settles, and the next
  // command attaches the debugger afresh. The command that hung does not wait
  // for any of this.
  /** @param {string} key @param {ReturnType<typeof createContext>} ctx @param {RecoverPages} pages */
  function recover(key, ctx, pages) {
    if (ctx.state) {
      ctx.state.attached = false
      ctx.state.enabling = undefined
      ctx.state.world = undefined
    }
    // A still shown over the page comes down once the page is back (below), not before.
    ctx.recovering = true
    const unfreeze = ctx.frozen ?? (async () => {})
    const contents = ctx.contents ?? pages.contents(key)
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
      .withRendering(key, async () => {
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
        if (recovering.get(key) === reload) recovering.delete(key)
      })
    recovering.set(key, reload)
  }

  return {
    sleep,
    timeoutMs,
    hookWaitMs,
    stateFor,
    createContext,
    attachTo,
    world,
    isolated,
    mainWorld,
    elementHandle,
    locateIn,
    targetBox,
    aimBudget,
    aimAt,
    changed,
    changedTargets,
    focusAimed,
    setAimed,
    captureImage,
    guarded,
    recover,
    /** The reload after a forced crash of the page `key` names, while one runs. */
    reloading: (key) => recovering.get(key),
  }
}
