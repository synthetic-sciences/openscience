// Executes the agent's visual commands on a conversation's page through
// Chromium's DevTools Protocol (webContents.debugger). No "electron" import:
// pages, control and cursor are passed in, so the module is tested from bun.
import fs from "node:fs/promises"
import path from "node:path"
import { CURSOR_PAUSE_MS, HUNG, changedBeforeInput, createCore, selectorOf } from "./cdp-core.mjs"
import { inputEvents } from "./cdp-input.mjs"
import { LOAD_TIMEOUT_CODE } from "./policy.mjs"
import { HAS_CLOCK, STATE, TWO_FRAMES, describeExpression, setTimeExpression } from "./cdp-page.mjs"
import { figureVisual } from "./figure.mjs"
import { exportVisual, recordVisual } from "./output.mjs"

export { ACTION_TIMEOUT_MS, AIM_POLL_MS, AIM_WAIT_MS, CURSOR_GLIDE_MS, CURSOR_PAUSE_MS, scaleFor } from "./cdp-core.mjs"
export { inputEvents, releaseFor } from "./cdp-input.mjs"
export { describeElements } from "./cdp-page.mjs"

// Loading a page is bounded by the load's own 30 s timeout; while it runs the
// guard waits a little longer, so the load is stopped before the guard reloads the page.
const OPEN_GRACE_MS = 5_000
/**
 * A page parked for a command grows from 0x0 to its size. Pages handle the
 * resize late: Mol* debounces it by 50 ms and throttles it by 100 ms, then
 * draws on a frame. Two frames, this long, and two more come before anything is
 * taken of a parked page.
 */
export const PARKED_SETTLE_MS = 300
const MAX_FRAMES = 8
const NO_TIME = "This page has no time control: expose window.visualTime or pass the scrubber selector"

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
 *   cursor: {
 *     show(label: string, box: object, sessionID: string): Promise<number | void>,
 *     ready?(sessionID: string): Promise<void>,
 *   },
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
  sleep,
  timeoutMs,
  kill,
  crop,
  recorder,
  libDir,
  freeze,
  figureTimeoutMs,
  hookWaitMs,
}) {
  const core = createCore({ sleep, timeoutMs, kill, hookWaitMs, crop })
  const { attachTo, isolated, mainWorld, elementHandle, locateIn, aimAt } = core
  // The page a hung command crashes and loads again: the conversation's.
  const hang = (sessionID) => ({ key: sessionID, pages })
  const recover = (sessionID, ctx) => core.recover(sessionID, ctx, pages)

  // Shown only where someone can see it; the action itself is sent either way.
  // A page the pane is about to show (just revealed) is waited for first, so
  // the first act after an open is seen too. The cursor glides from where it
  // was (show() answers how long), then the target is shown for the pause.
  async function showCursor(ctx, sessionID, label, box) {
    if (cursor.ready) await ctx.race(cursor.ready(sessionID))
    if (!pages.isAttached(sessionID)) return
    const glide = await ctx.race(cursor.show(label, box, sessionID))
    if (typeof glide === "number" && glide > 0) await ctx.race(core.sleep(glide))
    await ctx.race(core.sleep(CURSOR_PAUSE_MS))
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

  const captureImage = (ctx, selector, label) =>
    core.captureImage(ctx, selector, label, () => freezeView(ctx, ctx.sessionID))

  /** Opens `file` (as the backend named it) in the conversation's page. */
  async function openFile(ctx, command, file) {
    ctx.deadline(core.timeoutMs + OPEN_GRACE_MS)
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
    ctx.deadline(core.timeoutMs)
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
          await ctx.race(core.sleep(PARKED_SETTLE_MS))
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
      hookWaitMs: core.hookWaitMs,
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
      // One target each, as on a website: the input goes to exactly one.
      if ((selector !== undefined && args.point) || (selectorOf(act.to?.selector) !== undefined && act.to?.point))
        throw new Error(
          "act takes `selector` or `point`, not both: input goes to one target. Give the selector, or only the point.",
        )
      await bindPage(ctx, command)
      return rendering(ctx, command, async () => {
        const run = (expression) => isolated(ctx, expression)
        const budget = core.aimBudget()
        const pointer = act.kind === "click" || act.kind === "dblclick" || act.kind === "drag"
        let events
        // Aimed again once when the target changed during the cursor's glide and pause.
        for (let round = 0; ; round++) {
          // The first match the act can use (visible, enabled, not covered),
          // waited for briefly; none: the act fails before any input. Each
          // step after uses that one element.
          const { box, aimed } = await aimAt(ctx, args, act.kind, { run, slot: "target", budget, scroll: true })
          // The target is not scrolled: that could move the source out of view.
          const to =
            act.kind === "drag"
              ? {
                  ...(await aimAt(ctx, act.to, "drop", { run, slot: "to", budget, scroll: false })),
                  selector: selectorOf(act.to.selector),
                }
              : undefined
          await showCursor(ctx, sessionID, String(act.label ?? ""), box)
          if ((act.kind === "type" || act.kind === "key") && aimed) await core.focusAimed(run, "target", selector)
          // Still the element hit, where the cursor showed it, now that the input goes.
          const moved = await core.changedTargets(run, act.kind, pointer && aimed && { selector, box }, to)
          if (moved) {
            if (round === 0 && budget.polls > 0) continue
            throw changedBeforeInput(moved.selector, moved.reason)
          }
          if (act.kind === "set") {
            // Removed or replaced during the pause (a re-render), or a password
            // field: nothing is set, and the act says so.
            const outcome = await core.setAimed(run, "target", String(act.value ?? ""))
            if (outcome === "password") throw new Error("Setting a password field is refused.")
            if (outcome !== true)
              throw new Error(
                `The element for ${selector} left the page before its value was set (the page replaced it), so nothing was set. Try again.`,
              )
          } else events = inputEvents(act, box, to?.box)
          break
        }
        for (const event of events ?? []) await ctx.send(event)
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

  return function execute(command, signal) {
    const action = actions[command.action]
    if (!action) return Promise.reject(new Error(`Unknown visual action: ${command.action}`))
    // A reload after a crash is bounded by its own limits, so it is waited for
    // before the command's timer starts.
    const reload = core.reloading(command.sessionID)
    const run = () => core.guarded(command, signal, (ctx) => action(ctx, command), hang(command.sessionID))
    return reload ? reload.then(run) : run()
  }
}
