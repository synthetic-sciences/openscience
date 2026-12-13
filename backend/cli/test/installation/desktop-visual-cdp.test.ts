import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  ACTION_TIMEOUT_MS,
  AIM_POLL_MS,
  AIM_WAIT_MS,
  CURSOR_GLIDE_MS,
  CURSOR_PAUSE_MS,
  PARKED_SETTLE_MS,
  createExecutor,
  describeElements,
  inputEvents,
  releaseFor,
  scaleFor,
} from "../../../../frontend/desktop/src/visual/cdp.mjs"
import { PASSWORD_COPY } from "../../../../frontend/desktop/src/visual/cdp-core.mjs"
import { replaceTextEvents } from "../../../../frontend/desktop/src/visual/cdp-input.mjs"

const source = (name: string) =>
  Bun.file(new URL(`../../../../frontend/desktop/src/visual/${name}`, import.meta.url)).text()

const ISOLATED = 7
const PAGE_URL = "openscience-visual://0123456789abcdef0123456789abcdef/index.html"
const RENDERER_PID = 4242

class FakeEvent {
  constructor(
    public type: string,
    public init: any,
  ) {}
}

/** The document the fake elements are in: where the focus is. */
const focusDocument: { activeElement: any } = { activeElement: null }

function element(tagName: string, fields: Record<string, any> = {}, rect = { x: 10, y: 20, width: 100, height: 40 }) {
  const el: any = {
    tagName,
    textContent: "",
    ownerDocument: focusDocument,
    ...fields,
    events: [] as string[],
    scrolled: 0,
    focused: 0,
    getBoundingClientRect: () => rect,
    scrollIntoView() {
      el.scrolled++
    },
    focus() {
      el.focused++
      focusDocument.activeElement = el
    },
    dispatchEvent(event: FakeEvent) {
      el.events.push(event.type)
      return true
    },
  }
  return el
}

/**
 * A fake page: a debugger that records every command and runs Runtime.evaluate
 * expressions against plain objects (an isolated-world `document` and a
 * main-world `window`), plus fake pages, control and cursor.
 */
function harness(
  options: {
    elements?: Record<string, any[]>
    main?: Record<string, any>
    view?: Record<string, any>
    /** More of the isolated world's document (documentElement, body…). */
    document?: Record<string, any>
    recorder?: any
    libDir?: string
    figureTimeoutMs?: number
    /** How long a reloaded page has to define visualState.restore. */
    hookWaitMs?: number
    hang?: (method: string, params: any) => boolean
    onLoad?: () => void
    /** Like a page that never navigated: enabling a domain waits for the first load. */
    enableWaitsForLoad?: boolean
    /** pages.load rejects with this after `afterMs`. */
    loadFails?: { afterMs: number; message: string; code?: string }
    /** Animation frames never fire in the isolated world either (hidden window, frozen page). */
    noFrames?: boolean
    timeoutMs?: number
    /** The crashed renderer never reports itself gone. */
    neverGone?: boolean
    /** The reload after a crash takes this long. */
    reloadMs?: number
    /** Killing the renderer's process makes it gone. */
    killWorks?: boolean
    /** Runs at each of the executor's sleeps (the cursor's pause, an aim's poll). */
    onSleep?: (ms: number) => void
  } = {},
) {
  const log: string[] = []
  const calls: { method: string; params: any }[] = []
  const listeners: Record<string, ((...args: any[]) => void)[]> = {}
  const contentsListeners: Record<string, ((...args: any[]) => void)[]> = {}
  const objects = new Map<string, any>()
  const elements = options.elements ?? {}
  const lookup = (selector: string) => {
    if (selector === "!!") throw new SyntaxError(`'${selector}' is not a valid selector`)
    return elements[selector] ?? []
  }
  const isolatedDocument = {
    querySelector: (s: string) => lookup(s)[0] ?? null,
    querySelectorAll: (s: string) => lookup(s),
    ...options.document,
  }
  const mainDocument = new Proxy(
    {},
    {
      get() {
        throw new Error("the main world's DOM must not be read")
      },
    },
  )
  const isolatedWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    requestAnimationFrame: (fn: () => void) => {
      log.push("raf")
      if (!options.noFrames) queueMicrotask(fn)
    },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: any) => clearTimeout(id),
    ...options.view,
  }
  // The page's own requestAnimationFrame is replaced by a time-control harness and never calls back.
  const main: any = {
    requestAnimationFrame: () => {
      log.push("main-raf")
    },
    ...options.main,
  }
  const state = {
    rendering: 0,
    attached: false,
    live: true,
    /** How long the cursor answers it glides; what the reveal wait does. */
    glide: 0 as number | undefined,
    onReady: undefined as (() => void) | undefined,
  }
  let loadFailure = options.loadFails
  let navigated!: () => void
  const firstLoad = new Promise<void>((resolve) => (navigated = resolve))
  const renderingAtCapture: number[] = []

  const dbg: any = {
    attaches: 0,
    attachVersion: undefined as string | undefined,
    attachError: undefined as Error | undefined,
    attached: false,
    attach(version: string) {
      if (dbg.attachError) throw dbg.attachError
      dbg.attaches++
      dbg.attachVersion = version
      dbg.attached = true
    },
    detach() {
      dbg.attached = false
    },
    isAttached: () => dbg.attached,
    on(event: string, fn: (...args: any[]) => void) {
      ;(listeners[event] ??= []).push(fn)
      return dbg
    },
    emit(method: string, params: any) {
      for (const fn of listeners.message ?? []) fn({}, method, params)
    },
    fireDetach(reason: string) {
      dbg.attached = false
      for (const fn of listeners.detach ?? []) fn({}, reason)
    },
    async sendCommand(method: string, params: any = {}) {
      calls.push({ method, params })
      log.push(method.startsWith("Input.dispatch") ? `${method}:${params.type}` : method)
      if (options.hang?.(method, params)) return new Promise(() => {})
      if (options.enableWaitsForLoad && method.endsWith(".enable")) await firstLoad
      switch (method) {
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "main-frame" } } }
        case "Page.createIsolatedWorld":
          return { executionContextId: ISOLATED }
        case "Page.captureScreenshot":
          renderingAtCapture.push(state.rendering)
          return { data: "aW1hZ2U=" }
        case "Runtime.evaluate": {
          const isolated = params.contextId === ISOLATED
          let value
          try {
            value = await new Function("window", "document", `return (${params.expression})`)(
              isolated ? isolatedWindow : main,
              isolated ? isolatedDocument : mainDocument,
            )
          } catch (error) {
            return {
              result: { type: "object" },
              exceptionDetails: { text: "Uncaught", exception: { description: String(error) } },
            }
          }
          if (params.returnByValue === false) {
            if (!value) return { result: { type: "object", subtype: "null", value: null } }
            const id = `object-${objects.size + 1}`
            objects.set(id, value)
            return { result: { type: "object", objectId: id } }
          }
          return { result: { type: typeof value, value } }
        }
        case "Runtime.callFunctionOn": {
          const target = objects.get(params.objectId)
          const fn = new Function("Event", `return (${params.functionDeclaration})`)(FakeEvent)
          const value = await fn.apply(
            target,
            (params.arguments ?? []).map((a: any) => a.value),
          )
          return { result: { type: typeof value, value } }
        }
        default:
          return {}
      }
    },
  }

  const contents: any = {
    debugger: dbg,
    destroyed: false,
    /** The renderer is gone a little after the crash is asked for, as in Chromium. */
    forcefullyCrashRenderer() {
      log.push("crash")
      if (options.neverGone) return
      setTimeout(() => {
        log.push("gone")
        contents.emit("render-process-gone", {}, { reason: "killed" })
      }, 5)
    },
    reload() {
      log.push("reload")
    },
    url: PAGE_URL,
    getURL: () => contents.url,
    getOSProcessId: () => RENDERER_PID,
    async loadURL(url: string) {
      log.push(`loadURL:${url}`)
      contents.url = url
      if (options.reloadMs) await new Promise((r) => setTimeout(r, options.reloadMs))
      log.push("reloaded")
    },
    isDestroyed: () => contents.destroyed,
    /** The main world, as Runtime.evaluate's without a context. */
    async executeJavaScript(code: string) {
      log.push("executeJavaScript")
      return new Function("window", "document", `return (${code})`)(main, mainDocument)
    },
    on(event: string, fn: (...args: any[]) => void) {
      ;(contentsListeners[event] ??= []).push(fn)
      return contents
    },
    once(event: string, fn: (...args: any[]) => void) {
      const once = (...args: any[]) => {
        contentsListeners[event] = (contentsListeners[event] ?? []).filter((f) => f !== once)
        fn(...args)
      }
      return contents.on(event, once)
    },
    emit(event: string, ...args: any[]) {
      for (const fn of contentsListeners[event] ?? []) fn(...args)
    },
  }

  const ensured: [string, string][] = []
  const loads: [string, string][] = []
  const pages = {
    contents: (_id: string) => (state.live ? contents : undefined),
    isAttached: (_id: string) => state.attached,
    ensure(id: string, dir: string) {
      ensured.push([id, dir])
      state.live = true
      return { webContents: contents }
    },
    async load(id: string, file: string) {
      log.push("load")
      loads.push([id, file])
      options.onLoad?.()
      navigated()
      const failure = loadFailure
      if (failure) {
        await new Promise((r) => setTimeout(r, failure.afterMs))
        log.push(failure.code ? "load-timeout" : "load-failed")
        throw Object.assign(new Error(failure.message), failure.code ? { code: failure.code } : {})
      }
      return { title: "SIR model" }
    },
    async withRendering(_id: string, fn: (view: any) => Promise<any>) {
      if (!state.live) throw new Error("No visual page")
      state.rendering++
      try {
        return await fn({ webContents: contents })
      } finally {
        state.rendering--
      }
    },
  }

  const files: [string, string][] = []
  const control = {
    file: undefined as string | undefined,
    setFile(id: string, file: string) {
      files.push([id, file])
      control.file = file
    },
    state: (_id: string) =>
      control.file ? { control: "agent", file: control.file, tabs: [control.file] } : { control: "agent", tabs: [] },
  }

  const shown: { label: string; box: any; sessionID: string }[] = []
  const cursor = {
    async show(label: string, box: any, sessionID: string) {
      log.push("cursor")
      shown.push({ label, box, sessionID })
      return state.glide
    },
    async ready(_sessionID: string) {
      log.push("ready")
      state.onReady?.()
    },
  }

  const sleep = async (ms: number) => {
    log.push(`sleep:${ms}`)
    options.onSleep?.(ms)
  }

  const kill = (pid: number) => {
    log.push(`kill:${pid}`)
    if (options.killWorks)
      setTimeout(() => {
        log.push("gone")
        contents.emit("render-process-gone", {}, { reason: "killed" })
      }, 5)
  }
  /** Each crop of a screenshot, in device pixels; the image itself passes through. */
  const crops: { rect: any; size: any }[] = []
  const crop = async (data: string, rect: any, size: any) => {
    crops.push({ rect, size })
    log.push("crop")
    return data
  }
  // The still shown over a page the person sees while a capture or figure would distort it.
  const freeze = async (_id: string, data: string) => {
    log.push(`freeze:show:${data}`)
    return async () => {
      log.push("freeze:hide")
    }
  }
  const execute = createExecutor({
    pages,
    freeze,
    control,
    cursor,
    sleep,
    kill,
    crop,
    timeoutMs: options.timeoutMs ?? 200,
    recorder: options.recorder,
    libDir: options.libDir ?? "/nonexistent-lib",
    figureTimeoutMs: options.figureTimeoutMs,
    hookWaitMs: options.hookWaitMs,
  } as any)
  const failLoads = (failure: typeof loadFailure) => (loadFailure = failure)
  const inputs = () => calls.filter((c) => c.method.startsWith("Input."))
  return {
    execute,
    dbg,
    contents,
    calls,
    inputs,
    log,
    state,
    ensured,
    loads,
    files,
    shown,
    renderingAtCapture,
    crops,
    main,
    failLoads,
  }
}

const signal = () => new AbortController().signal
const command = (action: string, args: Record<string, any> = {}, directory = "/project") => ({
  sessionID: "conv-1",
  directory,
  action,
  args,
})

// ---------------------------------------------------------------- pure builders

test("the limits are a 600 ms cursor pause and a 30 s action timeout", () => {
  expect(CURSOR_PAUSE_MS).toBe(600)
  expect(ACTION_TIMEOUT_MS).toBe(30_000)
})

test("a click moves, presses and releases the left button at the centre of the box", () => {
  const events = inputEvents({ kind: "click", label: "x" }, { x: 10, y: 20, width: 100, height: 40 })
  expect(events.map((e: any) => e.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"])
  for (const e of events) {
    expect(e.method).toBe("Input.dispatchMouseEvent")
    expect(e.params.x).toBe(60)
    expect(e.params.y).toBe(40)
  }
  expect(events[1].params).toMatchObject({ button: "left", buttons: 1, clickCount: 1 })
  expect(events[2].params).toMatchObject({ button: "left", buttons: 0, clickCount: 1 })
})

test("a double click ends with a press and release that carry clickCount 2", () => {
  const events = inputEvents({ kind: "dblclick", label: "x" }, { x: 0, y: 0, width: 10, height: 10 })
  const presses = events.filter((e: any) => e.params.type === "mousePressed")
  const releases = events.filter((e: any) => e.params.type === "mouseReleased")
  expect(presses.map((e: any) => e.params.clickCount)).toEqual([1, 2])
  expect(releases.map((e: any) => e.params.clickCount)).toEqual([1, 2])
  expect(events.at(-1)!.params).toMatchObject({ type: "mouseReleased", clickCount: 2 })
})

test("a drag is pressed, moved in 12 steps and released at the target", () => {
  const from = { x: 0, y: 0, width: 20, height: 20 } // centre (10, 10)
  const to = { x: 110, y: 50, width: 20, height: 20 } // centre (120, 60)
  const events = inputEvents({ kind: "drag", label: "x" }, from, to)
  const types = events.map((e: any) => e.params.type)
  const pressed = types.indexOf("mousePressed")
  const released = types.indexOf("mouseReleased")
  expect(pressed).toBeGreaterThan(-1)
  expect(released).toBe(events.length - 1)
  expect(events[pressed].params).toMatchObject({ x: 10, y: 10, buttons: 1 })
  const moves = events.slice(pressed + 1, released)
  expect(moves).toHaveLength(12)
  for (const m of moves) expect(m.params).toMatchObject({ type: "mouseMoved", button: "left", buttons: 1 })
  // Evenly interpolated, ending exactly on the target.
  expect(moves[0].params.x).toBeCloseTo(10 + 110 / 12)
  expect(moves[0].params.y).toBeCloseTo(10 + 50 / 12)
  expect(moves[11].params).toMatchObject({ x: 120, y: 60 })
  expect(events[released].params).toMatchObject({ x: 120, y: 60, button: "left", buttons: 0 })
})

test("a scroll is one mouse wheel event at the centre of the box", () => {
  const events = inputEvents({ kind: "scroll", label: "x", dx: 5, dy: 300 }, { x: 0, y: 0, width: 100, height: 100 })
  expect(events).toEqual([
    { method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 50, y: 50, deltaX: 5, deltaY: 300 } },
  ])
})

test("a key is pressed and released, with the key code and text Chromium needs", () => {
  const enter = inputEvents({ kind: "key", label: "x", key: "Enter" }, { x: 0, y: 0, width: 1, height: 1 })
  expect(enter.map((e: any) => [e.method, e.params.type])).toEqual([
    ["Input.dispatchKeyEvent", "keyDown"],
    ["Input.dispatchKeyEvent", "keyUp"],
  ])
  expect(enter[0].params).toMatchObject({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" })
  const arrow = inputEvents({ kind: "key", label: "x", key: "ArrowLeft" }, { x: 0, y: 0, width: 1, height: 1 })
  expect(arrow[0].params).toMatchObject({ type: "rawKeyDown", key: "ArrowLeft", windowsVirtualKeyCode: 37 })
  expect(arrow[0].params.text).toBeUndefined()
})

test("a key combination holds its modifiers and releases them in reverse order", () => {
  const events = inputEvents({ kind: "key", label: "x", key: "Control+Shift+z" }, { x: 0, y: 0, width: 1, height: 1 })
  expect(events.map((e: any) => `${e.params.type}:${e.params.key}`)).toEqual([
    "rawKeyDown:Control",
    "rawKeyDown:Shift",
    "rawKeyDown:z",
    "keyUp:z",
    "keyUp:Shift",
    "keyUp:Control",
  ])
  // Ctrl+Shift+z must not type a "z".
  expect(events[2].params.text).toBeUndefined()
  expect(events[2].params.modifiers).toBe(2 | 8)
})

test("replaceTextEvents: select all, then one key per character in pieces of 40; a new line or a tab goes in as text", () => {
  const events = replaceTextEvents("a".repeat(41) + "\nb\t")
  expect(events[0]).toMatchObject({
    method: "Input.dispatchKeyEvent",
    params: { type: "rawKeyDown", key: "a", modifiers: 2, commands: ["selectAll"] },
    piece: true,
  })
  const downs = events.filter((event) => event.params.type === "keyDown")
  expect(downs.map((event) => event.params.text).join("")).toBe("a".repeat(41) + "b")
  expect(events.filter((event) => event.method === "Input.insertText").map((event) => event.params.text)).toEqual([
    "\n",
    "\t",
  ])
  // Every key down has its key up; a piece starts at the select-all and at the 41st character.
  expect(events.filter((event) => event.params.type === "keyUp")).toHaveLength(downs.length + 1)
  expect(events.filter((event) => event.piece)).toEqual([events[0], downs[40]])
  expect(releaseFor(events)).toEqual([])
})

test("typing inserts the text in chunks of 40 characters", () => {
  const text = "a".repeat(40) + "b".repeat(40) + "c".repeat(5)
  const events = inputEvents({ kind: "type", label: "x", text }, { x: 0, y: 0, width: 1, height: 1 })
  expect(events).toEqual([
    { method: "Input.insertText", params: { text: "a".repeat(40) } },
    { method: "Input.insertText", params: { text: "b".repeat(40) } },
    { method: "Input.insertText", params: { text: "ccccc" } },
  ])
})

test("set is one Runtime.callFunctionOn that sets the value and dispatches input and change", async () => {
  const events = inputEvents({ kind: "set", label: "x", value: "0.3" }, { x: 0, y: 0, width: 1, height: 1 })
  expect(events).toHaveLength(1)
  expect(events[0].method).toBe("Runtime.callFunctionOn")
  expect(events[0].params.arguments).toEqual([{ value: "0.3" }])
  const el = element("INPUT", { type: "range", value: "0" })
  await new Function("Event", `return (${events[0].params.functionDeclaration})`)(FakeEvent).call(el, "0.3")
  expect(el.value).toBe("0.3")
  expect(el.events).toEqual(["input", "change"])
})

test("releaseFor releases a pressed mouse button and a held key", () => {
  const box = { x: 0, y: 0, width: 20, height: 20 }
  const drag = inputEvents({ kind: "drag", label: "x" }, box, { x: 100, y: 0, width: 20, height: 20 })
  const pressedAt = drag.findIndex((e: any) => e.params.type === "mousePressed")
  const sentDrag = drag.slice(0, pressedAt + 4) // pressed and three moves, then cut off
  const combo = inputEvents({ kind: "key", label: "x", key: "Shift+a" }, box)
  const sentKeys = combo.slice(0, 2) // Shift and a down, neither released
  const release = releaseFor([...sentDrag, ...sentKeys])
  const last = sentDrag.at(-1)!.params
  expect(release).toContainEqual({
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseReleased", x: last.x, y: last.y, button: "left", buttons: 0, clickCount: 1 },
  })
  const ups = release.filter((e: any) => e.method === "Input.dispatchKeyEvent")
  expect(ups.map((e: any) => [e.params.type, e.params.key])).toEqual([
    ["keyUp", "a"],
    ["keyUp", "Shift"],
  ])
})

test("releaseFor releases nothing once every press was released", () => {
  const box = { x: 0, y: 0, width: 20, height: 20 }
  expect(releaseFor(inputEvents({ kind: "drag", label: "x" }, box, box))).toEqual([])
  expect(releaseFor(inputEvents({ kind: "key", label: "x", key: "Control+a" }, box))).toEqual([])
  expect(releaseFor(inputEvents({ kind: "type", label: "x", text: "hi" }, box))).toEqual([])
  expect(releaseFor([])).toEqual([])
})

test("scaleFor keeps the longest side at or under 2000 px", () => {
  expect(scaleFor(1280, 800)).toBe(1)
  expect(scaleFor(2000, 10)).toBe(1)
  expect(scaleFor(4000, 1000)).toBe(0.5)
  expect(scaleFor(1000, 8000)).toBe(0.25)
  for (const [w, h] of [
    [2560, 1600],
    [3000, 3000],
    [2001, 7],
    [7777, 3333],
  ]) {
    const s = scaleFor(w, h)
    expect(Math.max(w, h) * s).toBeLessThanOrEqual(2000)
    expect(Math.max(w, h) * s).toBeGreaterThan(1999)
  }
  expect(scaleFor(500, 300, 100)).toBeCloseTo(0.2)
})

test("describeElements reports tag, text, box and value, never a password's value", () => {
  const rect = { x: 1, y: 2, width: 3, height: 4 }
  const out = describeElements([
    { tagName: "INPUT", type: "password", value: "hunter2", textContent: "", rect },
    { tagName: "INPUT", type: "PassWord", value: "hunter2", textContent: "", rect },
    { tagName: "INPUT", type: "range", value: "0.3", textContent: "", rect },
    { tagName: "DIV", type: undefined, value: undefined, textContent: "  Peak\n  at day  40 ", rect },
    { tagName: "P", textContent: "x".repeat(900), rect },
  ])
  expect(out[0]).toEqual({ tag: "input", text: "", box: rect })
  expect(out[1]).toEqual({ tag: "input", text: "", box: rect })
  expect(out[2]).toEqual({ tag: "input", text: "", box: rect, value: "0.3" })
  expect(out[3]).toEqual({ tag: "div", text: "Peak at day 40", box: rect })
  expect(out[4].text).toHaveLength(500)
  expect(JSON.stringify(out)).not.toContain("hunter2")
})

test("describeElements is self-contained, so its source can run inside the page", () => {
  const copy = new Function(`return (${describeElements.toString()})`)()
  const input = [
    { tagName: "INPUT", type: "text", value: "v", textContent: "t", rect: { x: 0, y: 0, width: 1, height: 1 } },
  ]
  expect(copy(input)).toEqual(describeElements(input))
})

test("the executor is plain logic that bun can import", async () => {
  for (const name of ["cdp.mjs", "cdp-input.mjs", "cdp-page.mjs"]) {
    expect(await source(name)).not.toMatch(/from "electron"|require\("electron"\)/)
  }
})

// ---------------------------------------------------------------- the executor

test("inspect never returns the value of a password input", async () => {
  const h = harness({
    elements: {
      input: [
        element("INPUT", { type: "password", value: "hunter2" }),
        element("INPUT", { type: "text", value: "alice" }),
      ],
    },
  })
  const { result } = await h.execute(command("inspect", { selector: "input" }), signal())
  expect(JSON.stringify(result)).not.toContain("hunter2")
  expect(result.elements).toEqual([
    { tag: "input", text: "", box: { x: 10, y: 20, width: 100, height: 40 } },
    { tag: "input", text: "", box: { x: 10, y: 20, width: 100, height: 40 }, value: "alice" },
  ])
  // The DOM is read in an isolated world created on the main frame.
  const world = h.calls.find((c) => c.method === "Page.createIsolatedWorld")!
  expect(world.params.frameId).toBe("main-frame")
  const evaluate = h.calls.find(
    (c) => c.method === "Runtime.evaluate" && c.params.expression.includes("querySelectorAll"),
  )!
  expect(evaluate.params.contextId).toBe(ISOLATED)
})

test("inspect returns at most 50 elements, the page's own state, and console errors since the last inspect", async () => {
  const many = Array.from({ length: 70 }, (_, i) => element("LI", { textContent: `row ${i}` }))
  const h = harness({ elements: { li: many }, main: { visualState: async () => ({ t: 12, zoom: 2 }) } })
  // The debugger attaches lazily, on the first command.
  await h.execute(command("inspect"), signal())
  expect(h.dbg.attachVersion).toBe("1.3")
  expect(h.calls.slice(0, 2).map((c) => c.method)).toEqual(["Runtime.enable", "Page.enable"])

  for (let i = 0; i < 55; i++) {
    h.dbg.emit("Runtime.consoleAPICalled", { type: "error", args: [{ type: "string", value: `bad ${i}` }] })
  }
  h.dbg.emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value: "just a log" }] })
  h.dbg.emit("Runtime.exceptionThrown", {
    exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: " + "y".repeat(900) } },
  })
  const first = (await h.execute(command("inspect", { selector: "li" }), signal())).result
  expect(first.elements).toHaveLength(50)
  expect(first.elements[0]).toMatchObject({ tag: "li", text: "row 0" })
  expect(first.state).toEqual({ t: 12, zoom: 2 })
  expect(first.consoleErrors).toHaveLength(50)
  expect(first.consoleErrors[0]).toBe("bad 6")
  expect(first.consoleErrors).not.toContain("just a log")
  expect(first.consoleErrors.at(-1).startsWith("TypeError: y")).toBe(true)
  expect(first.consoleErrors.at(-1)).toHaveLength(500)
  // visualState runs in the page's own (main) world.
  const state = h.calls.find((c) => c.method === "Runtime.evaluate" && c.params.expression.includes("visualState"))!
  expect(state.params.contextId).toBeUndefined()
  expect(state.params).toMatchObject({ returnByValue: true, awaitPromise: true })

  const second = (await h.execute(command("inspect"), signal())).result
  expect(second).toEqual({ consoleErrors: [], state: { t: 12, zoom: 2 }, elements: [] })
})

test("inspect reports a null state when the page exposes no visualState", async () => {
  const h = harness()
  const { result } = await h.execute(command("inspect"), signal())
  expect(result.state).toBeNull()
})

test("a debugger that cannot attach because DevTools is open gives a clear error", async () => {
  const h = harness()
  h.dbg.attachError = new Error("Another debugger is already attached to this target")
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow(/DevTools/)
})

test("the debugger attaches again after it is detached", async () => {
  const h = harness()
  await h.execute(command("inspect"), signal())
  await h.execute(command("inspect"), signal())
  expect(h.dbg.attaches).toBe(1)
  h.dbg.fireDetach("target closed")
  await h.execute(command("inspect"), signal())
  expect(h.dbg.attaches).toBe(2)
  h.contents.emit("render-process-gone", {}, { reason: "crashed" })
  await h.execute(command("inspect"), signal())
  expect(h.dbg.attaches).toBe(3)
})

test("a command with no page open is refused", async () => {
  const h = harness()
  h.state.live = false
  await expect(h.execute(command("capture"), signal())).rejects.toThrow(/open one first/)
})

test("capture takes a PNG of the view, while the page is rendering, at most 2000 px on its longest side", async () => {
  const h = harness({ view: { innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 300, devicePixelRatio: 2 } })
  const out = await h.execute(command("capture"), signal())
  expect(out.images).toEqual([{ mime: "image/png", data: "aW1hZ2U=" }])
  const shot = h.calls.find((c) => c.method === "Page.captureScreenshot")!
  // The view as drawn: no clip, which would resize the page on screen while it draws.
  expect(shot.params).toEqual({ format: "png" })
  // 1280 CSS px at device pixel ratio 2 is 2560 px: scaled to 2000.
  expect(h.crops).toEqual([{ rect: { x: 0, y: 0, width: 2560, height: 1600 }, size: { width: 2000, height: 1250 } }])
  expect(h.renderingAtCapture).toEqual([1])
})

test("a page not on screen settles (frames, a resize debounce, frames) before it is captured; one on screen is captured at once", async () => {
  // Parking resizes the page from 0x0: a WebGL page redrawn on requestAnimationFrame is blank until then.
  const parked = harness()
  await parked.execute(command("capture"), signal())
  const shot = parked.log.indexOf("Page.captureScreenshot")
  // Two frames, the settle for a debounced resize handler (Mol*'s), two more frames.
  expect(parked.log.slice(0, shot).filter((entry) => entry === "raf" || entry.startsWith("sleep:"))).toEqual([
    "raf",
    "raf",
    `sleep:${PARKED_SETTLE_MS}`,
    "raf",
    "raf",
  ])
  expect(PARKED_SETTLE_MS).toBeGreaterThanOrEqual(150)

  const shown = harness()
  shown.state.attached = true
  await shown.execute(command("capture"), signal())
  expect(shown.log.slice(0, shown.log.indexOf("Page.captureScreenshot"))).not.toContain("raf")
})

test("an element reaching outside the viewport is captured by a clip in page coordinates", async () => {
  const tall = element("div", {}, { x: 40, y: 60, width: 300, height: 1200 })
  const h = harness({ elements: { "#tall": [tall] }, view: { scrollX: 5, scrollY: 100 } })
  await h.execute(command("capture", { selector: "#tall" }), signal())
  const shot = h.calls.find((c) => c.method === "Page.captureScreenshot")!
  expect(shot.params).toEqual({ format: "png", clip: { x: 45, y: 160, width: 300, height: 1200, scale: 1 } })
  expect(h.crops).toEqual([])
})

test("capture of a selector cuts the element's box from the view", async () => {
  const chart = element("svg", {}, { x: 40, y: 60, width: 300, height: 200 })
  const h = harness({ elements: { "#chart": [chart] }, view: { scrollX: 5, scrollY: 100 } })
  const out = await h.execute(command("capture", { selector: "#chart" }), signal())
  const shot = h.calls.find((c) => c.method === "Page.captureScreenshot")!
  expect(shot.params).toEqual({ format: "png" })
  // Cut from the view at the element's box in the viewport.
  expect(h.crops).toEqual([{ rect: { x: 40, y: 60, width: 300, height: 200 }, size: { width: 300, height: 200 } }])
  expect(chart.scrolled).toBe(1)
  expect(out.images![0].label).toBe("#chart")
  await expect(h.execute(command("capture", { selector: "#missing" }), signal())).rejects.toThrow(
    "No element matches #missing",
  )
})

test("act waits for a page the pane is revealing, then the cursor glides to the target before the 600 ms pause", async () => {
  const h = harness({ elements: { "#play": [element("BUTTON", { textContent: "Play" })] } })
  // Off screen when the act starts; the pane shows it during the reveal wait.
  h.state.onReady = () => (h.state.attached = true)
  h.state.glide = CURSOR_GLIDE_MS
  await h.execute(command("act", { selector: "#play", act: { kind: "click", label: "Press Play" } }), signal())
  const firstInput = h.log.findIndex((l) => l.startsWith("Input."))
  const order = ["ready", "cursor", `sleep:${CURSOR_GLIDE_MS}`, `sleep:${CURSOR_PAUSE_MS}`].map((step) =>
    h.log.indexOf(step),
  )
  expect(order.every((index) => index >= 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
  expect(order.at(-1)!).toBeLessThan(firstInput)
  expect(h.inputs()).toHaveLength(3)

  // A cursor already at the target does not glide: only the pause.
  const still = harness({ elements: { "#play": [element("BUTTON")] } })
  still.state.attached = true
  still.state.glide = 0
  await still.execute(command("act", { selector: "#play", act: { kind: "click", label: "Press Play" } }), signal())
  expect(still.log.filter((l) => l.startsWith("sleep:"))).toEqual([`sleep:${CURSOR_PAUSE_MS}`])
})

test("act shows the cursor and pauses 600 ms before the first input event, only when the page is on screen", async () => {
  const button = element("BUTTON", { textContent: "Play" })
  const on = harness({ elements: { "#play": [button] } })
  on.state.attached = true
  const out = await on.execute(
    command("act", { selector: "#play", act: { kind: "click", label: "Press Play" } }),
    signal(),
  )
  expect(out).toEqual({ result: { done: "click" } })
  expect(on.shown).toEqual([
    { label: "Press Play", box: { x: 10, y: 20, width: 100, height: 40 }, sessionID: "conv-1" },
  ])
  const firstInput = on.log.findIndex((l) => l.startsWith("Input."))
  expect(on.log.indexOf("cursor")).toBeLessThan(on.log.indexOf(`sleep:${CURSOR_PAUSE_MS}`))
  expect(on.log.indexOf(`sleep:${CURSOR_PAUSE_MS}`)).toBeLessThan(firstInput)
  expect(on.inputs().map((c) => c.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"])
  expect(on.inputs()[1].params).toMatchObject({ x: 60, y: 40 })

  const off = harness({ elements: { "#play": [element("BUTTON")] } })
  await off.execute(command("act", { selector: "#play", act: { kind: "click", label: "Press Play" } }), signal())
  expect(off.shown).toEqual([])
  expect(off.log).not.toContain(`sleep:${CURSOR_PAUSE_MS}`)
  expect(off.inputs()).toHaveLength(3)
})

test("a visual act aims at the first match it can use; with none it fails saying why, with no cursor or input", async () => {
  const empty = element("BUTTON", { id: "empty" }, { x: 0, y: 0, width: 0, height: 0 })
  const off = element("BUTTON", { id: "off", disabled: true })
  const hidden = element("BUTTON", { id: "gone" })
  const under = element("BUTTON", { id: "under" }, { x: 400, y: 400, width: 20, height: 20 })
  const veil = element("DIV", { className: "veil" })
  const ok = element("BUTTON", { id: "ok" }, { x: 200, y: 300, width: 80, height: 30 })
  const styles = new Map<any, any>([[hidden, { display: "none", visibility: "visible", opacity: "1" }]])
  const h = harness({
    elements: { ".go": [empty, off, hidden, under, ok], ".none": [empty, off, hidden, under] },
    view: {
      getComputedStyle: (el: any) => styles.get(el) ?? { display: "block", visibility: "visible", opacity: "1" },
    },
    document: { elementFromPoint: (x: number, y: number) => (x === 410 && y === 410 ? veil : ok) },
  })
  h.state.attached = true
  const out = await h.execute(command("act", { selector: ".go", act: { kind: "click", label: "Press Go" } }), signal())
  expect(out).toEqual({ result: { done: "click" } })
  expect(h.shown.map((s) => s.box)).toEqual([{ x: 200, y: 300, width: 80, height: 30 }])
  expect(h.inputs()[1].params).toMatchObject({ x: 240, y: 315 })

  const before = h.calls.length
  await expect(
    h.execute(command("act", { selector: ".none", act: { kind: "click", label: "Press Go" } }), signal()),
  ).rejects.toThrow(
    "Found 4 matches for .none, but none is visible/clickable (button: zero size; button: disabled; " +
      "button: hidden (display: none); button: covered by div). " +
      "Open what reveals it first, or pick another element.",
  )
  expect(h.calls.slice(before).some((c) => c.method.startsWith("Input."))).toBe(false)
  expect(h.shown).toHaveLength(1)
  expect(h.log.filter((l) => l === `sleep:${AIM_POLL_MS}`)).toHaveLength(AIM_WAIT_MS / AIM_POLL_MS)
})

test("a visual set takes a transparent native control (a styled slider's input), but not a hidden one", async () => {
  const slider = element("INPUT", { type: "range", value: "0" })
  const styles = { display: "block", visibility: "visible", opacity: "0" }
  const h = harness({ elements: { "#beta": [slider] }, view: { getComputedStyle: () => styles } })
  const out = await h.execute(command("act", { selector: "#beta", act: { kind: "set", value: "0.4" } }), signal())
  expect(out).toEqual({ result: { done: "set" } })
  expect(slider.value).toBe("0.4")
  // A click on it would land on whatever is drawn over it.
  await expect(h.execute(command("act", { selector: "#beta", act: { kind: "click" } }), signal())).rejects.toThrow(
    "(input: transparent (opacity: 0))",
  )
  styles.display = "none"
  await expect(
    h.execute(command("act", { selector: "#beta", act: { kind: "set", value: "0.9" } }), signal()),
  ).rejects.toThrow("(input: hidden (display: none))")
  expect(slider.value).toBe("0.4")
})

test("a visual click is checked again after the cursor's pause: a cover that came up meanwhile takes no click", async () => {
  const button = element("BUTTON", { id: "go" }, { x: 200, y: 300, width: 80, height: 30 })
  const wall = element("DIV", { id: "wall" })
  let covered = false
  let onSleep = (ms: number) => void (ms === CURSOR_PAUSE_MS && (covered = true))
  const h = harness({
    elements: { "#go": [button] },
    document: { elementFromPoint: () => (covered ? wall : button) },
    onSleep: (ms) => onSleep(ms),
  })
  h.state.attached = true
  await expect(h.execute(command("act", { selector: "#go", act: { kind: "click" } }), signal())).rejects.toThrow(
    "Found 1 match for #go, but none is visible/clickable (button: covered by div)",
  )
  expect(h.inputs()).toEqual([])

  // Covered only for a moment: aimed again, then clicked.
  covered = false
  let pauses = 0
  onSleep = (ms) => {
    if (ms === CURSOR_PAUSE_MS) covered = ++pauses === 1
    if (ms === AIM_POLL_MS) covered = false
  }
  const out = await h.execute(command("act", { selector: "#go", act: { kind: "click" } }), signal())
  expect(out).toEqual({ result: { done: "click" } })
  expect(h.inputs().map((c) => c.params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"])
})

test("a visual set writes into the match it aimed at, not the first one", async () => {
  const hidden = element("INPUT", { id: "a", type: "range", value: "0" }, { x: 0, y: 0, width: 0, height: 0 })
  const shown = element("INPUT", { id: "b", type: "range", value: "0" })
  const h = harness({ elements: { ".beta": [hidden, shown] } })
  await h.execute(command("act", { selector: ".beta", act: { kind: "set", value: "0.7" } }), signal())
  expect(hidden.value).toBe("0")
  expect(shown.value).toBe("0.7")
})

test("a visual act takes one target; a set on an element the page replaced during the pause sets nothing", async () => {
  const field = element("INPUT", { type: "range", value: "0", isConnected: true })
  const h = harness({
    elements: { "#beta": [field] },
    onSleep: (ms) => void (ms === CURSOR_PAUSE_MS && (field.isConnected = false)),
  })
  await expect(
    h.execute(command("act", { selector: "#beta", point: { x: 5, y: 5 }, act: { kind: "click" } }), signal()),
  ).rejects.toThrow("act takes `selector` or `point`, not both")
  h.state.attached = true
  await expect(
    h.execute(command("act", { selector: "#beta", act: { kind: "set", value: "0.4" } }), signal()),
  ).rejects.toThrow("left the page before its value was set")
  expect(field.value).toBe("0")
  expect(h.inputs()).toEqual([])
})

test("a visual type sends no keys when the focus does not land in the field", async () => {
  const field = element("INPUT", { type: "text", value: "" })
  field.focus = () => void field.focused++
  const h = harness({ elements: { "#name": [field] } })
  await expect(
    h.execute(command("act", { selector: "#name", act: { kind: "type", label: "x", text: "SIR" } }), signal()),
  ).rejects.toThrow("The focus did not go into #name (the page kept it elsewhere), so nothing was typed.")
  expect(field.focused).toBe(1)
  expect(h.inputs()).toEqual([])
})

test("a visual type into a password field is refused before the focus, with the web's guidance", async () => {
  const field = element("INPUT", { type: "password", value: "" })
  field.focus = () => void field.focused++
  const h = harness({ elements: { "#pw": [field] } })
  await expect(
    h.execute(command("act", { selector: "#pw", act: { kind: "type", label: "x", text: "SIR" } }), signal()),
  ).rejects.toThrow(PASSWORD_COPY)
  expect(field.focused ?? 0).toBe(0)
  expect(h.inputs()).toEqual([])
})

test("act at a point targets a 1x1 box centred on the point", async () => {
  const h = harness()
  h.state.attached = true
  await h.execute(
    command("act", { point: { x: 200, y: 150 }, act: { kind: "click", label: "Click the peak" } }),
    signal(),
  )
  expect(h.shown[0].box).toEqual({ x: 199.5, y: 149.5, width: 1, height: 1 })
  expect(h.inputs()[1].params).toMatchObject({ x: 200, y: 150 })
})

test("act drag goes from the source to the target box", async () => {
  const h = harness({
    elements: {
      "#knob": [element("DIV", {}, { x: 0, y: 0, width: 20, height: 20 })],
      "#end": [element("DIV", {}, { x: 100, y: 0, width: 20, height: 20 })],
    },
  })
  await h.execute(
    command("act", { selector: "#knob", act: { kind: "drag", label: "Drag", to: { selector: "#end" } } }),
    signal(),
  )
  const inputs = h.inputs()
  expect(inputs.find((c) => c.params.type === "mousePressed")!.params).toMatchObject({ x: 10, y: 10 })
  expect(inputs.at(-1)!.params).toMatchObject({ type: "mouseReleased", x: 110, y: 10 })
})

test("act set writes the value into the element it aimed at, in the isolated world", async () => {
  const slider = element("INPUT", { type: "range", value: "0" })
  const h = harness({ elements: { "#beta": [slider] } })
  await h.execute(
    command("act", { selector: "#beta", act: { kind: "set", label: "Set beta", value: "0.4" } }),
    signal(),
  )
  expect(slider.value).toBe("0.4")
  expect(slider.events).toEqual(["input", "change"])
  // The aim and the write run in the isolated world, on the element the aim kept there.
  const evaluated = h.calls.filter((c) => c.method === "Runtime.evaluate")
  const write = evaluated.find((c) => c.params.expression.includes('"set"'))!
  expect(write.params.contextId).toBe(ISOLATED)
  expect(evaluated.every((c) => c.params.contextId === ISOLATED)).toBe(true)
})

test("element handles live in an object group per command, released when the command ends", async () => {
  const slider = element("INPUT", { type: "range", value: "0" })
  const h = harness({ elements: { "#beta": [slider] } })
  await h.execute(command("frames", { positions: [0.4], selector: "#beta" }), signal())
  const handle = h.calls.find((c) => c.method === "Runtime.evaluate" && c.params.returnByValue === false)!
  const group = handle.params.objectGroup
  expect(typeof group).toBe("string")
  const released = h.calls.filter((c) => c.method === "Runtime.releaseObjectGroup")
  expect(released.map((c) => c.params)).toEqual([{ objectGroup: group }])
  expect(h.calls.indexOf(released[0])).toBe(h.calls.length - 1)

  // A second command uses a fresh group, and a command that fails still releases its group.
  const failing = harness({ elements: { "#beta": [element("INPUT", { type: "range", value: "0" })] } })
  await failing.execute(command("frames", { positions: [0.1], selector: "#beta" }), signal())
  const send = failing.dbg.sendCommand
  failing.dbg.sendCommand = async (method: string, params: any) => {
    if (method === "Page.captureScreenshot") throw new Error("Target closed")
    return send(method, params)
  }
  await expect(failing.execute(command("frames", { positions: [0.2], selector: "#beta" }), signal())).rejects.toThrow(
    "Target closed",
  )
  const groups = failing.calls
    .filter((c) => c.method === "Runtime.evaluate" && c.params.returnByValue === false)
    .map((c) => c.params.objectGroup)
  expect(new Set(groups).size).toBe(2)
  expect(
    failing.calls.filter((c) => c.method === "Runtime.releaseObjectGroup").map((c) => c.params.objectGroup),
  ).toEqual(groups)

  // A command that made no handles releases nothing, an act included (it keeps its element in the world).
  const plain = harness({ elements: { "#beta": [element("INPUT", { type: "range", value: "0" })] } })
  await plain.execute(command("inspect"), signal())
  await plain.execute(command("act", { selector: "#beta", act: { kind: "set", value: "0.5" } }), signal())
  expect(plain.calls.some((c) => c.method === "Runtime.releaseObjectGroup")).toBe(false)
})

test("act type focuses the selected element first, and a capture is returned when asked", async () => {
  const field = element("INPUT", { type: "text", value: "" })
  const h = harness({ elements: { "#name": [field] } })
  const out = await h.execute(
    command("act", { selector: "#name", act: { kind: "type", label: "Type a name", text: "SIR", capture: true } }),
    signal(),
  )
  expect(field.focused).toBe(1)
  expect(h.inputs()).toEqual([{ method: "Input.insertText", params: { text: "SIR" } }])
  expect(out.result).toEqual({ done: "type" })
  expect(out.images).toEqual([{ mime: "image/png", data: "aW1hZ2U=" }])
  expect(h.renderingAtCapture).toEqual([1])
})

test("frames uses visualTime.set when the page exposes it, otherwise the scrubber selector", async () => {
  const times: number[] = []
  const timed = harness({ main: { visualTime: { set: async (t: number) => void times.push(t) } } })
  timed.state.attached = true
  const out = await timed.execute(command("frames", { positions: [0, 2.5, 10] }), signal())
  expect(times).toEqual([0, 2.5, 10])
  expect(out.images!.map((i: any) => i.label)).toEqual(["t=0", "t=2.5", "t=10"])
  expect(timed.renderingAtCapture).toEqual([1, 1, 1])
  // Each capture waits for two animation frames after the time is set, in the
  // isolated world: the page's own requestAnimationFrame (which never fires here) is not used.
  expect(timed.log.filter((l) => l === "raf")).toHaveLength(6)
  const firstShot = timed.log.indexOf("Page.captureScreenshot")
  expect(timed.log.slice(0, firstShot).filter((l) => l === "raf")).toHaveLength(2)
  expect(timed.log).not.toContain("main-raf")
  const waits = timed.calls.filter(
    (c) => c.method === "Runtime.evaluate" && c.params.expression.includes("requestAnimationFrame"),
  )
  expect(waits).toHaveLength(3)
  for (const w of waits) expect(w.params.contextId).toBe(ISOLATED)
  // Setting the page's own clock moves nothing on screen: no cursor.
  expect(timed.shown).toEqual([])

  const slider = element("INPUT", { type: "range", value: "0" })
  const scrubbed = harness({ elements: { "#t": [slider] } })
  scrubbed.state.attached = true
  const out2 = await scrubbed.execute(command("frames", { positions: [1, 2], selector: "#t" }), signal())
  expect(out2.images!.map((i: any) => i.label)).toEqual(["t=1", "t=2"])
  const sets = scrubbed.calls.filter((c) => c.method === "Runtime.callFunctionOn")
  expect(sets.map((c) => c.params.arguments)).toEqual([[{ value: "1" }], [{ value: "2" }]])
  expect(slider.value).toBe("2")
  // A scrubber that moves is shown by the cursor first, like act.
  expect(scrubbed.shown.map((s) => s.label)).toEqual(["t=1", "t=2"])
  expect(scrubbed.log.indexOf(`sleep:${CURSOR_PAUSE_MS}`)).toBeLessThan(scrubbed.log.indexOf("Runtime.callFunctionOn"))

  const neither = harness()
  await expect(neither.execute(command("frames", { positions: [1] }), signal())).rejects.toThrow(
    "This page has no time control: expose window.visualTime or pass the scrubber selector",
  )
})

test("frames still captures when animation frames never fire, after waiting about a second", async () => {
  const h = harness({ noFrames: true, timeoutMs: 5_000, main: { visualTime: { set: async () => {} } } })
  const started = Date.now()
  const out = await h.execute(command("frames", { positions: [3] }), signal())
  const elapsed = Date.now() - started
  expect(out.images!.map((i: any) => i.label)).toEqual(["t=3"])
  expect(elapsed).toBeGreaterThanOrEqual(900)
  expect(elapsed).toBeLessThan(3_000)
  expect(h.log).not.toContain("crash")
})

test("frames takes at most 8 positions", async () => {
  const h = harness({ main: { visualTime: { set: async () => {} } } })
  await expect(h.execute(command("frames", { positions: [1, 2, 3, 4, 5, 6, 7, 8, 9] }), signal())).rejects.toThrow(/8/)
})

test("a command that never resolves times out, releases input and reports a reload", async () => {
  // The renderer stops answering after the button goes down (Review Focus 1).
  let pressed = false
  const h = harness({
    elements: { "#knob": [element("DIV")], "#end": [element("DIV")] },
    hang: (method, params) => {
      if (method !== "Input.dispatchMouseEvent") return false
      if (params.type === "mousePressed") pressed = true
      return pressed && params.type === "mouseMoved"
    },
  })
  const started = Date.now()
  await expect(
    h.execute(
      command("act", { selector: "#knob", act: { kind: "drag", label: "Drag", to: { selector: "#end" } } }),
      signal(),
    ),
  ).rejects.toThrow("The page stopped responding and was reloaded.")
  expect(Date.now() - started).toBeLessThan(2_000)
  const types = h.inputs().map((c) => c.params.type)
  // Only the first move went out before the hang; then the release.
  expect(types).toEqual(["mouseMoved", "mousePressed", "mouseMoved", "mouseReleased"])
  expect(h.log.indexOf("Input.dispatchMouseEvent:mouseReleased")).toBeLessThan(h.log.indexOf("crash"))
  await expectRecovered(h.log)
  // Nothing more is sent by the abandoned command.
  await new Promise((r) => setTimeout(r, 50))
  expect(h.inputs()).toHaveLength(4)

  // The next command runs, on a debugger attached afresh.
  pressed = false
  const { result } = await h.execute(command("inspect"), signal())
  expect(result.consoleErrors).toEqual([])
  expect(h.dbg.attaches).toBe(2)
})

/** Crash, then the renderer gone, then the page loaded again from its URL: never reload(). */
async function expectRecovered(log: string[]) {
  for (let i = 0; i < 100 && !log.includes("reloaded"); i++) await new Promise((r) => setTimeout(r, 10))
  const crash = log.indexOf("crash")
  expect(crash).toBeGreaterThan(-1)
  expect(log.indexOf("gone")).toBeGreaterThan(crash)
  expect(log.indexOf(`loadURL:${PAGE_URL}`)).toBeGreaterThan(log.indexOf("gone"))
  expect(log).toContain("reloaded")
  expect(log).not.toContain("reload")
}

test("a hung page is loaded again only once its renderer is gone, and keeps rendering until it has", async () => {
  const h = harness({ hang: (method) => method === "Runtime.evaluate", reloadMs: 150 })
  const started = Date.now()
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  // The hung command does not wait for the reload.
  expect(Date.now() - started).toBeLessThan(400)
  expect(h.log).not.toContain("reloaded")
  for (let i = 0; i < 50 && !h.log.some((line) => line.startsWith("loadURL:")); i++)
    await new Promise((r) => setTimeout(r, 10))
  expect(h.state.rendering).toBe(1)
  await expectRecovered(h.log)
  await new Promise((r) => setTimeout(r, 10))
  expect(h.state.rendering).toBe(0)
})

test("the next command waits for the reload, then attaches afresh", async () => {
  let hung = true
  const h = harness({ hang: (method) => hung && method === "Runtime.evaluate", reloadMs: 150 })
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  hung = false
  const attachesBefore = h.dbg.attaches
  const next = h.execute(command("inspect"), signal())
  await next
  expect(h.log.indexOf("reloaded")).toBeGreaterThan(-1)
  expect(h.log.lastIndexOf("Runtime.enable")).toBeGreaterThan(h.log.indexOf("reloaded"))
  expect(h.dbg.attaches).toBe(attachesBefore + 1)
})

test("a renderer still there 2 s after the crash is killed by its process id, then loaded again", async () => {
  const h = harness({ hang: (method) => method === "Runtime.evaluate", neverGone: true, killWorks: true })
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  await new Promise((r) => setTimeout(r, 1_800))
  expect(h.log).not.toContain(`kill:${RENDERER_PID}`)
  for (let i = 0; i < 100 && !h.log.includes("reloaded"); i++) await new Promise((r) => setTimeout(r, 10))
  const kill = h.log.indexOf(`kill:${RENDERER_PID}`)
  expect(kill).toBeGreaterThan(h.log.indexOf("crash"))
  expect(h.log.indexOf("gone")).toBeGreaterThan(kill)
  await expectRecovered(h.log)
})

test("a page destroyed, or whose renderer changed, after the crash is not killed", async () => {
  for (const change of ["destroyed", "pid"] as const) {
    const h = harness({ hang: (method) => method === "Runtime.evaluate", neverGone: true, killWorks: true })
    await expect(h.execute(command("inspect"), signal())).rejects.toThrow(
      "The page stopped responding and was reloaded.",
    )
    if (change === "destroyed") h.contents.destroyed = true
    else h.contents.getOSProcessId = () => RENDERER_PID + 1
    await new Promise((r) => setTimeout(r, 2_200))
    expect(h.log.some((line) => line.startsWith("kill:"))).toBe(false)
  }
})

test("a renderer that is gone after the crash is not killed", async () => {
  const h = harness({ hang: (method) => method === "Runtime.evaluate" })
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  await expectRecovered(h.log)
  await new Promise((r) => setTimeout(r, 2_100))
  expect(h.log.some((line) => line.startsWith("kill:"))).toBe(false)
})

test("a renderer that is never gone, even killed, is still loaded again after 5 s", async () => {
  const h = harness({ hang: (method) => method === "Runtime.evaluate", neverGone: true })
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  await new Promise((r) => setTimeout(r, 4_800))
  expect(h.log.some((line) => line.startsWith("loadURL:"))).toBe(false)
  for (let i = 0; i < 100 && !h.log.includes("reloaded"); i++) await new Promise((r) => setTimeout(r, 10))
  expect(h.log).toContain(`loadURL:${PAGE_URL}`)
  expect(h.log).not.toContain("reload")
  // It waits out the real 5 s gone timer: more than bun's default per-test timeout.
}, 15_000)

test("a hang inside a capture ends the capture so the page stops rendering", async () => {
  const h = harness({ hang: (method) => method === "Page.captureScreenshot" })
  await expect(h.execute(command("capture"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  await new Promise((r) => setTimeout(r, 10))
  expect(h.state.rendering).toBe(0)
})

test("a page that was destroyed is not crashed or reloaded on timeout", async () => {
  const h = harness({ hang: (method) => method === "Runtime.evaluate" })
  h.contents.destroyed = true
  await expect(h.execute(command("inspect"), signal())).rejects.toThrow("The page stopped responding and was reloaded.")
  expect(h.log).not.toContain("crash")
  expect(h.log).not.toContain("reload")
})

test("an abort mid-drag releases the button and rejects as cancelled, without a reload", async () => {
  const controller = new AbortController()
  let moves = 0
  const h = harness({
    elements: { "#knob": [element("DIV")], "#end": [element("DIV")] },
    hang: (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && ++moves === 3) {
        queueMicrotask(() => controller.abort())
        return true
      }
      return false
    },
  })
  await expect(
    h.execute(
      command("act", { selector: "#knob", act: { kind: "drag", label: "Drag", to: { selector: "#end" } } }),
      controller.signal,
    ),
  ).rejects.toThrow("cancelled")
  expect(h.inputs().at(-1)!.params).toMatchObject({ type: "mouseReleased", buttons: 0 })
  expect(h.log).not.toContain("crash")
  expect(h.log).not.toContain("reload")
})

test("a command whose signal is already aborted sends nothing", async () => {
  const controller = new AbortController()
  controller.abort()
  const h = harness()
  await expect(
    h.execute(command("act", { point: { x: 1, y: 1 }, act: { kind: "click", label: "x" } }), controller.signal),
  ).rejects.toThrow("cancelled")
  expect(h.inputs()).toEqual([])
})

test("an act that fails part way still releases what it pressed", async () => {
  const h = harness({ elements: { "#knob": [element("DIV")], "#end": [element("DIV")] } })
  const send = h.dbg.sendCommand
  let moves = 0
  h.dbg.sendCommand = async (method: string, params: any) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && ++moves === 4) {
      await send(method, params)
      throw new Error("Target closed")
    }
    return send(method, params)
  }
  await expect(
    h.execute(
      command("act", { selector: "#knob", act: { kind: "drag", label: "Drag", to: { selector: "#end" } } }),
      signal(),
    ),
  ).rejects.toThrow("Target closed")
  expect(h.inputs().at(-1)!.params).toMatchObject({ type: "mouseReleased", buttons: 0 })
})

// ---------------------------------------------------------------- open

let tmp: string
beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "openscience-visual-cdp-")))
  await fs.mkdir(path.join(tmp, "project", "visuals", "My plot"), { recursive: true })
  await fs.writeFile(path.join(tmp, "project", "visuals", "My plot", "β sweep.html"), "<title>x</title>")
  await fs.writeFile(path.join(tmp, "project", "visuals", "notes.txt"), "x")
  await fs.mkdir(path.join(tmp, "project", "visuals", "folder.html"))
  await fs.writeFile(path.join(tmp, "outside.html"), "<title>out</title>")
  await fs.symlink(path.join(tmp, "outside.html"), path.join(tmp, "project", "visuals", "link.html"))
  await fs.symlink(
    path.join(tmp, "project", "visuals", "My plot", "β sweep.html"),
    path.join(tmp, "project", "visuals", "alias.html"),
  )
})
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

test("open loads the file, records it as the open tab and reports the console errors since load", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  // Errors from the page shown before are not reported for the new one.
  await h.execute(command("inspect", {}, project), signal())
  h.dbg.emit("Runtime.exceptionThrown", { exceptionDetails: { text: "old error" } })
  const { result } = await h.execute(command("open", { file }, project), signal())
  expect(h.ensured).toEqual([["conv-1", project]])
  expect(h.loads).toEqual([["conv-1", file]])
  expect(h.files).toEqual([["conv-1", file]])
  expect(result).toEqual({ title: "SIR model", file, consoleErrors: [] })
})

test("inspect names the file the conversation has open", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await h.execute(command("open", { file }, project), signal())
  const { result } = await h.execute(command("inspect", {}, project), signal())
  expect(result.file).toBe(file)
})

test("open reports errors the page logged while it loaded", async () => {
  // An error raised while the page loads.
  const h = harness({
    onLoad: () =>
      h.dbg.emit("Runtime.consoleAPICalled", {
        type: "error",
        args: [{ type: "string", value: "data.csv not found" }],
      }),
  })
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  const { result } = await h.execute(command("open", { file }, project), signal())
  expect(result.consoleErrors).toEqual(["data.csv not found"])
})

test("open loads a symlink inside the project by its real path but records the given path", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const alias = path.join(project, "visuals", "alias.html")
  await h.execute(command("open", { file: alias }, project), signal())
  expect(h.loads).toEqual([["conv-1", path.join(project, "visuals", "My plot", "β sweep.html")]])
  expect(h.files).toEqual([["conv-1", alias]])
})

test("open does not wait for the debugger before loading a page that never navigated", async () => {
  const h = harness({ enableWaitsForLoad: true })
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  const { result } = await h.execute(command("open", { file }, project), signal())
  expect(result.title).toBe("SIR model")
  expect(h.log.indexOf("Runtime.enable")).toBeLessThan(h.log.indexOf("load"))
  expect(h.log).not.toContain("crash")
  await h.execute(command("inspect", {}, project), signal())
  expect(h.dbg.attaches).toBe(1)
})

test("a load that runs out its 30 s crashes and reloads the page", async () => {
  // The load's own timeout fires after the plain action timeout: open waits for it (Review Focus 1).
  const h = harness({
    loadFails: {
      afterMs: 250,
      message: "The page did not finish loading within 30 seconds",
      code: "VISUAL_LOAD_TIMEOUT",
    },
  })
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await expect(h.execute(command("open", { file }, project), signal())).rejects.toThrow(
    "The page stopped responding and was reloaded.",
  )
  // Crashed and reloaded only after the load's timer stopped the load, so nothing stops the reload.
  expect(h.log).toContain("load-timeout")
  expect(h.log.indexOf("crash")).toBeGreaterThan(h.log.indexOf("load-timeout"))
  await expectRecovered(h.log)
  expect(h.files).toEqual([])
})

test("a load timeout is recognised by its code, not by how long the load took", async () => {
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  const quick = harness({ loadFails: { afterMs: 0, message: "timed out", code: "VISUAL_LOAD_TIMEOUT" } })
  await expect(quick.execute(command("open", { file }, project), signal())).rejects.toThrow(
    "The page stopped responding and was reloaded.",
  )
  expect(quick.log).toContain("crash")
  const slow = harness({ loadFails: { afterMs: 250, message: "ERR_ABORTED after a while" } })
  await expect(slow.execute(command("open", { file }, project), signal())).rejects.toThrow("ERR_ABORTED")
  expect(slow.log).not.toContain("crash")
})

test("reopening an evicted page waits for its load's own timeout before crashing and reloading", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await h.execute(command("open", { file }, project), signal())
  h.state.live = false
  h.failLoads({
    afterMs: 250,
    message: "The page did not finish loading within 30 seconds",
    code: "VISUAL_LOAD_TIMEOUT",
  })
  await expect(h.execute(command("capture", {}, project), signal())).rejects.toThrow(
    "The page stopped responding and was reloaded.",
  )
  expect(h.log).toContain("load-timeout")
  expect(h.log.indexOf("crash")).toBeGreaterThan(h.log.indexOf("load-timeout"))
  await expectRecovered(h.log)
})

test("after a reopen, a hang in the command itself times out on the action timeout, not the load's", async () => {
  const h = harness({ hang: (method) => method === "Page.captureScreenshot" })
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await h.execute(command("open", { file }, project), signal())
  h.state.live = false
  const started = Date.now()
  await expect(h.execute(command("capture", {}, project), signal())).rejects.toThrow(
    "The page stopped responding and was reloaded.",
  )
  expect(h.loads).toHaveLength(2)
  expect(Date.now() - started).toBeLessThan(1_500)
})

test("a load that fails quickly is reported as it is, without a reload", async () => {
  const h = harness({ loadFails: { afterMs: 0, message: "ERR_FAILED (-2) loading 'openscience-visual://x/y.html'" } })
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await expect(h.execute(command("open", { file }, project), signal())).rejects.toThrow("ERR_FAILED")
  expect(h.log).not.toContain("crash")
  expect(h.files).toEqual([])
})

test("open re-checks the file and never trusts the backend", async () => {
  const project = path.join(tmp, "project")
  const cases: [any, RegExp][] = [
    [undefined, /absolute/],
    ["visuals/My plot/β sweep.html", /absolute/],
    [path.join(project, "visuals", "notes.txt"), /\.html/],
    [path.join(tmp, "outside.html"), /inside the project/],
    [path.join(project, "visuals", "link.html"), /inside the project/],
    [path.join(project, "visuals", "missing.html"), /does not exist/],
    [path.join(project, "visuals", "folder.html"), /not a file/],
  ]
  for (const [file, message] of cases) {
    const h = harness()
    await expect(h.execute(command("open", { file }, project), signal())).rejects.toThrow(message)
    expect(h.ensured).toEqual([])
    expect(h.loads).toEqual([])
    expect(h.files).toEqual([])
  }
})

test("a page destroyed while idle is reopened from its file on demand", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await h.execute(command("open", { file }, project), signal())
  h.state.live = false
  await h.execute(command("capture", {}, project), signal())
  expect(h.loads).toHaveLength(2)
  expect(h.calls.some((c) => c.method === "Page.captureScreenshot")).toBe(true)
})

// ---------------------------------------------------------------- record, figure, export

let figProject: string
let figFile: string
beforeAll(async () => {
  figProject = path.join(tmp, "fig-project")
  figFile = path.join(figProject, "visuals", "sweep", "index.html")
  await fs.mkdir(path.dirname(figFile), { recursive: true })
  await fs.writeFile(figFile, "<title>sweep</title>")
})

/** A page in paper mode: its document, one SVG, and a state it can restore. */
function paperPage(options: { svg?: boolean; paperHook?: boolean } = {}) {
  const restored: any[] = []
  const entered: any[] = []
  const svg = {
    tagName: "svg",
    parentElement: null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 600, height: 300, bottom: 300 }),
  }
  const visualState: any = () => ({ beta: 0.3, step: 7 })
  visualState.restore = (state: any) => {
    restored.push(state)
  }
  const main: Record<string, any> = { visualState }
  if (options.paperHook) main.visualPaper = { enter: (input: any) => void entered.push(input) }
  return {
    restored,
    entered,
    options: {
      main,
      elements: (options.svg === false ? {} : { svg: [svg] }) as Record<string, any[]>,
      document: {
        documentElement: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 692, height: 400, bottom: 400 }) },
        body: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 692, height: 380, bottom: 380 }) },
      },
      view: {
        scrollTo() {},
        getComputedStyle: () => ({ display: "block", visibility: "visible" }),
        XMLSerializer: class {
          serializeToString() {
            return '<svg xmlns="http://www.w3.org/2000/svg"><text>β</text></svg>'
          }
        },
      },
    },
  }
}

const figure = (name: string, formats: string[], extra: Record<string, any> = {}) =>
  command("figure", { file: figFile, figure: { name, width_mm: 90, formats, dpi: 300, ...extra } }, figProject)

const printed = (h: any, delayMs = 0) => {
  const pdfs: any[] = []
  h.contents.printToPDF = async (options: any) => {
    h.log.push("printToPDF")
    pdfs.push(options)
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
    return Buffer.from("%PDF-1.7 fake")
  }
  return pdfs
}

test("figure freezes the state, renders in paper mode, writes every format and its state, and restores the page", async () => {
  const page = paperPage()
  const h = harness(page.options)
  const pdfs = printed(h)
  const { result, images } = await h.execute(figure("fig-a", ["pdf", "png", "svg"]), signal())
  const dir = path.join(figProject, "figures")
  expect(result.files).toEqual(["figures/fig-a.pdf", "figures/fig-a.png", "figures/fig-a.svg"])
  expect(result.state).toBe("figures/fig-a.state.json")
  expect(await fs.readFile(path.join(dir, "fig-a.pdf"), "utf8")).toBe("%PDF-1.7 fake")
  expect(await fs.readFile(path.join(dir, "fig-a.png"))).toEqual(Buffer.from("image"))
  expect(await fs.readFile(path.join(dir, "fig-a.svg"), "utf8")).toContain("<text>β</text>")
  const saved = JSON.parse(await fs.readFile(path.join(dir, "fig-a.state.json"), "utf8"))
  expect(saved).toMatchObject({
    visual: "visuals/sweep/index.html",
    state: { beta: 0.3, step: 7 },
    width_mm: 90,
    dpi: 300,
    formats: ["pdf", "png", "svg"],
  })
  expect(Number.isNaN(Date.parse(saved.created))).toBe(false)
  // Paper mode: the same page with paper=1 and the width, given back its state.
  const paper = `loadURL:${PAGE_URL}?paper=1&width_mm=90`
  expect(h.log).toContain(paper)
  expect(page.restored[0]).toEqual({ beta: 0.3, step: 7 })
  // The PDF is one page the width of the figure and the height of its content.
  expect(pdfs[0]).toMatchObject({ printBackground: true, pageRanges: "1" })
  expect(pdfs[0].pageSize.width).toBeCloseTo(90 / 25.4, 6)
  expect(pdfs[0].pageSize.height).toBeCloseTo(401 / 96, 6)
  // The PNG: laid out at the paper width, captured beyond the viewport at dpi / 96.
  const metrics = h.calls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").map((c) => c.params)
  expect(metrics[0]).toMatchObject({ width: 341, deviceScaleFactor: 1, mobile: false })
  const raster = metrics.find((m) => m.deviceScaleFactor !== 1)
  expect(raster.width).toBe(341)
  expect(raster.deviceScaleFactor).toBeCloseTo(300 / 96, 1)
  const shots = h.calls.filter((c) => c.method === "Page.captureScreenshot").map((c) => c.params)
  expect(shots[0]).toMatchObject({ format: "png", captureBeyondViewport: true })
  expect(Math.round(shots[0].clip.width * raster.deviceScaleFactor)).toBe(Math.round((90 / 25.4) * 300))
  // One preview for the model, at most 2000 px on its longest side.
  expect(images).toHaveLength(1)
  const preview = shots.at(-1)
  expect(preview.clip.width * preview.clip.scale * raster.deviceScaleFactor).toBeLessThanOrEqual(2000)
  // Restored afterwards: no override, the normal page, the state given back.
  const after = h.log.slice(h.log.lastIndexOf(paper))
  expect(after).toContain("Emulation.clearDeviceMetricsOverride")
  expect(after).toContain(`loadURL:${PAGE_URL}`)
  expect(page.restored).toHaveLength(2)
  expect(page.restored[1]).toEqual({ beta: 0.3, step: 7 })
})

test("figure uses the page's own paper hook when it has one, and still reloads the normal page after", async () => {
  const page = paperPage({ paperHook: true })
  const h = harness(page.options)
  printed(h)
  await h.execute(figure("fig-hook", ["pdf"]), signal())
  expect(page.entered).toEqual([{ widthMm: 90, state: { beta: 0.3, step: 7 } }])
  expect(h.log.some((line) => line.includes("paper=1"))).toBe(false)
  expect(h.log).toContain(`loadURL:${PAGE_URL}`)
  expect(page.restored).toEqual([{ beta: 0.3, step: 7 }])
})

test("a figure that fails still restores the page, and writes nothing", async () => {
  const page = paperPage()
  const h = harness(page.options)
  h.contents.printToPDF = async () => {
    throw new Error("printing failed")
  }
  await expect(h.execute(figure("fig-fail", ["pdf"]), signal())).rejects.toThrow("printing failed")
  expect(h.log).toContain("Emulation.clearDeviceMetricsOverride")
  const loads = h.log.filter((line) => line.startsWith("loadURL:"))
  expect(loads.at(-1)).toBe(`loadURL:${PAGE_URL}`)
  expect(page.restored.at(-1)).toEqual({ beta: 0.3, step: 7 })
  await expect(fs.access(path.join(figProject, "figures", "fig-fail.state.json"))).rejects.toThrow()
})

test("a visual without an SVG fails only that format, with a clear message", async () => {
  const page = paperPage({ svg: false })
  const h = harness(page.options)
  printed(h)
  const { result } = await h.execute(figure("fig-nosvg", ["pdf", "svg"]), signal())
  expect(result.files).toEqual(["figures/fig-nosvg.pdf"])
  expect(result.errors).toEqual({ svg: "This visual has no SVG element to export" })
  await expect(fs.access(path.join(figProject, "figures", "fig-nosvg.svg"))).rejects.toThrow()
})

test("a second figure of the same name is refused before it renders, and writes nothing", async () => {
  const page = paperPage()
  const h = harness(page.options)
  printed(h)
  await h.execute(figure("fig-twice", ["pdf", "png"]), signal())
  const before = (await fs.readdir(path.join(figProject, "figures"))).filter((n) => n.startsWith("fig-twice")).sort()
  expect(before).toEqual(["fig-twice.pdf", "fig-twice.png", "fig-twice.state.json"])
  h.log.length = 0
  await expect(h.execute(figure("fig-twice", ["svg"]), signal())).rejects.toThrow(
    "figures/fig-twice.pdf already exists; choose another name for the figure",
  )
  // Not rendered: the page never left the person's view of it.
  expect(h.log.some((line) => line.includes("paper=1"))).toBe(false)
  const after = (await fs.readdir(path.join(figProject, "figures"))).filter((n) => n.startsWith("fig-twice")).sort()
  expect(after).toEqual(before)
})

test("a figure is written under exactly the name given: fig- and a--b", async () => {
  const h = harness(paperPage().options)
  printed(h)
  expect((await h.execute(figure("fig-", ["pdf"]), signal())).result.files).toEqual(["figures/fig-.pdf"])
  expect((await h.execute(figure("a--b", ["pdf"]), signal())).result.files).toEqual(["figures/a--b.pdf"])
  await fs.access(path.join(figProject, "figures", "fig-.state.json"))
  await fs.access(path.join(figProject, "figures", "a--b.state.json"))
})

test("figure runs under its own 60 s limit, not the action timeout, and refuses a PNG over 16384 px", async () => {
  const page = paperPage()
  // The action timeout is 200 ms here; the PDF takes 400 ms.
  const h = harness(page.options)
  printed(h, 400)
  const { result } = await h.execute(figure("fig-slow", ["pdf"]), signal())
  expect(result.files).toEqual(["figures/fig-slow.pdf"])
  expect(h.log).not.toContain("crash")

  const tall = paperPage()
  tall.options.document.documentElement.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 692, height: 5000, bottom: 5000 }) as any
  const t = harness(tall.options)
  printed(t)
  const { result: refused } = await t.execute(figure("fig-tall", ["pdf", "png"], { dpi: 1200 }), signal())
  expect(refused.files).toEqual(["figures/fig-tall.pdf"])
  expect(refused.errors.png).toMatch(/16384.*dpi/)
})

test("figure validates its name and formats and never makes a TIFF", async () => {
  const h = harness(paperPage().options)
  printed(h)
  await expect(h.execute(figure("../x", ["pdf"]), signal())).rejects.toThrow(/name/)
  await expect(h.execute(figure("ok", ["tiff"]), signal())).rejects.toThrow(/TIFF/)
  await expect(h.execute(figure("ok", []), signal())).rejects.toThrow(/formats/)
})

/** A recorder that streams `chunks` and finishes after `ms`. */
function fakeRecorder(ms: number, chunks = [Buffer.from("chunk-1"), Buffer.from("chunk-2")]) {
  const runs: any[] = []
  return {
    runs,
    async record(view: any, options: { durationMs: number; signal: AbortSignal }, sink: (b: Buffer) => Promise<void>) {
      runs.push({ view, options })
      for (const chunk of chunks) await sink(chunk)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms)
        options.signal.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(new Error("recording stopped"))
        })
      })
      return { elapsedMs: options.durationMs }
    },
  }
}

test("record films the page into the visual's exports folder under duration + 15 s, never the action timeout", async () => {
  const recorder = fakeRecorder(400)
  const h = harness({ recorder })
  const { result } = await h.execute(command("record", { file: figFile, duration: 0.3 }, figProject), signal())
  expect(result).toEqual({ path: "visuals/sweep/exports/sweep.webm", duration: 0.3, size: 14 })
  expect(recorder.runs[0].options.durationMs).toBe(300)
  expect(h.renderingAtCapture).toEqual([])
  expect(await fs.readFile(path.join(figProject, "visuals", "sweep", "exports", "sweep.webm"), "utf8")).toBe(
    "chunk-1chunk-2",
  )
  expect(h.log).not.toContain("crash")
  const again = await h.execute(command("record", { file: figFile, duration: 0.3 }, figProject), signal())
  expect(again.result.path).toBe("visuals/sweep/exports/sweep-2.webm")
})

/** A visual of its own, so its exports do not number the sweep's. */
async function clip(name: string) {
  const file = path.join(figProject, "visuals", name, "index.html")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `<title>${name}</title>`)
  return file
}

test("a page not on screen settles before the recording starts", async () => {
  const recorder = fakeRecorder(10)
  const h = harness({ recorder })
  const record = recorder.record
  let before: string[] = []
  recorder.record = (...args: Parameters<typeof record>) => {
    before = [...h.log]
    return record(...args)
  }
  await h.execute(command("record", { file: await clip("parked"), duration: 0.3 }, figProject), signal())
  expect(before.slice(before.lastIndexOf("load")).filter((entry) => entry === "raf")).toHaveLength(4)
  expect(before.slice(before.lastIndexOf("load"))).toContain(`sleep:${PARKED_SETTLE_MS}`)
})

/** A WebM as MediaRecorder writes it, whose last frame is at `lastMs`. */
function webmUntil(lastMs: number) {
  const vint = (n: number) => {
    const out = Buffer.alloc(8)
    let v = n
    for (let i = 7; i >= 0; i--) {
      out[i] = v % 256
      v = Math.floor(v / 256)
    }
    out[0] |= 0x01
    return out
  }
  const el = (id: number[], data: Buffer) => Buffer.concat([Buffer.from(id), vint(data.length), data])
  const unknown = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
  const block = (rel: number) => el([0xa3], Buffer.from([0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80, 1, 2, 3]))
  return Buffer.concat([
    el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from("webm"))),
    Buffer.from([0x18, 0x53, 0x80, 0x67]),
    unknown,
    el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]))),
    Buffer.from([0x1f, 0x43, 0xb6, 0x75]),
    unknown,
    el([0xe7], Buffer.from([0, 0])),
    block(0),
    block(lastMs),
  ])
}

test("record reports how long its frames run, and says so when they stop short of the time filmed", async () => {
  const short = harness({ recorder: fakeRecorder(10, [webmUntil(1500)]) })
  const file = await clip("short")
  const { result } = await short.execute(command("record", { file, duration: 4 }, figProject), signal())
  expect(result.duration).toBe(1.5)
  expect(result.note).toContain("stopped at 1.5 s of the 4 s filmed")

  const full = harness({ recorder: fakeRecorder(10, [webmUntil(3967)]) })
  const whole = await full.execute(command("record", { file, duration: 4 }, figProject), signal())
  expect(whole.result.duration).toBe(4)
  expect(whole.result.note).toBeUndefined()
})

test("record refuses a duration over 60 s, and a cancelled recording leaves no file", async () => {
  const recorder = fakeRecorder(5_000)
  const h = harness({ recorder })
  await expect(h.execute(command("record", { file: figFile, duration: 61 }, figProject), signal())).rejects.toThrow(
    /60/,
  )
  const controller = new AbortController()
  const running = h.execute(command("record", { file: figFile, duration: 3 }, figProject), controller.signal)
  await new Promise((r) => setTimeout(r, 100))
  controller.abort()
  await expect(running).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 50))
  expect(recorder.runs.at(-1).options.signal.aborted).toBe(true)
  const left = await fs.readdir(path.join(figProject, "visuals", "sweep", "exports"))
  expect(left.filter((n) => n.startsWith("sweep-3"))).toEqual([])
})

test("the pane's exports write new files beside the visual and return their path", async () => {
  const page = paperPage({ svg: false })
  const h = harness(page.options)
  h.files.length = 0
  await h.execute(command("open", { file: figFile }, figProject), signal())
  const png = await h.execute(command("export", { kind: "png" }, figProject), signal())
  expect(png.result.path).toBe(path.join(figProject, "visuals", "sweep", "exports", "sweep.png"))
  expect(await fs.readFile(png.result.path)).toEqual(Buffer.from("image"))
  await expect(h.execute(command("export", { kind: "svg" }, figProject), signal())).rejects.toThrow(
    "This visual has no SVG element to export",
  )
  const offline = await h.execute(command("export", { kind: "offline" }, figProject), signal())
  expect(offline.result.path).toBe(path.join(figProject, "visuals", "sweep", "exports", "sweep.html"))
  expect(await fs.readFile(offline.result.path, "utf8")).toContain("<title>sweep</title>")
  await expect(h.execute(command("export", { kind: "tiff" }, figProject), signal())).rejects.toThrow()
})

// ---------------------------------------------------------------- review fixes, round 1

/** Records each restore in the log too, so its order against loads shows. */
function loggedRestores(page: ReturnType<typeof paperPage>, h: ReturnType<typeof harness>, onRestore?: () => void) {
  page.options.main.visualState.restore = (state: any) => {
    h.log.push("restore")
    page.restored.push(state)
    onRestore?.()
  }
}

const after = (log: string[], marker: string) => log.slice(log.lastIndexOf(marker) + 1)

test("a figure of a page the person sees shows a still over it before paper mode, taken down after the page is back", async () => {
  const page = paperPage()
  const h = harness(page.options)
  loggedRestores(page, h)
  printed(h)
  h.state.attached = true
  await h.execute(figure("fig-frozen", ["pdf", "png"]), signal())
  const show = h.log.findIndex((line) => line.startsWith("freeze:show:"))
  // The still is the view as drawn: a screenshot without a clip, taken first.
  expect(h.log[show]).toBe("freeze:show:aW1hZ2U=")
  const firstShot = h.calls.find((c) => c.method === "Page.captureScreenshot")!
  expect(firstShot.params.clip).toBeUndefined()
  expect(show).toBeLessThan(h.log.findIndex((line) => line.includes("paper=1")))
  expect(show).toBeLessThan(h.log.indexOf("Emulation.setDeviceMetricsOverride"))
  // Down only after the override is cleared, the normal page loaded, its state restored and a frame drawn.
  const hide = h.log.indexOf("freeze:hide")
  expect(hide).toBeGreaterThan(h.log.lastIndexOf("Emulation.clearDeviceMetricsOverride"))
  expect(hide).toBeGreaterThan(h.log.lastIndexOf(`loadURL:${PAGE_URL}`))
  expect(hide).toBeGreaterThan(h.log.lastIndexOf("restore"))
  expect(hide).toBeGreaterThan(h.log.lastIndexOf("raf"))
  expect(h.log.filter((line) => line === "freeze:hide")).toHaveLength(1)
})

test("a page nobody sees is never frozen", async () => {
  const page = paperPage()
  const h = harness(page.options)
  printed(h)
  await h.execute(figure("fig-unseen", ["pdf"]), signal())
  expect(h.log.some((line) => line.startsWith("freeze:"))).toBe(false)
})

test("an element capture reaching outside the viewport of a page the person sees is taken under a still", async () => {
  const tall = { "#tall": [element("DIV", {}, { x: 10, y: 20, width: 100, height: 2000 })] }
  const h = harness({ elements: tall })
  h.state.attached = true
  await h.execute(command("capture", { selector: "#tall" }), signal())
  const shots = h.calls.filter((c) => c.method === "Page.captureScreenshot").map((c) => c.params)
  expect(shots.map((shot) => Boolean(shot.clip))).toEqual([false, true])
  const show = h.log.findIndex((line) => line.startsWith("freeze:show:"))
  const clipped = h.log.lastIndexOf("Page.captureScreenshot")
  expect(show).toBeGreaterThan(h.log.indexOf("Page.captureScreenshot"))
  expect(show).toBeLessThan(clipped)
  expect(h.log.indexOf("freeze:hide")).toBeGreaterThan(clipped)

  // Inside the viewport, or not on screen: no still, one screenshot.
  const unseen = harness({ elements: tall })
  await unseen.execute(command("capture", { selector: "#tall" }), signal())
  expect(unseen.log.some((line) => line.startsWith("freeze:"))).toBe(false)
  const inside = harness({ elements: { "#b": [element("DIV")] }, view: {} })
  inside.state.attached = true
  await inside
    .execute(command("capture", { selector: "#b" }), signal())
    .catch(() => undefined /* no nativeImage in bun: the crop is Electron's */)
  expect(inside.log.some((line) => line.startsWith("freeze:"))).toBe(false)
})

test("the still comes down when the clipped capture fails or hangs", async () => {
  const tall = { "#tall": [element("DIV", {}, { x: 10, y: 20, width: 100, height: 2000 })] }
  const failing = harness({ elements: tall })
  failing.state.attached = true
  failing.dbg.sendCommand = ((send) =>
    async function (method: string, params: any) {
      if (method === "Page.captureScreenshot" && params?.clip) throw new Error("capture failed")
      return send(method, params)
    })(failing.dbg.sendCommand)
  await expect(failing.execute(command("capture", { selector: "#tall" }), signal())).rejects.toThrow("capture failed")
  expect(failing.log).toContain("freeze:hide")

  const hung = harness({
    elements: tall,
    hang: (method, params) => method === "Page.captureScreenshot" && Boolean(params?.clip),
  })
  hung.state.attached = true
  await expect(hung.execute(command("capture", { selector: "#tall" }), signal())).rejects.toThrow(
    "The page stopped responding",
  )
  await new Promise((r) => setTimeout(r, 2_500))
  expect(hung.log).toContain("freeze:hide")
})

test("a figure that runs out its time comes back as the normal page with its state, not in paper mode", async () => {
  const page = paperPage()
  const h = harness({ ...page.options, figureTimeoutMs: 300 })
  loggedRestores(page, h)
  h.state.attached = true
  // The PDF never comes: the figure's own limit trips and the page is crashed and reloaded.
  h.contents.printToPDF = () => new Promise(() => {})
  await expect(h.execute(figure("fig-hung", ["pdf"]), signal())).rejects.toThrow("The page stopped responding")
  await new Promise((r) => setTimeout(r, 400))
  expect(h.log).toContain("crash")
  const loads = h.log.filter((line) => line.startsWith("loadURL:"))
  expect(loads.at(-1)).toBe(`loadURL:${PAGE_URL}`)
  // The state frozen before paper mode is given back after the last load.
  expect(after(h.log, `loadURL:${PAGE_URL}`)).toContain("restore")
  expect(page.restored.at(-1)).toEqual({ beta: 0.3, step: 7 })
  expect(h.log).toContain("freeze:hide")
  await expect(fs.access(path.join(figProject, "figures", "fig-hung.state.json"))).rejects.toThrow()
})

test("a take-over in the middle of a figure gives the page back and writes nothing", async () => {
  const page = paperPage()
  const h = harness(page.options)
  loggedRestores(page, h)
  h.state.attached = true
  h.contents.printToPDF = () => new Promise(() => {})
  const controller = new AbortController()
  const running = h.execute(figure("fig-taken", ["pdf", "svg"]), controller.signal)
  await new Promise((r) => setTimeout(r, 50))
  controller.abort()
  await expect(running).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 100))
  expect(h.log.filter((line) => line.startsWith("loadURL:")).at(-1)).toBe(`loadURL:${PAGE_URL}`)
  expect(after(h.log, `loadURL:${PAGE_URL}`)).toContain("restore")
  expect(h.log).toContain("Emulation.clearDeviceMetricsOverride")
  expect(h.log).toContain("freeze:hide")
  expect(h.log).not.toContain("crash")
  const left = (await fs.readdir(path.join(figProject, "figures"))).filter((n) => n.startsWith("fig-taken"))
  expect(left).toEqual([])
})

test("a figure stopped while the page is given back writes nothing", async () => {
  const page = paperPage()
  const h = harness(page.options)
  printed(h)
  const controller = new AbortController()
  // The first restore follows the paper reload; the second is the give-back.
  loggedRestores(page, h, () => {
    if (page.restored.length === 2) controller.abort()
  })
  await expect(h.execute(figure("fig-giveback", ["pdf"]), controller.signal)).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 100))
  const left = (await fs.readdir(path.join(figProject, "figures"))).filter((n) => n.startsWith("fig-giveback"))
  expect(left).toEqual([])
})

test("figure refuses page data over its limits: a state over 1 MB, a page over 16384 CSS px, an SVG over 50 MB", async () => {
  const big = paperPage()
  big.options.main.visualState = Object.assign(() => ({ blob: "x".repeat(1_100_000) }), { restore() {} })
  const h = harness(big.options)
  printed(h)
  await expect(h.execute(figure("fig-bigstate", ["pdf"]), signal())).rejects.toThrow(/visualState.*1 MB/)
  expect(h.log.some((line) => line.includes("paper=1"))).toBe(false)

  const tall = paperPage()
  tall.options.document.documentElement.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 692, height: 20_000, bottom: 20_000 }) as any
  const t = harness(tall.options)
  printed(t)
  await expect(t.execute(figure("fig-toolong", ["pdf"]), signal())).rejects.toThrow(/20000 CSS px.*16384/)
  expect(t.log.filter((line) => line.startsWith("loadURL:")).at(-1)).toBe(`loadURL:${PAGE_URL}`)

  const huge = paperPage()
  huge.options.view.XMLSerializer = class {
    serializeToString() {
      return "x".repeat(50 * 1024 * 1024 + 1)
    }
  }
  const s = harness(huge.options)
  printed(s)
  const { result } = await s.execute(figure("fig-hugesvg", ["pdf", "svg"]), signal())
  expect(result.files).toEqual(["figures/fig-hugesvg.pdf"])
  expect(result.errors.svg).toMatch(/larger than 50 MB/)
})

test("a page's own raster that is not a PNG fails only the PNG", async () => {
  const page = paperPage()
  page.options.main.visualFigure = { raster: () => "data:image/png;base64,iVBORw0KGgo=" }
  const h = harness(page.options)
  printed(h)
  const { result } = await h.execute(figure("fig-badraster", ["pdf", "png"]), signal())
  expect(result.files).toEqual(["figures/fig-badraster.pdf"])
  expect(result.errors.png).toMatch(/did not return a PNG/)
})

test("a recording stopped as it finishes leaves no file and is reported as cancelled", async () => {
  const controller = new AbortController()
  const recorder = {
    async record(_view: any, _options: any, sink: (b: Buffer) => Promise<void>) {
      await sink(Buffer.from("chunk"))
      controller.abort()
      return { elapsedMs: 300 }
    },
  }
  const dir = path.join(figProject, "visuals", "late")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "index.html"), "<title>late</title>")
  const h = harness({ recorder })
  await expect(
    h.execute(command("record", { file: path.join(dir, "index.html"), duration: 0.3 }, figProject), controller.signal),
  ).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 50))
  expect(await fs.readdir(path.join(dir, "exports"))).toEqual([])
})

test("a recording's cleanup removes its own file even when exports/ was swapped for a link meanwhile", async () => {
  const dir = path.join(figProject, "visuals", "swap")
  const decoyDir = path.join(tmp, "decoy")
  await fs.mkdir(dir, { recursive: true })
  await fs.mkdir(decoyDir, { recursive: true })
  await fs.writeFile(path.join(dir, "index.html"), "<title>swap</title>")
  await fs.writeFile(path.join(decoyDir, "swap.webm"), "NOT YOURS")
  let started!: () => void
  const recording = new Promise<void>((resolve) => (started = resolve))
  const recorder = fakeRecorder(5_000)
  const record = recorder.record
  recorder.record = async (...args: any[]) => {
    started()
    return (record as any)(...args)
  }
  const h = harness({ recorder })
  const controller = new AbortController()
  const running = h.execute(
    command("record", { file: path.join(dir, "index.html"), duration: 3 }, figProject),
    controller.signal,
  )
  await recording
  await fs.rename(path.join(dir, "exports"), path.join(dir, "exports-old"))
  await fs.symlink(decoyDir, path.join(dir, "exports"))
  controller.abort()
  await expect(running).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 100))
  expect(await fs.readFile(path.join(decoyDir, "swap.webm"), "utf8")).toBe("NOT YOURS")
  expect(await fs.readdir(path.join(dir, "exports-old"))).toEqual([])
})

// ---------------------------------------------------------------- task 13 fixes: late hooks, SVG choice, reopen

/** The page's hooks are gone after each load and come back `delayMs` later, as a page that defines them after an await. */
function lateHooks(h: ReturnType<typeof harness>, delayMs: number | undefined) {
  const hooks = h.main.visualState
  const load = h.contents.loadURL
  h.contents.loadURL = async (url: string) => {
    delete h.main.visualState
    await load(url)
    if (delayMs !== undefined) setTimeout(() => (h.main.visualState = hooks), delayMs)
  }
}

test("after a figure, the reloaded page's restore is waited for when the page defines it late", async () => {
  const page = paperPage({ paperHook: true })
  const h = harness(page.options)
  printed(h)
  lateHooks(h, 150)
  await h.execute(figure("fig-late", ["pdf"]), signal())
  expect(page.restored).toEqual([{ beta: 0.3, step: 7 }])
})

test("paper mode by URL waits for the reloaded page's restore before it renders", async () => {
  const page = paperPage()
  const h = harness(page.options)
  const pdfs = printed(h)
  let restoredBeforePrint = 0
  const print = h.contents.printToPDF
  h.contents.printToPDF = async (options: any) => {
    restoredBeforePrint = page.restored.length
    return print(options)
  }
  lateHooks(h, 150)
  await h.execute(figure("fig-late-url", ["pdf"]), signal())
  expect(pdfs).toHaveLength(1)
  expect(restoredBeforePrint).toBe(1)
  expect(page.restored).toHaveLength(2)
})

test("a page that never defines restore again is waited for only up to the limit", async () => {
  const page = paperPage({ paperHook: true })
  const h = harness({ ...page.options, hookWaitMs: 200 })
  printed(h)
  lateHooks(h, undefined)
  const started = Date.now()
  await h.execute(figure("fig-never", ["pdf"]), signal())
  expect(Date.now() - started).toBeLessThan(2000)
  expect(page.restored).toEqual([])
})

test("a page with a state but no restore is not waited for after a figure", async () => {
  const page = paperPage({ paperHook: true })
  const h = harness(page.options)
  printed(h)
  h.main.visualState = () => ({ beta: 0.3 })
  const started = Date.now()
  await h.execute(figure("fig-norestore", ["pdf"]), signal())
  expect(Date.now() - started).toBeLessThan(1500)
})

test("a figure that runs out its time restores the reloaded page even when its hooks come late", async () => {
  const page = paperPage()
  const h = harness({ ...page.options, figureTimeoutMs: 300 })
  h.state.attached = true
  h.contents.printToPDF = () => new Promise(() => {})
  lateHooks(h, 100)
  await expect(h.execute(figure("fig-hung-late", ["pdf"]), signal())).rejects.toThrow("The page stopped responding")
  await new Promise((r) => setTimeout(r, 800))
  expect(page.restored.at(-1)).toEqual({ beta: 0.3, step: 7 })
})

/** A top-level svg element with a box and a computed style. */
function svgElement(markup: string, rect: { x: number; y: number; width: number; height: number }, style = {}) {
  return {
    tagName: "svg",
    markup,
    parentElement: null,
    style: { display: "inline", visibility: "visible", ...style },
    getBoundingClientRect: () => ({
      ...rect,
      left: rect.x,
      top: rect.y,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
    }),
  }
}

function svgPage(elements: Record<string, any[]>) {
  const page = paperPage({ svg: false })
  page.options.elements = elements
  const view: Record<string, any> = {
    ...page.options.view,
    getComputedStyle: (el: any) => el.style,
    XMLSerializer: class {
      serializeToString(el: any) {
        return el.markup
      }
    },
  }
  return { ...page, options: { ...page.options, view } }
}

const exportSvg = async (elements: Record<string, any[]>) => {
  const h = harness(svgPage(elements).options)
  await h.execute(command("open", { file: figFile }, figProject), signal())
  const { result } = await h.execute(command("export", { kind: "svg" }, figProject), signal())
  return fs.readFile(result.path, "utf8")
}

test("the SVG export skips a large helper placed off the page, and hidden svgs, for the largest visible one", async () => {
  const plot = svgElement('<svg id="plot"/>', { x: 0, y: 0, width: 600, height: 300 })
  const helper = svgElement('<svg id="tester"/>', { x: -20000, y: -20000, width: 9000, height: 9000 })
  const hidden = svgElement('<svg id="hidden"/>', { x: 0, y: 0, width: 900, height: 900 }, { visibility: "hidden" })
  const gone = svgElement('<svg id="gone"/>', { x: 0, y: 0, width: 0, height: 0 }, { display: "none" })
  expect(await exportSvg({ svg: [helper, hidden, gone, plot] })).toBe('<svg id="plot"/>')
})

test("a page whose only svgs are icons has no SVG to export", async () => {
  const icons = [0, 1, 2].map((i) =>
    svgElement(`<svg id="icon-${i}"/>`, { x: 10 + 20 * i, y: 10, width: 16, height: 16 }),
  )
  const h = harness(svgPage({ svg: icons }).options)
  await h.execute(command("open", { file: figFile }, figProject), signal())
  await expect(h.execute(command("export", { kind: "svg" }, figProject), signal())).rejects.toThrow(
    "This visual has no SVG element to export",
  )
})

test("an svg the page names with data-visual-figure is the one exported, over a larger visible one", async () => {
  const named = svgElement('<svg id="named"/>', { x: 0, y: 400, width: 200, height: 100 })
  const large = svgElement('<svg id="large"/>', { x: 0, y: 0, width: 800, height: 400 })
  expect(await exportSvg({ svg: [large, named], "svg[data-visual-figure]": [named] })).toBe('<svg id="named"/>')
})

test("the figure's SVG follows the same choice", async () => {
  const plot = svgElement('<svg id="plot"/>', { x: 0, y: 0, width: 600, height: 300 })
  const helper = svgElement('<svg id="tester"/>', { x: -20000, y: -20000, width: 9000, height: 9000 })
  const h = harness(svgPage({ svg: [helper, plot] }).options)
  printed(h)
  await h.execute(figure("fig-svg-choice", ["svg"]), signal())
  expect(await fs.readFile(path.join(figProject, "figures", "fig-svg-choice.svg"), "utf8")).toBe('<svg id="plot"/>')
})

test("opening the file that is already open loads it again, so the agent's edits show", async () => {
  const h = harness()
  const project = path.join(tmp, "project")
  const file = path.join(project, "visuals", "My plot", "β sweep.html")
  await h.execute(command("open", { file }, project), signal())
  await h.execute(command("open", { file }, project), signal())
  expect(h.loads).toEqual([
    ["conv-1", file],
    ["conv-1", file],
  ])
})
