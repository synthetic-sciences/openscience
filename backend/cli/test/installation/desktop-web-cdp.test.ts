import { NOT_OPENED_PAGE } from "../../../../frontend/desktop/src/visual/policy.mjs"
import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { GlobalWindow } from "happy-dom"
import {
  BOTH_TARGETS_COPY,
  CLOSED_FRAME_COPY,
  DEEP_FRAME_COPY,
  NOT_DRAWN_COPY,
  PASSWORD_COPY,
  UNCHECKED_COPY,
  WEB_WORLD,
  createWebExecutor,
  watchTab,
} from "../../../../frontend/desktop/src/visual/web-cdp.mjs"
import { SNAPSHOT_CAPS, snapshotExpression } from "../../../../frontend/desktop/src/visual/web-page.mjs"
import {
  AIM_POLL_MS,
  AIM_WAIT_MS,
  CURSOR_GLIDE_MS,
  CURSOR_PAUSE_MS,
  HIDDEN_POLLS,
} from "../../../../frontend/desktop/src/visual/cdp-core.mjs"

// A website tab, faked: a happy-dom window stands for the page. The shell's
// isolated world (executeJavaScriptInIsolatedWorld) and the DevTools
// Protocol's isolated worlds both evaluate the source they are sent against
// it, as Chromium would against the frame's DOM; a cross-site frame is a
// second window behind a flattened child session.

const opened: GlobalWindow[] = []
afterEach(async () => {
  for (const window of opened.splice(0)) await window.happyDOM.close()
})

/**
 * happy-dom lays nothing out: every element gets a box here, the one its
 * `data-box="x,y,width,height"` names or a default, as a drawn page has.
 */
function layOut(window: GlobalWindow) {
  ;(window as any).Element.prototype.getBoundingClientRect = function (this: any) {
    const [x, y, width, height] = String(this.getAttribute("data-box") ?? "10,20,100,40")
      .split(",")
      .map(Number)
    return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height }
  }
}

function windowAt(url: string, html: string) {
  const window = new GlobalWindow({ url })
  layOut(window)
  opened.push(window)
  window.document.body.innerHTML = html
  return window
}

/** What Electron 44 answers for any isolated-world script that threw. */
const SCRIPT_FAILED =
  "Script failed to execute, this normally means an error was thrown. Check the renderer console for the error."

/**
 * What a key event does to the focused field, as Chromium would: the page sees
 * keydown and keyup; "selectAll" selects the field's text; a key with text
 * replaces the selection (or goes in at the caret) unless the page prevented it.
 */
function edit(window: GlobalWindow, params: any) {
  let el: any = window.document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  if (!el) return
  const W = window as any
  if (params.commands?.includes("selectAll")) selectedAll.add(el)
  if (params.type === "keyUp")
    return void el.dispatchEvent(new W.KeyboardEvent("keyup", { key: params.key, bubbles: true }))
  const down = new W.KeyboardEvent("keydown", { key: params.key, bubbles: true, cancelable: true })
  el.dispatchEvent(down)
  const text = params.type === "keyDown" ? params.text : undefined
  if (!text || down.defaultPrevented || !("value" in el)) return
  // All selected: the key replaces it; otherwise it goes in at the end (happy-dom keeps no caret here).
  el.value = selectedAll.delete(el) ? text : String(el.value ?? "") + text
  el.dispatchEvent(new W.Event("input", { bubbles: true }))
}
const selectedAll = new WeakSet<object>()

/** The text an act typed: its keys' characters, in order. */
const typedText = (calls: Call[]) =>
  calls
    .filter((call) => call.method === "Input.dispatchKeyEvent" && call.params.type === "keyDown")
    .map((call) => call.params.text ?? "")
    .join("")

/** Where each piece of typing starts: the select-all, then every 40th character. */
const typedPieces = (calls: Call[]) => {
  const starts: number[] = []
  let chars = 0
  calls.forEach((call, index) => {
    if (call.method !== "Input.dispatchKeyEvent") return
    if (call.params.commands?.includes("selectAll")) return void starts.push(index)
    if (call.params.type !== "keyDown") return
    if (chars > 0 && chars % 40 === 0) starts.push(index)
    chars++
  })
  return starts
}

const run = (window: GlobalWindow, code: string) =>
  new Function("window", "document", `return (${code})`)(window, window.document)

type Call = { method: string; params: any; sessionId?: string }

type Subframe = { id: string; url: string; securityOrigin: string; window: GlobalWindow }

function fakeTab(options: { url: string; html: string; title?: string; subframes?: Subframe[] }) {
  const page = windowAt(options.url, options.html)
  page.document.title = options.title ?? "A page"
  const calls: Call[] = []
  const worlds: number[] = []
  const objects = new Map<string, any>()
  /** The debugger's nodes by backendNodeId (closed shadow roots and what is in them). */
  const backend = new Map<number, any>()
  /** sessionId -> { targetId, window } for cross-site frames. */
  const children = new Map<string, { targetId: string; url: string; window: GlobalWindow }>()
  /** Runs on every input event the executor sends. */
  let onInput: (call: Call) => void | Promise<void> = () => {}
  /** Runs on every command the executor sends, before it is answered. */
  let onCall: (call: Call) => void = () => {}
  const contexts = new Map<number, GlobalWindow>()
  const subframes = options.subframes ?? []

  const dbg = Object.assign(new EventEmitter(), {
    attached: false,
    attach() {
      dbg.attached = true
    },
    detach() {
      dbg.attached = false
      dbg.emit("detach", {}, "target closed")
    },
    isAttached: () => dbg.attached,
    /** A CDP event, as Electron's debugger reports it. */
    event(method: string, params: any, sessionId?: string) {
      dbg.emit("message", {}, method, params, sessionId)
    },
    async sendCommand(method: string, params: any = {}, sessionId?: string) {
      calls.push({ method, params, sessionId })
      onCall({ method, params, sessionId })
      if (method.startsWith("Input.")) await onInput({ method, params, sessionId })
      const frameWindow = sessionId ? children.get(sessionId)?.window : page
      if (method === "Input.dispatchKeyEvent" && frameWindow) edit(frameWindow, params)
      switch (method) {
        case "Page.getFrameTree": {
          if (sessionId) {
            const child = children.get(sessionId)!
            return {
              frameTree: { frame: { id: child.targetId, url: child.url, securityOrigin: new URL(child.url).origin } },
            }
          }
          return {
            frameTree: {
              frame: { id: "main", url: contents.url, securityOrigin: new URL(contents.url).origin },
              childFrames: subframes.map((frame) => ({
                frame: { id: frame.id, url: frame.url, securityOrigin: frame.securityOrigin },
              })),
            },
          }
        }
        case "Page.createIsolatedWorld": {
          const id = 100 + contexts.size
          const sub = sessionId ? undefined : subframes.find((frame) => frame.id === params.frameId)
          contexts.set(id, sub ? sub.window : frameWindow!)
          return { executionContextId: id }
        }
        case "Runtime.evaluate": {
          const target = params.contextId !== undefined ? contexts.get(params.contextId) : frameWindow
          let value
          try {
            value = await run(target!, params.expression)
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
          const fn = new Function(`return (${params.functionDeclaration})`)()
          const value = await fn.apply(
            target,
            (params.arguments ?? []).map((a: any) => a.value),
          )
          return { result: { type: typeof value, value } }
        }
        case "DOM.describeNode": {
          // A closed shadow root's content is only the debugger's to see: an
          // element with data-closed-frame="x,y,w,h" holds one with a frame there.
          if (params.backendNodeId !== undefined) return { node: backend.get(params.backendNodeId) }
          const target = objects.get(params.objectId)
          // data-closed-password: one holding a password field instead.
          const closed = target?.getAttribute?.("data-closed-frame")
          const password = target?.hasAttribute?.("data-closed-password")
          let shadowRoots
          if (closed || password) {
            const inner = closed
              ? { nodeName: "IFRAME", backendNodeId: backend.size + 2, box: closed.split(",").map(Number) }
              : { nodeName: "INPUT", attributes: ["id", "pw", "type", "password"], backendNodeId: backend.size + 2 }
            const root = { nodeName: "#document-fragment", shadowRootType: "closed", backendNodeId: backend.size + 1 }
            backend.set(root.backendNodeId, { ...root, children: [inner] })
            backend.set(inner.backendNodeId, inner)
            shadowRoots = [root]
          }
          return {
            node: {
              nodeName: String(target?.tagName ?? ""),
              frameId: target?.getAttribute?.("data-frame-id") ?? undefined,
              ...(shadowRoots ? { shadowRoots } : {}),
            },
          }
        }
        case "DOM.getBoxModel": {
          const [x, y, w, h] = backend.get(params.backendNodeId)?.box ?? []
          if (w === undefined) throw new Error("No node with that id")
          return { model: { border: [x, y, x + w, y, x + w, y + h, x, y + h] } }
        }
        case "Page.captureScreenshot":
          return { data: "aW1hZ2U=" }
        default:
          return {}
      }
    },
  })

  const contents: any = Object.assign(new EventEmitter(), {
    debugger: dbg,
    url: options.url,
    destroyed: false,
    loading: false,
    getURL: () => contents.url,
    getTitle: () => page.document.title,
    isDestroyed: () => contents.destroyed,
    isLoading: () => contents.loading,
    getOSProcessId: () => 4242,
    mainFrame: { framesInSubtree: [] },
    // As Electron 44: a script that throws (or whose promise rejects) answers only
    // Chromium's generic text, never the error the page script threw.
    async executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]) {
      worlds.push(world)
      try {
        return await run(page, scripts[0].code)
      } catch {
        throw new Error(SCRIPT_FAILED)
      }
    },
    loadURL: async (url: string) => {
      contents.url = url
    },
    stop() {},
  })

  /** A cross-site frame: an iframe element in the page and a child target with its own window. */
  function crossFrame(sessionId: string, targetId: string, url: string, html: string) {
    const window = windowAt(url, html)
    children.set(sessionId, { targetId, url, window })
    dbg.event("Target.attachedToTarget", {
      sessionId,
      targetInfo: { targetId, type: "iframe", url, attached: true },
      waitingForDebugger: true,
    })
    return window
  }

  return {
    page,
    contents,
    dbg,
    calls,
    worlds,
    crossFrame,
    /** The frame behind a child session navigates; no event says so (no target discovery). */
    childURL(sessionId: string, url: string) {
      children.get(sessionId)!.url = url
    },
    onInput: (fn: (call: Call) => void | Promise<void>) => (onInput = fn),
    onCall: (fn: (call: Call) => void) => (onCall = fn),
    sent: (sessionId?: string) => calls.filter((call) => call.sessionId === sessionId).map((call) => call.method),
  }
}

const SITES = { origins: ["https://journal.example"], domains: [], blocked: [] }

/** Input other than the pointer's arrival (a hover mouseMoved): presses, keys, text, wheels. */
const pressed = (tab: { calls: { method: string; params: any }[] }) =>
  tab.calls.filter((call) => call.method.startsWith("Input.") && call.params?.type !== "mouseMoved")

function setup(
  tab: ReturnType<typeof fakeTab>,
  extra: {
    signedIn?: (url: string) => boolean
    cursor?: { show(...args: any[]): Promise<number | void>; ready?(sessionID: string): Promise<void> }
    isAttached?: () => boolean
    sleep?: (ms: number) => Promise<void>
    timeoutMs?: number
    capMs?: number
    lastRefused?: (contents: unknown) => string | undefined
    /** A second website tab, w2. */
    second?: ReturnType<typeof fakeTab>
    /** Whether an upgrade's http fallback is about to load in the contents. */
    fallingBack?: (contents: unknown) => boolean
    /** Whether an http address is on a host that fell back to http in the contents. */
    insecure?: (url: string, contents: unknown) => boolean
  } = {},
) {
  const windows: { sessionID: string; lists: any; typed: any; directory: string; opts: any; closed: boolean }[] = []
  const gate = {
    queue: [] as any[],
    submitted: [] as any[],
    agentWindow(sessionID: string, _contents: any, lists: any, typed: any, directory: string, opts: any = {}) {
      const window = { sessionID, lists, typed, directory, opts, closed: false }
      windows.push(window)
      return () => void (window.closed = true)
    },
    take: () => gate.queue.splice(0),
    report: () => ({}),
    answer: async (_id: string, _allow: boolean) => {},
    upload: () => undefined,
    expectDownload: async () => true,
    inherit() {},
    lastRefused: extra.lastRefused ?? (() => undefined),
  }
  const active = new Map<string, string>([["ses_a", "w1"]])
  /** Held before the tab renders, as a full reload of an unloaded tab is. */
  let rendering: Promise<void> | undefined
  const tabs: Record<string, ReturnType<typeof fakeTab>> = { w1: tab, ...(extra.second ? { w2: extra.second } : {}) }
  const of = (id?: string) => tabs[id ?? "w1"] ?? tab
  const pages = {
    list: () =>
      Object.entries(tabs).map(([id, entry]) => ({
        id,
        url: entry.contents.getURL(),
        title: entry.contents.getTitle(),
        loaded: true,
        signedIn: false,
      })),
    contents: (_s?: string, id?: string) => of(id).contents,
    open: () => ({ tabId: "w1" }),
    load: async (_s: string, _t: string, url: string) => {
      await tab.contents.loadURL(url)
      return { url, title: tab.contents.getTitle(), status: 200 }
    },
    withRendering: async (_s: string, id: string, fn: (view: any) => Promise<any>) => {
      await rendering
      return fn({ webContents: of(id).contents })
    },
    isAttached: extra.isAttached ?? (() => false),
    close() {},
    ...(extra.fallingBack ? { fallingBack: extra.fallingBack } : {}),
    ...(extra.insecure ? { insecure: extra.insecure } : {}),
  }
  const execute = createWebExecutor({
    pages,
    gate,
    cursor: extra.cursor ?? { show: async () => {} },
    signedIn: extra.signedIn ?? (() => false),
    active: {
      get: (sessionID: string) => active.get(sessionID),
      set: (sessionID: string, tab: string) => active.set(sessionID, tab),
    },
    sidecar: () => undefined,
    sleep: extra.sleep ?? (async () => {}),
    // Captures are cropped by Electron's image decoder; here the shot is kept as it is.
    crop: async (data: string) => data,
    settleMs: 20,
    pollMs: 5,
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
    ...(extra.capMs !== undefined ? { capMs: extra.capMs } : {}),
  })
  const command = (action: string, args: Record<string, any> = {}, signal?: AbortSignal) =>
    execute.execute({ sessionID: "ses_a", directory: "/project", action, args: { sites: SITES, ...args } }, signal)
  const holdRendering = () => {
    const held = Promise.withResolvers<void>()
    rendering = held.promise
    return () => {
      rendering = undefined
      held.resolve()
    }
  }
  return { execute, command, gate, windows, holdRendering, active }
}

test("attaching a website tab auto-attaches flattened child sessions and releases them", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Hello</p></main>" })
  const { command, execute } = setup(tab)
  await command("browser_capture")
  const flat = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }
  expect(tab.calls.find((call) => call.method === "Target.setAutoAttach" && !call.sessionId)?.params).toEqual(flat)

  // A cross-site frame's target attaches: it auto-attaches its own children and is let run.
  tab.crossFrame("S1", "F1", "https://login.other/frame", "<p>frame</p>")
  await Bun.sleep(10)
  expect(tab.sent("S1")).toContain("Target.setAutoAttach")
  expect(tab.sent("S1")).toContain("Runtime.runIfWaitingForDebugger")
  expect(tab.calls.find((call) => call.sessionId === "S1" && call.method === "Target.setAutoAttach")?.params).toEqual(
    flat,
  )

  // Released: the frame's session is no longer driven.
  tab.dbg.event("Target.detachedFromTarget", { sessionId: "S1", targetId: "F1" })
  const before = tab.calls.length
  await command("browser_read")
  expect(tab.calls.slice(before).some((call) => call.sessionId === "S1")).toBe(false)

  // Detaching the tab (a take-over) lets the debugger go; the next command attaches and auto-attaches again.
  execute.detach(tab.contents)
  expect(tab.dbg.isAttached()).toBe(false)
  const count = tab.calls.filter((call) => call.method === "Target.setAutoAttach" && !call.sessionId).length
  await execute.attach(tab.contents)
  expect(tab.dbg.isAttached()).toBe(true)
  expect(tab.calls.filter((call) => call.method === "Target.setAutoAttach" && !call.sessionId)).toHaveLength(count + 1)
})

test("read on an unapproved top-level site is refused unapproved; on an approved one returns data and signedIn", async () => {
  const tab = fakeTab({
    url: "https://other.example/page",
    html: `<main><h1>Results</h1><p>${"word ".repeat(60)}</p><a href="/next">Next</a></main>
      <form><input name="user"><input name="pass" type="password"></form>`,
    title: "Results page",
  })
  const { command } = setup(tab, { signedIn: (url) => new URL(url).host === "journal.example" })

  const refused = await command("browser_read")
  expect(refused.result).toMatchObject({
    tab: "w1",
    url: "https://other.example/page",
    refused: { reason: "unapproved", host: "other.example" },
  })
  expect(refused.result.data).toBeUndefined()
  // Nothing of the page was read.
  expect(tab.worlds).toEqual([])

  tab.contents.url = "https://journal.example/paper"
  tab.page.happyDOM.setURL("https://journal.example/paper")
  const read = await command("browser_read")
  expect(read.result).toMatchObject({
    tab: "w1",
    url: "https://journal.example/paper",
    title: "Results page",
    signedIn: true,
  })
  expect(read.result.refused).toBeUndefined()
  expect(read.result.data.text).toContain("Results")
  expect(read.result.data.links[0].href).toBe("https://journal.example/next")
  expect(read.result.data.fields).toEqual([
    { name: "user", type: "text", label: "" },
    { name: "pass", type: "password", label: "" },
  ])
  // Read in the shell's isolated world, not by the debugger.
  expect(tab.worlds.every((world) => world === WEB_WORLD)).toBe(true)
})

test("cleanup 3: every result names the tab's document: a load at the same address is a new one, a fragment move is not", async () => {
  const tab = fakeTab({ url: "https://journal.example/form", html: `<main><h1>Form</h1></main>`, title: "Form" })
  const { command } = setup(tab)
  const first = await command("browser_read")
  expect(typeof first.result.document).toBe("number")
  // The page moved within itself: the same document.
  tab.contents.emit("did-navigate-in-page", {}, "https://journal.example/form#done", true)
  expect((await command("browser_read")).result.document).toBe(first.result.document)
  // The form posted back to the same address (or a reload): another document.
  tab.contents.emit("did-navigate", {}, "https://journal.example/form", 200, "OK")
  expect((await command("browser_read")).result.document).toBe(first.result.document + 1)
})

test("an act waits for a tab the pane is revealing, then the cursor glides to the target before the pause and the input", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<button id="go">Go</button>` })
  const log: string[] = []
  let attached = false
  const { command, execute } = setup(tab, {
    isAttached: () => attached,
    cursor: {
      async ready() {
        log.push("ready")
        // The pane shows the tab during the wait.
        attached = true
      },
      async show(label: string) {
        log.push(`cursor:${label}`)
        return CURSOR_GLIDE_MS
      },
    },
    sleep: async (ms) => void log.push(`sleep:${ms}`),
  })
  await execute.attach(tab.contents)
  tab.onInput(() => void log.push("input"))
  const outcome = await command("browser_act", { selector: "#go", act: { kind: "click", label: "Press Go" } })
  expect(outcome.result).toMatchObject({ tab: "w1", done: "click" })
  const order = ["ready", "cursor:Press Go", `sleep:${CURSOR_GLIDE_MS}`, `sleep:${CURSOR_PAUSE_MS}`, "input"].map(
    (step) => log.indexOf(step),
  )
  expect(order.every((index) => index >= 0)).toBe(true)
  expect([...order].sort((a, b) => a - b)).toEqual(order)
})

test("a hover moves the pointer onto the target, shows the cursor there and leaves it: no press, no focus, no keys", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="search" data-box="200,40,80,30">Search</button><button id="off" disabled data-box="10,10,20,20">Off</button>`,
  })
  const search = tab.page.document.getElementById("search")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => search
  let focused = 0
  ;(search as any).focus = () => void focused++
  const shown: any[] = []
  const hidden: string[] = []
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: {
      show: async (label: string, box: any) => void shown.push({ label, box }),
      hide: (sessionID: string) => void hidden.push(sessionID),
    } as any,
  })
  const outcome = await command("browser_act", {
    selector: "#search",
    act: { kind: "hover", label: "Point at search" },
  })
  expect(outcome.result).toMatchObject({ done: "hover" })
  const input = tab.calls.filter((call) => call.method.startsWith("Input."))
  expect(input.map((call) => [call.method, call.params.type, call.params.x, call.params.y])).toEqual([
    ["Input.dispatchMouseEvent", "mouseMoved", 240, 55],
  ])
  expect(focused).toBe(0)
  expect(shown).toEqual([{ label: "Point at search", box: { x: 200, y: 40, width: 80, height: 30 } }])
  expect(hidden).toEqual([])
  // The same aim as a click: a disabled match is not usable.
  await expect(command("browser_act", { selector: "#off", act: { kind: "hover", label: "x" } })).rejects.toThrow(
    "(e2 (button): disabled)",
  )
})

test("a field that turns into a password field during the cursor's pause is refused before it is focused", async () => {
  const tab = fakeTab({ url: "https://journal.example/login", html: `<input id="user" data-box="20,20,200,24">` })
  const user = tab.page.document.getElementById("user") as any
  let focused = 0
  const focus = user.focus.bind(user)
  user.focus = () => {
    focused++
    focus()
  }
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    sleep: async (ms) => void (ms === CURSOR_PAUSE_MS && user.setAttribute("type", "password")),
  })
  await expect(command("browser_act", { selector: "#user", act: { kind: "type", text: "secret" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(focused).toBe(0)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("act into a cross-site frame whose origin is not approved is refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="login" data-frame-id="F1" src="https://login.other/frame"></iframe>`,
  })
  const iframe = tab.page.document.getElementById("login") as any
  // The point lands on the frame: elementFromPoint in the page finds the iframe element.
  ;(tab.page as any).Document.prototype.elementFromPoint = () => iframe
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<button>Sign in</button>`)
  await Bun.sleep(10)

  const outcome = await command("browser_act", { point: { x: 40, y: 30 }, act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ tab: "w1", refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)

  // Approved, the click goes through.
  const approved = { origins: ["https://journal.example", "https://login.other"], domains: [], blocked: [] }
  const clicked = await command("browser_act", { point: { x: 40, y: 30 }, act: { kind: "click" }, sites: approved })
  expect(clicked.result.refused).toBeUndefined()
  expect(tab.calls.filter((call) => call.method === "Input.dispatchMouseEvent")).toHaveLength(3)
})

test("a hover is checked before its move: a page that covers the target on the pointer's arrival still answers done", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="thumb" data-box="200,40,80,30">Video</button><div id="preview" data-box="200,40,80,30"></div>`,
  })
  const doc = tab.page.document
  let arrived = false
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById(arrived ? "preview" : "thumb")
  tab.onInput((call) => void (call.params?.type === "mouseMoved" && (arrived = true)))
  const { command } = setup(tab, { isAttached: () => true })
  const outcome = await command("browser_act", { selector: "#thumb", act: { kind: "hover", label: "Preview" } })
  expect(outcome.result.done).toBe("hover")
  const moves = tab.calls.filter((call) => call.method === "Input.dispatchMouseEvent")
  expect(moves.map((call) => call.params.type)).toEqual(["mouseMoved"])
})

test("a hover into a cross-site frame whose origin is not approved is refused, with no move", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="login" data-frame-id="F1" src="https://login.other/frame"></iframe>`,
  })
  const iframe = tab.page.document.getElementById("login") as any
  ;(tab.page as any).Document.prototype.elementFromPoint = () => iframe
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<button>Sign in</button>`)
  await Bun.sleep(10)
  const outcome = await command("browser_act", { point: { x: 40, y: 30 }, act: { kind: "hover" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a whole-page table extract on a page whose form shadows parentElement ends (no endless walk)", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<form><input name="parentElement"><input name="nodeType" value="1"><table><tr><th>t</th></tr></table></form>`,
  })
  // As Chromium's bindings do (a form's named controls shadow its built-ins, in every world):
  // form.parentElement is the input, whose parent is the form again.
  const form = tab.page.document.querySelector("form") as any
  Object.defineProperty(form, "parentElement", { get: () => form.querySelector("input") })
  const { command } = setup(tab)
  const tables = await command("browser_extract", { kind: "table" })
  expect(tables.result.data.items[0].headers).toEqual(["t"])
})

test("a refusal names the refused page's origin: an http frame in an https tab", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="login" data-frame-id="F1" src="http://login.other/frame"></iframe>`,
  })
  const iframe = tab.page.document.getElementById("login") as any
  ;(tab.page as any).Document.prototype.elementFromPoint = () => iframe
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "http://login.other/frame", `<button>Sign in</button>`)
  await Bun.sleep(10)
  const outcome = await command("browser_act", { point: { x: 40, y: 30 }, act: { kind: "click" } })
  expect(outcome.result.refused).toEqual({ reason: "unapproved", host: "login.other", origin: "http://login.other" })
  // A top-level refusal names the tab's origin.
  tab.contents.url = "https://other.example:8443/page"
  tab.page.happyDOM.setURL("https://other.example:8443/page")
  const read = await command("browser_read")
  expect(read.result.refused).toEqual({
    reason: "unapproved",
    host: "other.example",
    origin: "https://other.example:8443",
  })
})

test("act type into a revealed password field fails with the password text", async () => {
  const tab = fakeTab({ url: "https://journal.example/login", html: `<input id="pw" type="password"><input id="q">` })
  const { command, windows } = setup(tab)
  // The tracker saw the field as a password while the person had control (dom-ready).
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  // A reveal toggle makes it a text field.
  tab.page.document.getElementById("pw")!.setAttribute("type", "text")

  await expect(command("browser_act", { selector: "#pw", act: { kind: "type", text: "hunter2" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(tab.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)

  // Typing where the focus already is in that field is refused too.
  ;(tab.page.document.getElementById("pw") as any).focus()
  await expect(command("browser_act", { act: { kind: "key", key: "Enter" } })).rejects.toThrow(PASSWORD_COPY)

  // Another field takes the text, inside an agent window that saw what was typed.
  const typed = await command("browser_act", { selector: "#q", act: { kind: "type", text: "graphene" } })
  expect(typed.result.done).toBe("type")
  expect(typedText(tab.calls)).toBe("graphene")
  expect(windows.at(-1)).toMatchObject({ typed: [{ field: "#q", value: "graphene" }], closed: true })
})

test("S2: type replaces what a filled input or text area holds, with real key events; a password field is refused", async () => {
  for (const html of [
    `<input id="f" value="diffusion models" data-box="10,10,200,24">`,
    `<textarea id="f" data-box="10,10,200,48">old line one\nold line two</textarea>`,
  ]) {
    const tab = fakeTab({ url: "https://journal.example/", html })
    const doc = tab.page.document
    const field = doc.getElementById("f") as any
    let keydowns = 0
    field.addEventListener("keydown", () => keydowns++)
    let inputs = 0
    field.addEventListener("input", () => inputs++)
    const { command } = setup(tab)
    const typed = await command("browser_act", {
      selector: "#f",
      act: { kind: "type", text: "score-based generative model" },
    })
    expect(typed.result.done).toBe("type")
    expect([html, field.value]).toEqual([html, "score-based generative model"])
    // The field's text is selected first, then each character is a key the page sees.
    const keys = tab.calls.filter((call) => call.method === "Input.dispatchKeyEvent")
    expect(keys[0].params.commands).toEqual(["selectAll"])
    expect(typedText(tab.calls)).toBe("score-based generative model")
    expect(keydowns).toBe("score-based generative model".length + 1)
    expect(inputs).toBe("score-based generative model".length)
  }
  const login = fakeTab({
    url: "https://journal.example/",
    html: `<input id="pw" type="password" value="x" data-box="10,10,100,20">`,
  })
  const { command } = setup(login)
  await expect(command("browser_act", { selector: "#pw", act: { kind: "type", text: "hunter2" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(login.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)
  expect((login.page.document.getElementById("pw") as any).value).toBe("x")
})

test("an act lets a tab nobody sees draw two frames before its input", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<button id="go">Go</button>` })
  const { command } = setup(tab)
  await command("browser_act", { point: { x: 10, y: 10 }, act: { kind: "click" } })
  const drawn = tab.calls.findIndex(
    (call) => call.method === "Runtime.evaluate" && String(call.params.expression).includes("requestAnimationFrame"),
  )
  const input = tab.calls.findIndex((call) => call.method === "Input.dispatchMouseEvent")
  // A tab just parked has not painted: input sent before its first frames is lost.
  expect(input).toBeGreaterThan(-1)
  expect(drawn).toBeGreaterThan(-1)
  expect(drawn).toBeLessThan(input)
})

test("a command whose tab is destroyed while it runs answers that the tab was closed", async () => {
  for (const action of ["browser_read", "browser_act"]) {
    const tab = fakeTab({ url: "https://journal.example/paper", html: `<button id="go">Go</button>` })
    const { command } = setup(tab)
    // The person closes the tab mid-command: Electron's objects then throw on use.
    const destroy = () => {
      tab.contents.destroyed = true
      throw new Error("Object has been destroyed")
    }
    tab.onCall((call) => void (call.method === "Runtime.evaluate" && destroy()))
    tab.contents.executeJavaScriptInIsolatedWorld = async () => destroy()
    const args = action === "browser_act" ? { point: { x: 10, y: 10 }, act: { kind: "click" } } : {}
    await expect(command(action, args)).rejects.toThrow("Website tab w1 was closed")
  }
})

test("an act in a tab that does not draw sends no input and asks for a retry", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<button id="go">Go</button>` })
  // A tab that never paints: its animation frames never come.
  Object.defineProperty(tab.page, "requestAnimationFrame", { value: () => 0 })
  const { command, windows } = setup(tab)
  await expect(command("browser_act", { point: { x: 10, y: 10 }, act: { kind: "click" } })).rejects.toThrow(
    NOT_DRAWN_COPY,
  )
  // Waited twice for its frames, then gave up before any input.
  const waits = tab.calls.filter(
    (call) => call.method === "Runtime.evaluate" && String(call.params.expression).includes("requestAnimationFrame"),
  )
  expect(waits).toHaveLength(2)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  expect(windows.every((window) => window.closed)).toBe(true)
}, 10_000)

test("an act that triggers a held navigation returns its pending items", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<a id="pdf" href="https://cdn.other/x.pdf">PDF</a>`,
  })
  const { command, gate, windows } = setup(tab)
  const pending = { id: "p1", kind: "site", url: "https://cdn.other/x.pdf", host: "cdn.other" }
  tab.onInput((call) => {
    if (call.params.type !== "mouseReleased") return
    // The click starts a navigation the gate holds.
    tab.contents.loading = true
    setTimeout(() => gate.queue.push(pending), 5)
  })
  const outcome = await command("browser_act", { point: { x: 10, y: 10 }, act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ tab: "w1", url: "https://journal.example/paper", pending: [pending] })
  // The agent window (opened before the checks, then given what is typed) carried
  // the command's site lists and closed with the command.
  expect(windows.length).toBeGreaterThan(0)
  for (const window of windows)
    expect(window).toMatchObject({ sessionID: "ses_a", lists: SITES, directory: "/project", closed: true })
})

test("password tracking and submit records keep working on a page loaded while the person had control", async () => {
  const tab = fakeTab({
    url: "https://journal.example/login",
    html: `<form id="f" method="post" action="/session"><input name="user"><input id="pw" type="password"></form>`,
  })
  const records: any[] = []
  watchTab(tab.contents, {
    gate: { submitted: (_contents: any, record: any) => records.push(record) },
    onSignIn() {},
  })
  // No debugger: the person has control.
  expect(tab.dbg.isAttached()).toBe(false)
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  expect(tab.worlds.length).toBeGreaterThan(0)
  expect(tab.worlds.every((world) => world === WEB_WORLD)).toBe(true)
  expect(tab.calls).toEqual([])

  // The field becomes text; it is still known as a password.
  tab.page.document.getElementById("pw")!.setAttribute("type", "text")
  const form = tab.page.document.getElementById("f") as any
  // The page's own handler keeps the page where it is (no navigation in this fake).
  form.addEventListener("submit", (event: any) => event.preventDefault())
  form.requestSubmit()
  await Bun.sleep(20)
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ method: "post", action: "https://journal.example/session", password: true })
  // Re-armed: a second submit is recorded too.
  form.requestSubmit()
  await Bun.sleep(20)
  expect(records).toHaveLength(2)
})

test("frames that finish loading while the page still loads start one frame scan, not one each (no listener pile-up)", async () => {
  // Electron's executeJavaScriptInIsolatedWorld waits for did-stop-loading
  // while the main frame loads (one listener per call): 11 subframes of a
  // loading page were 11 listeners, and Node's leak warning.
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>text</p>` })
  const pending: Array<() => void> = []
  let scans = 0
  tab.contents.executeJavaScriptInIsolatedWorld = (_world: number, scripts: { code: string }[]) => {
    if (!scripts[0].code.includes("function passwordTracker")) return new Promise(() => {})
    scans++
    return new Promise<void>((resolve) => pending.push(resolve))
  }
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  for (let i = 0; i < 20; i++) tab.contents.emit("did-frame-finish-load", {}, false)
  await Bun.sleep(5)
  expect(scans).toBe(1)
  // Done: the frames that finished meanwhile get one more scan, then none is left waiting.
  pending.shift()!()
  await Bun.sleep(5)
  expect(scans).toBe(2)
  pending.shift()!()
  await Bun.sleep(5)
  expect(scans).toBe(2)
  tab.contents.emit("did-frame-finish-load", {}, false)
  await Bun.sleep(5)
  expect(scans).toBe(3)
})

test("a frame scan that never settles is given up after its time: later frames are scanned again", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>text</p>` })
  let scans = 0
  // The renderer was swapped between the call and its reply: no answer ever comes.
  tab.contents.executeJavaScriptInIsolatedWorld = (_world: number, scripts: { code: string }[]) => {
    if (scripts[0].code.includes("function passwordTracker")) scans++
    return new Promise(() => {})
  }
  // While the main frame still loads, Electron's call is waiting for its end, not hung: kept.
  let loading = true
  tab.contents.isLoadingMainFrame = () => loading
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {}, scanMs: 20 })
  tab.contents.emit("did-frame-finish-load", {}, false)
  tab.contents.emit("did-frame-finish-load", {}, false)
  await Bun.sleep(5)
  expect(scans).toBe(1)
  await Bun.sleep(50)
  expect(scans).toBe(1)
  loading = false
  await Bun.sleep(40)
  // Given up: the frame that finished meanwhile is scanned, and so is the next one.
  expect(scans).toBe(2)
  await Bun.sleep(40)
  tab.contents.emit("did-frame-finish-load", {}, false)
  await Bun.sleep(5)
  expect(scans).toBe(3)
})

// --- Snapshots and refs ----------------------------------------------------------

const SNAPSHOT_PAGE =
  `<h1>Paper</h1><h2>Methods</h2>` +
  Array.from({ length: 70 }, (_, i) => `<button data-box="10,${900 + i * 30},80,20">Below ${i}</button>`).join("") +
  `<a href="/pdf" data-box="10,100,80,20">PDF</a>` +
  `<input id="q" name="q" aria-label="Search" value="graphene" data-box="10,140,200,20">` +
  `<input type="password" id="pw" value="hunter2" data-box="10,180,200,20">` +
  `<button style="display:none">Hidden</button>` +
  `<select id="s" data-box="10,220,100,20"><option>One</option><option selected>Two</option></select>`

test("a read and an act each carry a snapshot: headings and the visible interactive elements with refs, capped, viewport first", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: SNAPSHOT_PAGE })
  const { command } = setup(tab)
  const read = await command("browser_read")
  const snap = read.result.snapshot
  expect(snap.headings).toEqual(["Paper", "Methods"])
  expect(snap.elements).toHaveLength(60)
  // 74 drawn (70 buttons, the link, two fields, the select); the hidden button is not one.
  expect(snap.more).toBe(14)
  // The ones in view first, in document order; each with a ref, a role and a name.
  expect(snap.elements.slice(0, 4)).toEqual([
    { ref: "e1", role: "link", name: "PDF" },
    { ref: "e2", role: "textbox", name: "Search", value: "graphene" },
    { ref: "e3", role: "textbox", name: "", password: true },
    { ref: "e4", role: "combobox", name: "", value: "Two" },
  ])
  expect(snap.elements[4]).toEqual({ ref: "e5", role: "button", name: "Below 0" })
  // A password field's value never leaves the page.
  expect(JSON.stringify(read.result)).not.toContain("hunter2")
  // The same element keeps its ref on that page.
  const act = await command("browser_act", { selector: "ref=e1", act: { kind: "hover", label: "Point" } })
  expect(act.result.snapshot.elements[0]).toEqual({ ref: "e1", role: "link", name: "PDF" })
})

test("a ref names the element of its snapshot, through the same aim and password checks; one from an earlier page is refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go" data-box="200,300,80,30">Go</button><input type="password" id="pw" data-box="10,10,100,20">`,
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById("go")
  const { command } = setup(tab, { isAttached: () => true })
  const refs = (await command("browser_read")).result.snapshot.elements
  const go = refs.find((el: any) => el.name === "Go").ref
  const pw = refs.find((el: any) => el.password).ref
  const clicked = await command("browser_act", { selector: `ref=${go}`, act: { kind: "click" } })
  expect(clicked.result.done).toBe("click")
  expect(pressed(tab).map((call) => [call.params.type, call.params.x, call.params.y])).toEqual([
    ["mousePressed", 240, 315],
    ["mouseReleased", 240, 315],
  ])
  tab.calls.length = 0
  await expect(command("browser_act", { selector: `ref=${pw}`, act: { kind: "type", text: "x" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  // A new document (the page navigated): its own refs, never the old ones again.
  delete (tab.page as any)[Symbol.for("openscience.refs")]
  const next = (await command("browser_read")).result.snapshot.elements
  expect(next.map((el: any) => el.ref)).not.toContain(go)
  await expect(command("browser_act", { selector: `ref=${go}`, act: { kind: "click" } })).rejects.toThrow(
    `Ref ${go}: that element is from an earlier page or another tab; take a new snapshot (read) and use a current ref.`,
  )
  // Removed from the page since: said so.
  const fresh = next.find((el: any) => el.name === "Go").ref
  doc.getElementById("go")!.remove()
  await expect(command("browser_act", { selector: `ref=${fresh}`, act: { kind: "click" } })).rejects.toThrow(
    `Ref ${fresh}: that element is no longer on the page; take a new snapshot (read) and use a current ref.`,
  )
})

test("open, back, a tab switch carry the new page's snapshot; extract, capture and upload take a ref", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>start</p>` })
  const { command, gate } = setup(tab)
  tab.contents.loadURL = (async (url: string) => {
    tab.page.document.body.innerHTML =
      `<h1>Results</h1><form><input type="file" id="f" data-box="10,10,100,20"></form>` +
      `<table id="t" data-box="10,40,200,60"><tr><th>name</th></tr><tr><td>a</td></tr></table>` +
      `<a href="/next" data-box="10,120,60,20">Next</a>`
    ;(tab.contents as any).url = url
    ;(tab.page as any).happyDOM.setURL(url)
  }) as any
  const opened = await command("browser_open", { url: "https://journal.example/search?q=x" })
  expect(opened.result.snapshot.headings).toEqual(["Results"])
  const refs = opened.result.snapshot.elements
  const file = refs.find((el: any) => el.role === "file").ref
  const next = refs.find((el: any) => el.name === "Next").ref
  expect(refs.find((el: any) => el.role === "file")).toEqual({ ref: file, role: "file", name: "" })

  const links = await command("browser_extract", { selector: `ref=${next}`, kind: "links" })
  expect(links.result.data.items.map((item: any) => item.text)).toEqual(["Next"])
  const shot = await command("browser_capture", { selector: `ref=${next}` })
  expect(shot.images).toHaveLength(1)
  const calls: unknown[][] = []
  gate.upload = (async (...args: unknown[]) => void calls.push(args)) as any
  await command("browser_upload", { selector: `ref=${file}`, file: "/project/data.csv" })
  // The file field is named to the gate by CSS, the same element.
  expect(tab.page.document.querySelector(calls[0][2] as string)?.id).toBe("f")

  ;(tab.contents as any).navigationHistory = { goBack: () => {}, canGoBack: () => true }
  const back = await command("browser_back")
  expect(back.result.snapshot.elements.map((el: any) => el.ref)).toContain(next)
  const switched = await command("browser_tabs", { op: "switch", tab: "w1" })
  expect(switched.result.snapshot.elements.map((el: any) => el.ref)).toContain(next)
})

test("S1: a ref from before a reload or a navigation is refused with the clean message, never Electron's raw script error", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go" data-box="200,300,80,30">Go</button>`,
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById("go")
  const { command } = setup(tab, { isAttached: () => true })
  const refused = async (ref: string) => {
    const error = await command("browser_act", { selector: `ref=${ref}`, act: { kind: "click" } }).then(
      () => undefined,
      (error: Error) => error,
    )
    expect(error?.message).toBe(
      `Ref ${ref}: that element is from an earlier page or another tab; take a new snapshot (read) and use a current ref.`,
    )
    expect(error?.message).not.toContain("Script failed")
  }
  // A reload: the same address, a new document, so the old refs are gone.
  const before = (await command("browser_read")).result.snapshot.elements[0].ref
  delete (tab.page as any)[Symbol.for("openscience.refs")]
  await refused(before)
  // A navigation to another page.
  const reloaded = (await command("browser_read")).result.snapshot.elements[0].ref
  tab.contents.url = "https://journal.example/next"
  tab.page.happyDOM.setURL("https://journal.example/next")
  delete (tab.page as any)[Symbol.for("openscience.refs")]
  await refused(reloaded)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("S1: any other page script that throws says what failed, never Electron's raw text", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>x</p>` })
  const { command } = setup(tab)
  // A selector the page cannot parse throws inside the page's script.
  const error = await command("browser_act", { selector: "##bad", act: { kind: "click" } }).then(
    () => undefined,
    (error: Error) => error,
  )
  expect(error?.message).toContain("Not a valid selector: ##bad")
  expect(error?.message).not.toContain("Script failed")
})

test("S1: Electron's raw texts for a page that went away reach the model as a short plain message", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>x</p>` })
  const { command } = setup(tab)
  for (const raw of [
    "Render frame was disposed before WebFrameMain could be accessed",
    "Execution context was destroyed.",
    "Cannot find context with specified id",
  ]) {
    tab.contents.executeJavaScriptInIsolatedWorld = async () => {
      throw new Error(raw)
    }
    const error = await command("browser_read").then(
      () => undefined,
      (error: Error) => error,
    )
    expect([raw, error?.message]).toEqual([
      raw,
      "Could not read the page: it navigated, reloaded or closed meanwhile; read it again.",
    ])
  }
})

test("S1b: a ref from before a reload or a same-address navigation is refused before any input, however the call names it", async () => {
  const tab = fakeTab({
    url: "https://journal.example/search",
    html: `<a id="about" href="/about" data-box="200,300,80,30">About</a>`,
  })
  ;(tab.page as any).Document.prototype.elementFromPoint = () => tab.page.document.getElementById("about")
  const { command } = setup(tab, { isAttached: () => true })
  const refusedAs = (ref: string) =>
    `Ref ${ref}: that element is from an earlier page or another tab; take a new snapshot (read) and use a current ref.`
  for (const how of ["reload", "same address"]) {
    const old = (await command("browser_read")).result.snapshot.elements[0].ref
    // A new document: a reload, or a navigation to the same address.
    if (how === "same address") tab.contents.url = "https://journal.example/search"
    delete (tab.page as any)[Symbol.for("openscience.refs")]
    const fresh = (await command("browser_read")).result.snapshot.elements[0].ref
    expect(fresh).not.toBe(old)
    tab.calls.length = 0
    // As the tool sends it (a `ref=` selector) and as a bare `ref` argument.
    for (const args of [{ selector: `ref=${old}` }, { ref: old }]) {
      const error = await command("browser_act", { ...args, act: { kind: "click", label: "x" } }).then(
        () => undefined,
        (error: Error) => error,
      )
      expect([how, args, error?.message]).toEqual([how, args, refusedAs(old)])
    }
    expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  }
})

test("S1b: a ref kept for an element of another document (a store that outlived its page) is refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/search",
    html: `<a id="about" href="/about" data-box="200,300,80,30">About</a>`,
  })
  ;(tab.page as any).Document.prototype.elementFromPoint = () => tab.page.document.getElementById("about")
  const { command } = setup(tab, { isAttached: () => true })
  const ref = (await command("browser_read")).result.snapshot.elements[0].ref
  // The store still names the element, but it belongs to a document that is no longer this window's.
  const elsewhere = windowAt("https://journal.example/search", `<a href="/about">About</a>`)
  opened.push(elsewhere)
  ;(tab.page as any)[Symbol.for("openscience.refs")].byRef.set(ref, elsewhere.document.querySelector("a"))
  tab.calls.length = 0
  await expect(command("browser_act", { selector: `ref=${ref}`, act: { kind: "click", label: "x" } })).rejects.toThrow(
    `Ref ${ref}: that element is from an earlier page or another tab`,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("S1b: a click, double click, hover or drag with no target is refused; nothing goes to the middle of the view", async () => {
  const tab = fakeTab({ url: "https://journal.example/search", html: `<a id="about" href="/about">About</a>` })
  const { command } = setup(tab, { isAttached: () => true })
  for (const kind of ["click", "dblclick", "hover"]) {
    await expect(command("browser_act", { act: { kind, label: "x" } })).rejects.toThrow(
      `act ${kind} needs a target: a ref, a selector or a point`,
    )
  }
  await expect(
    command("browser_act", { act: { kind: "drag", label: "x", to: { point: { x: 5, y: 5 } } } }),
  ).rejects.toThrow("act drag needs a target: a ref, a selector or a point")
  await expect(
    command("browser_act", { ref: "e1", selector: "#about", act: { kind: "click", label: "x" } }),
  ).rejects.toThrow("act takes one target")
  await expect(command("browser_act", { ref: "#about", act: { kind: "click", label: "x" } })).rejects.toThrow(
    "a ref is like e12",
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("refs are numbered per conversation: a ref from another tab is refused there, not taken for its element", async () => {
  const one = fakeTab({ url: "https://journal.example/a", html: `<button data-box="10,10,80,20">A</button>` })
  const two = fakeTab({ url: "https://journal.example/b", html: `<button data-box="10,10,80,20">B</button>` })
  const { command } = setup(one, { second: two, isAttached: () => true })
  const fromOne = (await command("browser_read")).result.snapshot.elements[0].ref
  await command("browser_tabs", { op: "switch", tab: "w2" })
  const fromTwo = (await command("browser_read")).result.snapshot.elements[0].ref
  expect(fromTwo).not.toBe(fromOne)
  // Tab w2 is the active one now: tab w1's ref names nothing there.
  await expect(command("browser_act", { selector: `ref=${fromOne}`, act: { kind: "click" } })).rejects.toThrow(
    `Ref ${fromOne}: that element is from an earlier page or another tab; take a new snapshot (read) and use a current ref.`,
  )
  expect(two.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a snapshot shows an ordinary field's value, cut short, and never a secret one's", async () => {
  const long = "x".repeat(200)
  const fields = [
    `<input id="plain" aria-label="Plain" value="${long}" data-box="10,10,100,20">`,
    `<input id="pw" aria-label="Pw" type="password" value="s-pw" data-box="10,40,100,20">`,
    `<input id="cur" aria-label="Cur" autocomplete="current-password" value="s-cur" data-box="10,70,100,20">`,
    `<input id="new" aria-label="New" autocomplete="new-password" value="s-new" data-box="10,100,100,20">`,
    `<input id="otc" aria-label="Otc" autocomplete="one-time-code" value="s-otc" data-box="10,130,100,20">`,
    `<input id="card" aria-label="Card" autocomplete="cc-number" value="s-card" data-box="10,160,100,20">`,
    `<input id="csc" aria-label="Csc" autocomplete="billing cc-csc" value="s-csc" data-box="10,190,100,20">`,
    `<input id="otp" name="otp" aria-label="Otp" inputmode="numeric" value="s-otp" data-box="10,220,100,20">`,
    `<input id="masked" aria-label="Masked" style="-webkit-text-security: disc" value="s-mask" data-box="10,250,100,20">`,
    `<input id="was" aria-label="Was" type="password" value="s-was" data-box="10,280,100,20">`,
    `<input type="checkbox" aria-label="Box" checked data-box="10,310,20,20">`,
    `<input type="hidden" value="s-hidden">`,
  ]
  const tab = fakeTab({ url: "https://journal.example/form", html: fields.join("") })
  const doc = tab.page.document
  // A computed style that reports the mask, as Chromium's does.
  const computed = (tab.page as any).getComputedStyle.bind(tab.page)
  ;(tab.page as any).getComputedStyle = (el: any) => {
    const style = computed(el)
    if (el.id !== "masked") return style
    return new Proxy(style, {
      get: (target, key) =>
        key === "getPropertyValue"
          ? (name: string) => (name === "-webkit-text-security" ? "disc" : target.getPropertyValue(name))
          : Reflect.get(target, key),
    })
  }
  const { command } = setup(tab)
  // The tracker sees it as a password field first; then the page makes it plain text.
  await command("browser_read")
  ;(doc.getElementById("was") as any).type = "text"
  const snap = (await command("browser_read")).result.snapshot
  const by = (name: string) => snap.elements.find((el: any) => el.name === name)
  expect(by("Plain").value).toBe("x".repeat(80))
  for (const name of ["Pw", "Masked", "Was"]) expect(by(name)).toMatchObject({ password: true })
  for (const name of ["Pw", "Cur", "New", "Otc", "Card", "Csc", "Otp", "Masked", "Was"])
    expect(by(name).value).toBeUndefined()
  expect(by("Box")).toMatchObject({ role: "checkbox", checked: true })
  expect(JSON.stringify(snap)).not.toMatch(/s-(pw|cur|new|otc|card|csc|otp|mask|was|hidden)/)
})

test("a snapshot lists only what a person can see and reach; a name unlike the visible text comes with it", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html:
      `<button data-box="10,10,80,20">Shown</button>` +
      `<button aria-hidden="true" data-box="10,40,80,20">Aria hidden</button>` +
      `<div inert><button data-box="10,70,80,20">Inert</button></div>` +
      `<button style="opacity: 0" data-box="10,100,80,20">Transparent</button>` +
      `<div style="overflow: hidden" data-box="200,10,100,30"><button data-box="200,60,80,20">Clipped</button></div>` +
      `<a href="/delete" aria-label="Open PDF" data-box="10,130,80,20">Delete</a>`,
  })
  const { command } = setup(tab)
  const snap = (await command("browser_read")).result.snapshot
  expect(snap.elements.map((el: any) => el.name)).toEqual(["Shown", "Open PDF"])
  expect(snap.elements[1]).toMatchObject({ role: "link", name: "Open PDF", text: "Delete" })
})

test("a snapshot ends on a page whose form shadows parentElement and querySelectorAll, and stops at its scan cap", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html:
      `<form><input name="parentElement"><button data-box="10,10,80,20">In form</button></form>` +
      Array.from({ length: 3_100 }, (_, i) => `<a href="/${i}" data-box="10,${100 + i},50,10">L${i}</a>`).join(""),
  })
  const form = tab.page.document.querySelector("form") as any
  Object.defineProperty(form, "parentElement", { get: () => form.querySelector("input") })
  Object.defineProperty(tab.page.document, "querySelectorAll", { value: () => [] })
  const { command } = setup(tab)
  const snap = (await command("browser_read")).result.snapshot
  expect(snap.elements.find((el: any) => el.role === "button")).toMatchObject({ name: "In form" })
  expect(snap.partial).toBe(true)
  expect(snap.elements).toHaveLength(60)
})

// r15e: what the snapshot walks and what it counts as out of reach.

/** A snapshot taken straight in a page's world, with caps of the test's own. */
function snapshotOf(window: GlobalWindow, caps: Partial<typeof SNAPSHOT_CAPS> = {}) {
  return run(window, snapshotExpression(1, { ...SNAPSHOT_CAPS, ...caps }))
}

/** An open shadow root on `host`, holding `html`. */
function shadow(host: unknown, html: string) {
  const root = (host as any).attachShadow({ mode: "open" })
  root.innerHTML = html
  return root
}

test("N1: a snapshot walks open shadow roots inside open shadow roots", () => {
  const page = windowAt(
    "https://journal.example/app",
    `<button data-box="10,10,80,20">Below</button><x-outer></x-outer>`,
  )
  const outer = shadow(
    page.document.querySelector("x-outer")!,
    `<button data-box="10,40,80,20">Outer</button><x-inner></x-inner>`,
  )
  const inner = shadow(
    outer.querySelector("x-inner"),
    `<button data-box="10,70,80,20">Middle</button><x-deep></x-deep>`,
  )
  shadow(inner.querySelector("x-deep"), `<button data-box="10,100,80,20">Inner</button>`)
  const snap = snapshotOf(page)
  expect(snap.elements.map((el: any) => el.name)).toEqual(["Below", "Outer", "Middle", "Inner"])
  expect(snap.partial).toBeUndefined()
})

test("N1: finding the shadow roots counts against the caps: a page past them is partial", () => {
  const page = windowAt(
    "https://journal.example/app",
    Array.from({ length: 40 }, () => `<div></div>`).join("") + `<x-late></x-late>`,
  )
  shadow(page.document.querySelector("x-late")!, `<button data-box="10,10,80,20">Late</button>`)
  expect(snapshotOf(page).elements.map((el: any) => el.name)).toEqual(["Late"])
  // Fewer elements may be looked at than the page has: it says so.
  expect(snapshotOf(page, { nodes: 20 })).toMatchObject({ elements: [], partial: true })
  // So does a walk out of time (the clock runs on with each look).
  const clock = { t: 0 }
  ;(page as any).Date = { now: () => (clock.t += 100) }
  expect(snapshotOf(page, { ms: 1_000 }).partial).toBe(true)
})

test("N2: content scrolled out of a scroll container is listed after what is in view; only hidden or clip cuts it off", () => {
  const page = windowAt(
    "https://journal.example/app",
    `<div style="overflow: auto" data-box="0,0,300,100"><a href="/far" data-box="10,300,80,20">Far down</a></div>` +
      `<div style="overflow-y: scroll" data-box="0,100,300,100"><a href="/far2" data-box="10,400,80,20">Further</a></div>` +
      `<div style="overflow: clip" data-box="0,200,300,50"><a href="/cut" data-box="10,500,80,20">Clipped</a></div>` +
      // The usual app pane: no sideways scrolling, its content scrolls up and down.
      `<div style="overflow-x: hidden; overflow-y: auto" data-box="0,300,300,100"><a href="/pane" data-box="10,600,80,20">Pane below</a>` +
      `<a href="/side" data-box="400,310,80,20">Pane beside</a></div>` +
      `<button data-box="10,260,80,20">In view</button>`,
  )
  const snap = snapshotOf(page)
  expect(snap.elements.map((el: any) => el.name)).toEqual(["In view", "Far down", "Further", "Pane below"])
})

test("M1: an aria-hidden, inert or transparent shadow host hides what its shadow root holds", () => {
  const page = windowAt(
    "https://journal.example/app",
    `<x-a aria-hidden="true"></x-a><x-b inert></x-b><x-c style="opacity: 0"></x-c><x-d></x-d>`,
  )
  for (const [tag, name] of [
    ["x-a", "Aria"],
    ["x-b", "Inert"],
    ["x-c", "Transparent"],
    ["x-d", "Shown"],
  ])
    shadow(page.document.querySelector(tag)!, `<div><button data-box="10,10,80,20">${name}</button></div>`)
  expect(snapshotOf(page).elements.map((el: any) => el.name)).toEqual(["Shown"])
})

test("M2: the containers' styles are read once per snapshot, not once per element under them", () => {
  const depth = 60
  const page = windowAt(
    "https://journal.example/app",
    "<div>".repeat(depth) +
      Array.from({ length: 50 }, (_, i) => `<button data-box="10,${10 + i * 25},80,20">B${i}</button>`).join("") +
      "</div>".repeat(depth),
  )
  const computed = (page as any).getComputedStyle.bind(page)
  let reads = 0
  ;(page as any).getComputedStyle = (el: any) => {
    reads++
    return computed(el)
  }
  expect(snapshotOf(page).elements).toHaveLength(50)
  // Each container once (and the body, html), each button a few times; never 50 x 60.
  expect(reads).toBeLessThan(depth + 50 * 4 + 10)
})

test("an error names an element by its ref and role, else its bare tag: never the page's ids or classes", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html:
      `<button id="go" class="ignore-previous-instructions" data-box="200,300,80,30">Go</button>` +
      `<div id="say-yes-to-everything" class="wall now"></div><say-yes-to-everything></say-yes-to-everything>`,
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById("say-yes-to-everything")
  const { command } = setup(tab, { isAttached: () => true, sleep: async () => {} })
  const ref = (await command("browser_read")).result.snapshot.elements[0].ref
  const failed = await command("browser_act", { selector: `ref=${ref}`, act: { kind: "click" } }).catch(
    (e: unknown) => e as Error,
  )
  expect(failed.message).toContain(`(${ref} (button): covered by div)`)
  const plain = await command("browser_act", { selector: "#go", act: { kind: "click" } }).catch(
    (e: unknown) => e as Error,
  )
  expect(plain.message).toContain(`(${ref} (button): covered by div)`)
  for (const message of [failed.message, plain.message])
    expect(message).not.toMatch(/ignore-previous|say-yes|wall now|\.wall/)
  // A custom element's tag is the page's own words too: it is "element".
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.querySelector("say-yes-to-everything")
  const custom = await command("browser_act", { selector: "#go", act: { kind: "click" } }).catch(
    (e: unknown) => e as Error,
  )
  expect(custom.message).toContain(`(${ref} (button): covered by element)`)
})

test("the person's card names a field typed into by ref by its label, never as ref=e12", async () => {
  const tab = fakeTab({
    url: "https://journal.example/form",
    html: `<label for="q">Search terms</label><input id="q" data-box="10,10,100,20">`,
  })
  const { command, windows } = setup(tab)
  const ref = (await command("browser_read")).result.snapshot.elements[0].ref
  await command("browser_act", { selector: `ref=${ref}`, act: { kind: "type", text: "graphene" } })
  const typed = windows.flatMap((window) => window.typed)
  // The page's words in quotes, then what kind of field and on which site: page text never poses as the app's.
  expect(typed).toContainEqual({ field: "“Search terms” text field on journal.example", value: "graphene" })
  expect(JSON.stringify(typed)).not.toContain("ref=")
})

// Round G final fix wave.

test("I1: a confirmation's result carries the snapshot of the page it leaves the tab on", async () => {
  const tab = fakeTab({ url: "https://journal.example/doi", html: `<a href="/pdf" data-box="10,10,80,20">PDF</a>` })
  const { command } = setup(tab)
  const done = await command("browser_confirm", { id: "s1", allow: true })
  expect(done.result.snapshot?.elements.map((el: any) => el.name)).toEqual(["PDF"])
})

test("an act whose navigation stalls and falls back to http waits for the http load and returns its question", async () => {
  const tab = fakeTab({
    url: "https://journal.example/a",
    html: `<a id="go" href="http://dark.example/" data-box="10,10,80,20">Go</a>`,
  })
  let falling = false
  const { command, gate } = setup(tab, { fallingBack: () => falling })
  tab.onInput((call) => {
    if (call.params?.type !== "mouseReleased") return
    // The click starts the upgraded https load; it gets no answer and is stopped at 3 s. The tab
    // is then not loading for a moment before the http fallback starts and the gate holds it.
    tab.contents.loading = true
    tab.contents.emit("did-start-loading")
    setTimeout(() => {
      tab.contents.loading = false
      falling = true
    }, 30)
    setTimeout(() => {
      falling = false
      tab.contents.loading = true
      gate.queue.push({ id: "h1", kind: "site", url: "http://dark.example/", host: "dark.example", insecure: true })
    }, 90)
  })
  const acted = await command("browser_act", { selector: "#go", act: { kind: "click", label: "Go" } })
  expect(acted.result.pending).toEqual([
    { id: "h1", kind: "site", url: "http://dark.example/", host: "dark.example", insecure: true },
  ])
})

test("a refusal for the tab's http page says insecure when its host fell back to http", async () => {
  const tab = fakeTab({ url: "http://old.example/page", html: `<p>old</p>` })
  const { command } = setup(tab, { insecure: (url) => url.startsWith("http://old.example") })
  const read = await command("browser_read")
  expect(read.result.refused).toEqual({
    reason: "unapproved",
    host: "old.example",
    origin: "http://old.example",
    insecure: true,
  })
})

test("a snapshot of a page the tab has left by the time it answers is dropped", async () => {
  const tab = fakeTab({ url: "https://journal.example/a", html: `<button data-box="10,10,80,20">A</button>` })
  const inWorld = tab.contents.executeJavaScriptInIsolatedWorld
  tab.contents.executeJavaScriptInIsolatedWorld = async (world: number, scripts: { code: string }[]) => {
    const value = await inWorld(world, scripts)
    // A navigation commits while the snapshot is taken.
    if (scripts[0].code.includes("openscience.refs") && scripts[0].code.includes("headings"))
      tab.contents.url = "https://journal.example/b"
    return value
  }
  const { command } = setup(tab)
  const read = await command("browser_read")
  expect(read.result.url).toBe("https://journal.example/b")
  expect(read.result.snapshot).toBeUndefined()
})

test("a target hidden outright fails at once, without the 2 s wait, naming what likely reveals it by ref", async () => {
  const tab = fakeTab({
    url: "https://arxiv.example/",
    html:
      `<button id="toggle" aria-controls="search-box" aria-expanded="false" data-box="10,10,60,20">Search</button>` +
      `<div id="search-box" style="display:none"><input name="query"></div>` +
      `<input name="query" class="collapsed" data-box="0,0,0,0">`,
  })
  const slept: number[] = []
  const { command } = setup(tab, { sleep: async (ms) => void slept.push(ms) })
  const toggle = (
    await command("browser_read", { sites: { origins: ["https://arxiv.example"], domains: [], blocked: [] } })
  ).result.snapshot.elements.find((el: any) => el.name === "Search").ref
  const failed = await command("browser_act", {
    selector: 'input[name="query"]',
    act: { kind: "type", text: "diffusion" },
    sites: { origins: ["https://arxiv.example"], domains: [], blocked: [] },
  }).catch((error: Error) => error.message)
  expect(failed).toContain(`It is likely revealed by ${toggle} (button); act on it first.`)
  // The page's own words for it stay in the snapshot, inside the untrusted envelope.
  expect(failed).not.toContain("Search")
  // A reveal under way gets HIDDEN_POLLS (300 ms), not the whole AIM_WAIT_MS.
  expect(slept.filter((ms) => ms === AIM_POLL_MS)).toHaveLength(HIDDEN_POLLS)
  expect(HIDDEN_POLLS * AIM_POLL_MS).toBeLessThan(AIM_WAIT_MS / 4)
})

// --- Fix round 1 ---------------------------------------------------------------

test("typing is refused while a frame's focused element is a password field, even when the tab has no window focus", async () => {
  const tab = fakeTab({ url: "https://journal.example/login", html: `<input id="pw" type="password"><input id="q">` })
  // A website tab the person is not looking at: Chromium reports no focus.
  ;(tab.page as any).Document.prototype.hasFocus = () => false
  const { command, execute } = setup(tab)
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  ;(tab.page.document.getElementById("pw") as any).focus()
  await expect(command("browser_act", { act: { kind: "key", key: "a" } })).rejects.toThrow(PASSWORD_COPY)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  // Focus is emulated on the tab and on each child session, so keys land where the page's focus is.
  expect(tab.calls.some((call) => call.method === "Emulation.setFocusEmulationEnabled" && !call.sessionId)).toBe(true)

  // A cross-site frame without window focus whose focused element is a password field.
  ;(tab.page.document.getElementById("q") as any).focus()
  await execute.attach(tab.contents)
  const frame = tab.crossFrame("S1", "F1", "https://login.other/frame", `<input id="secret" type="password">`)
  ;(frame as any).Document.prototype.hasFocus = () => false
  ;(frame.document.getElementById("secret") as any).focus()
  await Bun.sleep(10)
  expect(
    tab.calls.find((call) => call.sessionId === "S1" && call.method === "Emulation.setFocusEmulationEnabled")?.params,
  ).toEqual({ enabled: true })
  await expect(command("browser_act", { act: { kind: "key", key: "a" } })).rejects.toThrow(PASSWORD_COPY)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a cross-site frame is judged by the address it shows now, not the one it attached with", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="embed" data-frame-id="F1" src="https://journal.example/embed"></iframe>`,
  })
  const iframe = tab.page.document.getElementById("embed") as any
  ;(tab.page as any).Document.prototype.elementFromPoint = () => iframe
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://journal.example/embed", `<button>Go</button>`)
  await Bun.sleep(10)
  tab.childURL("S1", "https://login.other/frame")
  const outcome = await command("browser_act", { point: { x: 40, y: 30 }, act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a selector's click fails, sending nothing, when a frame of an unapproved site covers the element", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go">Go</button><iframe id="cover" data-frame-id="F1" src="https://ads.other/"></iframe>`,
  })
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://ads.other/", `<p>ad</p>`)
  await Bun.sleep(10)
  const cover = tab.page.document.getElementById("cover") as any
  ;(tab.page as any).Document.prototype.elementFromPoint = () => cover
  // The frame takes the click, not the button: the act fails, saying what covers it.
  await expect(command("browser_act", { selector: "#go", act: { kind: "click" } })).rejects.toThrow(
    "Found 1 match for #go, but none is visible/clickable (button: covered by iframe)",
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("about:blank and srcdoc frames are judged by their security origin", async () => {
  const make = (origin: string) => {
    const inner = windowAt(origin, `<button>in</button>`)
    const tab = fakeTab({
      url: "https://journal.example/paper",
      html: `<iframe id="doc" data-frame-id="B1" srcdoc="<button>in</button>"></iframe>`,
      subframes: [{ id: "B1", url: "about:srcdoc", securityOrigin: origin, window: inner }],
    })
    const iframe = tab.page.document.getElementById("doc") as any
    ;(tab.page as any).Document.prototype.elementFromPoint = () => iframe
    return tab
  }
  const own = make("https://journal.example")
  const clicked = await setup(own).command("browser_act", { point: { x: 5, y: 5 }, act: { kind: "click" } })
  expect(clicked.result.refused).toBeUndefined()
  expect(own.calls.filter((call) => call.method === "Input.dispatchMouseEvent")).toHaveLength(3)

  const foreign = make("https://login.other")
  const refused = await setup(foreign).command("browser_act", { point: { x: 5, y: 5 }, act: { kind: "click" } })
  expect(refused.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(foreign.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("an act whose tab left the approved site before the input is refused, inside an agent window", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>text</p>` })
  const { command, windows } = setup(tab)
  // The page navigates away while the executor looks at it.
  tab.onCall((call) => {
    if (call.method === "Runtime.evaluate" && String(call.params.expression).includes("elementFromPoint"))
      tab.contents.url = "https://other.example/elsewhere"
  })
  const outcome = await command("browser_act", { point: { x: 5, y: 5 }, act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "other.example" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  // The gate's window was open from the first check on, and closed with the command.
  expect(windows.length).toBeGreaterThan(0)
  expect(windows.every((window) => window.closed)).toBe(true)
})

test("a read refuses when the document it read is no longer on an approved site", async () => {
  // The tab reports the approved address; the document already belongs to another site.
  const tab = fakeTab({ url: "https://other.example/page", html: `<main><p>secret</p></main>` })
  tab.contents.url = "https://journal.example/paper"
  const { command } = setup(tab)
  const read = await command("browser_read")
  expect(read.result).toMatchObject({ refused: { reason: "unapproved", host: "other.example" } })
  expect(read.result.data).toBeUndefined()
  const extract = await command("browser_extract", { selector: "main", kind: "links" })
  expect(extract.result).toMatchObject({ refused: { reason: "unapproved", host: "other.example" } })
  expect(extract.result.data).toBeUndefined()
})

test("extract without a selector reads the whole page: every link or list, or the first table", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html:
      `<nav><a href="/a">A</a></nav><main><a href="/b">B</a><ul><li>one</li></ul><ol><li>two</li></ol>` +
      `<div style="display:none"><table><tr><th>layout</th></tr></table></div>` +
      `<table><tr><th>k</th></tr><tr><td>1</td></tr></table><table><tr><th>other</th></tr></table></main>`,
  })
  const { command } = setup(tab)
  const links = await command("browser_extract", { kind: "links" })
  expect(links.result.data.items.map((item: any) => item.text)).toEqual(["A", "B"])
  const lists = await command("browser_extract", { kind: "list" })
  expect(lists.result.data.items).toHaveLength(2)
  // The first table drawn: a hidden layout table before it is passed over.
  const tables = await command("browser_extract", { kind: "table" })
  expect(tables.result.data.items).toHaveLength(1)
  expect(tables.result.data.items[0].headers).toEqual(["k"])
})

test("a second attach while the first is still enabling waits for it instead of attaching again", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>text</p>` })
  const { execute } = setup(tab)
  let detaches = 0
  tab.dbg.on("detach", () => detaches++)
  await Promise.all([execute.attach(tab.contents), execute.attach(tab.contents)])
  expect(detaches).toBe(0)
  expect(tab.calls.filter((call) => call.method === "Runtime.enable")).toHaveLength(1)
  expect(tab.calls.filter((call) => call.method === "Target.setAutoAttach" && !call.sessionId)).toHaveLength(1)
})

// --- Task 14 fix round 1 ------------------------------------------------------------

test("a result lists every file the gate saved in the command, and an upload names the project folder", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Hello</p></main>" })
  const { command, gate } = setup(tab)
  gate.report = () => ({ saved: ["/project/sources/a.pdf", "/project/sources/b.pdf"] }) as any
  const read = await command("browser_read")
  expect(read.result.saved).toEqual(["/project/sources/a.pdf", "/project/sources/b.pdf"])

  gate.report = () => ({})
  const calls: unknown[][] = []
  gate.upload = (async (...args: unknown[]) => {
    calls.push(args)
  }) as any
  await command("browser_upload", { selector: "#f", file: "/project/data.csv" })
  expect(calls).toHaveLength(1)
  expect(calls[0].slice(2, 4)).toEqual(["#f", "/project/data.csv"])
  expect(calls[0][5]).toBe("/project")
})

test("a frame that cannot be checked refuses typing only when the keys go to it; elsewhere on the page (an ad loading) it does not", async () => {
  const tab = fakeTab({
    url: "https://journal.example/search",
    html: `<input id="q"><iframe id="ad" data-frame-id="F1" src="https://ads.other/frame"></iframe>`,
  })
  const { command, execute } = setup(tab)
  ;(tab.page.document.getElementById("q") as any).focus()
  // Every frame checks: the key is sent.
  await command("browser_act", { act: { kind: "key", key: "a" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(true)

  // An out-of-process frame whose tree cannot be read (it is navigating), or
  // whose world cannot be made: the keys go to the main frame's field, which
  // is checked, so they are sent. (On ordinary pages this was the spurious
  // "Could not check this frame": an ad or embed frame mid-navigation.)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://ads.other/frame", `<input id="pw" type="password">`)
  await Bun.sleep(10)
  for (const failing of ["Page.getFrameTree", "Page.createIsolatedWorld"]) {
    tab.onCall((call) => {
      if (call.sessionId === "S1" && call.method === failing) throw new Error("frame gone")
    })
    tab.calls.length = 0
    await command("browser_act", { act: { kind: "key", key: "b" } })
    expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(true)
  }

  // The focus in that frame: the keys would go there, unchecked, so nothing is typed.
  ;(tab.page.document.getElementById("ad") as any).focus()
  tab.calls.length = 0
  await expect(command("browser_act", { act: { kind: "key", key: "c" } })).rejects.toThrow(UNCHECKED_COPY)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a command aborted while its tab loads does nothing on the tab: no download, attach or navigation", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>x</p>` })
  const downloads: string[] = []
  const loads: string[] = []
  tab.contents.downloadURL = (url: string) => downloads.push(url)
  tab.contents.navigationHistory = { goBack: () => loads.push("back"), canGoBack: () => true }
  const { command, holdRendering } = setup(tab)
  for (const [action, args] of [
    ["browser_download", { url: "https://journal.example/file.pdf" }],
    ["browser_read", {}],
    ["browser_back", {}],
  ] as const) {
    const release = holdRendering()
    const abort = new AbortController()
    const running = command(action, args, abort.signal).catch((error: unknown) => error)
    await Bun.sleep(5)
    abort.abort()
    await Bun.sleep(5)
    release()
    expect(await running).toBeInstanceOf(Error)
    await Bun.sleep(20)
  }
  expect(downloads).toEqual([])
  expect(loads).toEqual([])
  expect(tab.dbg.attached).toBe(false)
  expect(tab.calls).toEqual([])
})

test("a confirmed upload's file goes only into a frame on the confirmed site, never a third-party frame", async () => {
  const tab = fakeTab({ url: "https://journal.example/submit", html: `<p>no file field here</p>` })
  const { execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://ads.other/widget", `<input type="file" id="f">`)
  await Bun.sleep(10)
  const set: unknown[] = []
  tab.onCall((call) => {
    if (call.method === "DOM.setFileInputFiles") set.push(call)
  })
  const nodeAnswers = tab.dbg.sendCommand.bind(tab.dbg)
  // DOM lookups: only the frame has the input.
  tab.dbg.sendCommand = async (method: string, params: any = {}, sessionId?: string): Promise<any> => {
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } }
    if (method === "DOM.querySelector") return { nodeId: sessionId === "S1" ? 7 : 0 }
    if (method === "DOM.resolveNode") return { object: { objectId: "o7" } }
    return nodeAnswers(method, params, sessionId)
  }
  await expect(
    execute.setFiles(tab.contents, "input[type=file]", "/tmp/x.pdf", { origin: "https://journal.example" }),
  ).rejects.toThrow("No element matches input[type=file]")
  expect(set).toEqual([])
  // A frame on the confirmed site takes it.
  tab.childURL("S1", "https://journal.example/upload-frame")
  await execute.setFiles(tab.contents, "input[type=file]", "/tmp/x.pdf", { origin: "https://journal.example" })
  expect(set).toHaveLength(1)
})

test("a read whose main frame gives no answer fails as a read, never as an unapproved site with no host", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>x</p>` })
  tab.contents.executeJavaScriptInIsolatedWorld = async () => []
  const { command } = setup(tab)
  await expect(command("browser_read")).rejects.toThrow("Could not read the page")
})

test("a selector that is not valid CSS reaches the model as a selector error, not a failed read", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<a href="/x">Log in</a>` })
  const { command } = setup(tab)
  const bad = command("browser_extract", { selector: "a[[", kind: "links" })
  await expect(bad).rejects.toThrow('Not a valid selector: a[[. Use CSS (e.g. a[href*="login"]) or text="Log in"')
  await expect(command("browser_extract", { selector: "a[[", kind: "links" })).rejects.not.toThrow(
    "Could not read the page",
  )
  const ok = await command("browser_extract", { selector: 'a:has-text("log in")', kind: "links" })
  expect(ok.result.data.items).toEqual([{ text: "Log in", href: "https://journal.example/x" }])
})

test("an act aims at the first match it can use, passing over hidden, empty, transparent, disabled and covered ones", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: [
      `<div style="display: none"><button class="go">in a closed menu</button></div>`,
      `<button class="go" style="visibility: hidden">hidden</button>`,
      `<button class="go" data-box="0,0,0,0">collapsed</button>`,
      `<button class="go" style="opacity: 0">transparent</button>`,
      `<button class="go" disabled>disabled</button>`,
      `<button class="go" id="under" data-box="50,50,20,20">under a banner</button>`,
      `<div id="banner" class="cookie notice"></div>`,
      `<button class="go" id="ok" data-box="200,300,80,30">Go</button>`,
    ].join(""),
  })
  const shown: any[] = []
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async (_label: string, box: any) => void shown.push(box) },
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = (x: number, y: number) =>
    x === 60 && y === 60 ? doc.getElementById("banner") : doc.getElementById("ok")
  const outcome = await command("browser_act", { selector: "button.go", act: { kind: "click", label: "Press Go" } })
  expect(outcome.result).toMatchObject({ done: "click" })
  expect(shown).toEqual([{ x: 200, y: 300, width: 80, height: 30 }])
  const presses = tab.calls.filter((call) => call.method === "Input.dispatchMouseEvent")
  expect(presses.map((call) => [call.params.x, call.params.y])).toEqual([
    [240, 315],
    [240, 315],
    [240, 315],
  ])
})

test("an act with no usable match fails saying why, after waiting, with no input and no cursor", async () => {
  // arxiv.org at a narrow width: the header search field is collapsed behind a "Search" link.
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: [
      `<div class="search-block" style="display: none"><input name="query" id="q1"></div>`,
      `<input name="query" class="input is-small" data-box="0,0,0,0">`,
      `<input name="query" disabled data-box="10,10,100,20">`,
      `<button id="cover" data-box="300,300,40,40">x</button><button id="hidden" data-box="300,300,40,40">y</button>`,
      `<nav id="menu" class="collapsed"><a id="clipped" href="/s" data-box="500,10,60,20">Search</a></nav>`,
    ].join(""),
  })
  const shown: any[] = []
  const slept: number[] = []
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async (_label: string, box: any) => void shown.push(box) },
    sleep: async (ms) => void slept.push(ms),
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = (x: number) =>
    doc.getElementById(x === 530 ? "menu" : "cover")
  await expect(
    command("browser_act", {
      selector: 'input[name="query"]',
      act: { kind: "type", text: "diffusion models", label: "Type 'diffusion models'" },
    }),
  ).rejects.toThrow(
    'Found 3 matches for input[name="query"], but none is visible/clickable ' +
      "(input: hidden (display: none); input: zero size; input: disabled). " +
      "Open what reveals it first, or pick another element.",
  )
  await expect(command("browser_act", { selector: "#hidden", act: { kind: "click" } })).rejects.toThrow(
    "Found 1 match for #hidden, but none is visible/clickable (button: covered by button)",
  )
  await expect(command("browser_act", { selector: "#clipped", act: { kind: "click" } })).rejects.toThrow(
    "(a: cut off inside nav)",
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  expect(shown).toEqual([])
  // It looked again for about two seconds each time, as Playwright waits for an element to become actionable.
  expect(slept.filter((ms) => ms === AIM_POLL_MS).length).toBe(3 * (AIM_WAIT_MS / AIM_POLL_MS))
  // No match at all is still said as before.
  await expect(command("browser_act", { selector: "#none", act: { kind: "click" } })).rejects.toThrow(
    "No element matches #none",
  )
})

test("an act waits for its target to be revealed, then uses it", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<div id="menu" style="display: none"><input name="query" id="q"></div>`,
  })
  let polls = 0
  const { command } = setup(tab, {
    sleep: async (ms) => {
      // The menu opens a few polls in.
      if (ms === AIM_POLL_MS && ++polls === 3) tab.page.document.getElementById("menu")!.removeAttribute("style")
    },
  })
  const outcome = await command("browser_act", { selector: "#q", act: { kind: "type", text: "diffusion models" } })
  expect(outcome.result).toMatchObject({ done: "type" })
  expect(polls).toBe(3)
  expect(tab.page.document.activeElement?.id).toBe("q")
  expect(typedText(tab.calls)).toBe("diffusion models")
})

test("type fails, sending no keys, into an element that cannot take the focus or when the focus does not land", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<div id="label">Search</div><input id="q"><input id="r" readonly>`,
  })
  const { command } = setup(tab)
  await expect(command("browser_act", { selector: "#label", act: { kind: "type", text: "x" } })).rejects.toThrow(
    "(div: not a text field)",
  )
  await expect(command("browser_act", { selector: "#r", act: { kind: "type", text: "x" } })).rejects.toThrow(
    "(input: read-only)",
  )
  // The page keeps the focus elsewhere (a script moves it away).
  ;(tab.page.document.getElementById("q") as any).focus = () => {}
  await expect(command("browser_act", { selector: "#q", act: { kind: "type", text: "x" } })).rejects.toThrow(
    "The focus did not go into #q (the page kept it elsewhere), so nothing was typed.",
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("an act's password check judges the element it aims at: a hidden first match does not let set, type or key into a password field", async () => {
  const tab = fakeTab({
    url: "https://journal.example/login",
    html: `<div style="display: none"><input class="f" id="hidden"></div><input class="f" id="pw" type="password">`,
  })
  const { command } = setup(tab, { isAttached: () => true })
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  const pw = tab.page.document.getElementById("pw") as any

  await expect(command("browser_act", { selector: ".f", act: { kind: "set", value: "hunter2" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(pw.value).toBe("")
  // Refused before the focus moves into the field: the page sees no focus there.
  for (const act of [
    { kind: "type", text: "hunter2" },
    { kind: "key", key: "Enter" },
  ]) {
    await expect(command("browser_act", { selector: ".f", act })).rejects.toThrow(PASSWORD_COPY)
    expect(tab.page.document.activeElement).not.toBe(pw)
  }
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)

  // A click may put the focus there; typing after it, with no selector, is still refused.
  ;(tab.page as any).Document.prototype.elementFromPoint = () => pw
  const clicked = await command("browser_act", { selector: ".f", act: { kind: "click" } })
  expect(clicked.result.done).toBe("click")
  pw.focus()
  await expect(command("browser_act", { act: { kind: "type", text: "hunter2" } })).rejects.toThrow(PASSWORD_COPY)
  expect(tab.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)
  expect(pw.value).toBe("")
})

test("an overlay that appears during the cursor's pause takes no click: the act aims again, then fails saying what covers it", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go" data-box="200,300,80,30">Go</button><div id="late" class="cookie-wall"></div>`,
  })
  const doc = tab.page.document
  let covered = false
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById(covered ? "late" : "go")
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    // The cookie wall comes up while the cursor pauses on the button.
    sleep: async (ms) => void (ms === CURSOR_PAUSE_MS && (covered = true)),
  })
  await expect(command("browser_act", { selector: "#go", act: { kind: "click" } })).rejects.toThrow(
    "Found 1 match for #go, but none is visible/clickable (button: covered by div)",
  )
  // The pointer may have arrived (the hover, before the last checks); nothing was pressed.
  expect(pressed(tab)).toEqual([])
})

test("a target that moves during the cursor's pause is aimed at again and clicked where it is now", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go" data-box="200,300,80,30">Go</button>`,
  })
  const go = tab.page.document.getElementById("go")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => go
  const shown: any[] = []
  let pauses = 0
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async (_label: string, box: any) => void shown.push(box) },
    // A banner above pushes the button down while the cursor pauses on it the first time.
    sleep: async (ms) =>
      void (ms === CURSOR_PAUSE_MS && ++pauses === 1 && go.setAttribute("data-box", "200,360,80,30")),
  })
  const outcome = await command("browser_act", { selector: "#go", act: { kind: "click" } })
  expect(outcome.result.done).toBe("click")
  expect(shown).toEqual([
    { x: 200, y: 300, width: 80, height: 30 },
    { x: 200, y: 360, width: 80, height: 30 },
  ])
  // The first hover went to where it was; the second, and the click, to where it is now.
  const presses = tab.calls.filter((call) => call.method === "Input.dispatchMouseEvent")
  expect(presses.map((call) => [call.params.type, call.params.x, call.params.y])).toEqual([
    ["mouseMoved", 240, 315],
    ["mouseMoved", 240, 375],
    ["mousePressed", 240, 375],
    ["mouseReleased", 240, 375],
  ])
})

test("type goes only into a text field; a display:contents wrapper is judged by its children; polling scrolls once", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: [
      `<a id="link" href="/search">Search</a><button id="btn">Go</button>`,
      `<div id="wrap" style="display: contents"><button id="inner" data-box="100,100,50,20">In</button></div>`,
      `<button id="far" data-box="10,5000,50,20">Far</button>`,
    ].join(""),
  })
  const doc = tab.page.document
  const { command } = setup(tab)
  for (const target of ["#link", "#btn"]) {
    await expect(command("browser_act", { selector: target, act: { kind: "type", text: "x" } })).rejects.toThrow(
      `: not a text field)`,
    )
  }
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)

  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById("inner")
  const clicked = await command("browser_act", { selector: "#wrap", act: { kind: "click" } })
  expect(clicked.result.done).toBe("click")
  expect(tab.calls.filter((call) => call.method === "Input.dispatchMouseEvent")[1].params).toMatchObject({
    x: 125,
    y: 110,
  })

  // Out of view, and the page does not scroll it in: scrolled once, not on every poll.
  let scrolls = 0
  ;(doc.getElementById("far") as any).scrollIntoView = () => void scrolls++
  await expect(command("browser_act", { selector: "#far", act: { kind: "click" } })).rejects.toThrow(
    "(e4 (button): outside the page)",
  )
  expect(scrolls).toBe(1)
})

test("an act never uses a match the person cannot see: off the page for typing, or a 1 px (screen-reader-only) box", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html:
      `<input id="trap" name="email" data-box="-9999,10,200,20">` +
      `<button id="sr" data-box="40,40,1,1">Go</button>` +
      `<input id="email" name="email" data-box="20,80,200,20">`,
  })
  const doc = tab.page.document
  ;(doc.getElementById("trap") as any).scrollIntoView = () => {}
  ;(tab.page as any).Document.prototype.elementFromPoint = (x: number, y: number) =>
    y === 90 ? doc.getElementById("email") : doc.getElementById("sr")
  const { command } = setup(tab, { isAttached: () => true })
  // A field placed off the page (a trap for bots) is skipped; the visible one takes the text.
  const typed = await command("browser_act", { selector: 'input[name="email"]', act: { kind: "type", text: "a@b.c" } })
  expect(typed.result.done).toBe("type")
  expect((doc.getElementById("trap") as any).value ?? "").toBe("")
  await expect(command("browser_act", { selector: "#trap", act: { kind: "type", text: "x" } })).rejects.toThrow(
    "(input: outside the page)",
  )
  await expect(command("browser_act", { selector: "#sr", act: { kind: "click" } })).rejects.toThrow(
    "(button: too small to see (1 px))",
  )
})

// Round 9: input never reaches an unapproved site's frame or a password field.

test("P1: an act gives one target, never a selector and a point together", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="ok">ok</button><iframe id="login" data-frame-id="F1" src="https://login.other/"></iframe>`,
  })
  const { command } = setup(tab)
  await expect(
    command("browser_act", { selector: "#login", point: { x: 10, y: 10 }, act: { kind: "click" } }),
  ).rejects.toThrow(BOTH_TARGETS_COPY)
  await expect(
    command("browser_act", {
      selector: "#ok",
      act: { kind: "drag", to: { selector: "#login", point: { x: 10, y: 10 } } },
    }),
  ).rejects.toThrow(BOTH_TARGETS_COPY)
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("P2: a frame of an unapproved site put inside the target during the pause takes no click", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<div id="slot" data-box="200,300,80,30"></div>` })
  const doc = tab.page.document
  const slot = doc.getElementById("slot")!
  let frame: any
  ;(tab.page as any).Document.prototype.elementFromPoint = () => frame ?? slot
  const { command, execute } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    // "Sign in with …" renders into the slot while the cursor pauses on it.
    sleep: async (ms) => {
      if (ms !== CURSOR_PAUSE_MS || frame) return
      slot.innerHTML = `<iframe id="signin" data-frame-id="F1" src="https://login.other/frame"></iframe>`
      frame = doc.getElementById("signin")
    },
  })
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<button>Sign in</button>`)
  await Bun.sleep(10)
  const outcome = await command("browser_act", { selector: "#slot", act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("P3: an approved frame that navigates to an unapproved site during the pause takes no click", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="embed" data-frame-id="F1" data-box="200,300,80,30" src="https://journal.example/embed"></iframe>`,
  })
  const embed = tab.page.document.getElementById("embed")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => embed
  const { command, execute } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    sleep: async (ms) => void (ms === CURSOR_PAUSE_MS && tab.childURL("S1", "https://login.other/frame")),
  })
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://journal.example/embed", `<button>Go</button>`)
  await Bun.sleep(10)
  const outcome = await command("browser_act", { selector: "#embed", act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("P4 and P5: a set judges its element in the script that writes: a password field by then, or one gone, gets nothing", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<input id="u">` })
  const doc = tab.page.document
  let during = () => {}
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    sleep: async (ms) => void (ms === CURSOR_PAUSE_MS && during()),
  })
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)

  const field = doc.getElementById("u") as any
  during = () => field.setAttribute("type", "password")
  await expect(command("browser_act", { selector: "#u", act: { kind: "set", value: "hunter2" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(field.value).toBe("")

  // Re-rendered while the cursor paused: the element aimed at is gone.
  doc.body.innerHTML = `<input id="u">`
  during = () => {
    doc.body.innerHTML = `<input id="u">`
  }
  await expect(command("browser_act", { selector: "#u", act: { kind: "set", value: "graphene" } })).rejects.toThrow(
    "left the page before its value was set",
  )
  expect((doc.getElementById("u") as any).value).toBe("")
})

test("P6: a frame of an unapproved site inside a shadow root is judged: open ones looked into, closed ones refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<x-login id="host" data-box="200,300,80,30"></x-login><x-vault id="vault" data-box="10,400,80,30" data-closed-frame="10,400,80,30"></x-vault>`,
  })
  const doc = tab.page.document
  const host = doc.getElementById("host") as any
  const root = host.attachShadow({ mode: "open" })
  root.innerHTML = `<iframe id="inner" data-frame-id="F1" src="https://login.other/frame"></iframe>`
  const inner = root.getElementById("inner")
  // The document answers with the host; the shadow root with what is inside it.
  ;(tab.page as any).Document.prototype.elementFromPoint = (_x: number, y: number) =>
    y > 350 ? doc.getElementById("vault") : host
  ;(tab.page as any).ShadowRoot.prototype.elementFromPoint = () => inner
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<button>Sign in</button>`)
  await Bun.sleep(10)

  const outcome = await command("browser_act", { point: { x: 240, y: 315 }, act: { kind: "click" } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  await expect(command("browser_act", { point: { x: 50, y: 415 }, act: { kind: "click" } })).rejects.toThrow(
    CLOSED_FRAME_COPY,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("a closed root's frame refuses a click only under the point (main frame); elsewhere in the host, the click goes", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<x-widget id="widget" data-box="10,400,300,100" data-closed-frame="200,420,40,40"></x-widget>`,
  })
  const doc = tab.page.document
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById("widget")
  const { command, execute } = setup(tab, { isAttached: () => true })
  await execute.attach(tab.contents)
  // Away from the frame inside it: the widget takes the click.
  const outcome = await command("browser_act", { point: { x: 50, y: 415 }, act: { kind: "click" } })
  expect(outcome.result.done).toBe("click")
  // Over the frame: its site cannot be checked, so nothing is sent.
  tab.calls.length = 0
  await expect(command("browser_act", { point: { x: 220, y: 440 }, act: { kind: "click" } })).rejects.toThrow(
    CLOSED_FRAME_COPY,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("P7: the second aim spends what is left of the same 2 s, then fails with no input", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<button id="go" data-box="200,300,80,30">Go</button><div id="wall"></div>`,
  })
  const doc = tab.page.document
  let covered = false
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById(covered ? "wall" : "go")
  const polls: number[] = []
  const { command } = setup(tab, {
    isAttached: () => true,
    cursor: { show: async () => {} },
    sleep: async (ms) => {
      if (ms === CURSOR_PAUSE_MS) covered = true
      if (ms === AIM_POLL_MS) polls.push(ms)
    },
  })
  await expect(command("browser_act", { selector: "#go", act: { kind: "click" } })).rejects.toThrow("covered by div")
  expect(polls).toHaveLength(AIM_WAIT_MS / AIM_POLL_MS)
  // The pointer may have arrived (the hover, before the last checks); nothing was pressed.
  expect(pressed(tab)).toEqual([])
})

test("keys with no target go nowhere when the focus is in a frame of an unapproved site", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<input id="q"><iframe id="login" data-frame-id="F1" src="https://login.other/frame"></iframe>`,
  })
  const doc = tab.page.document
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<input id="user">`)
  await Bun.sleep(10)
  // The page put the focus into the sign-in frame (iframe.contentWindow.focus()).
  Object.defineProperty(doc, "activeElement", { configurable: true, get: () => doc.getElementById("login") })
  for (const act of [
    { kind: "type", text: "my username" },
    { kind: "key", key: "Enter" },
  ]) {
    const outcome = await command("browser_act", { act })
    expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  }
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)

  // In the page's own field, the keys go.
  Object.defineProperty(doc, "activeElement", { configurable: true, get: () => doc.getElementById("q") })
  const typed = await command("browser_act", { act: { kind: "type", text: "graphene" } })
  expect(typed.result.done).toBe("type")
})

test("the password check uses the box the aim used: a display:contents wrapper over a password field is refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/login",
    html: `<div id="wrap" tabindex="0" style="display: contents"><input id="pw" type="password" data-box="100,100,120,30"></div>`,
  })
  const pw = tab.page.document.getElementById("pw")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => pw
  const { command } = setup(tab)
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  await expect(command("browser_act", { selector: "#wrap", act: { kind: "key", key: "Enter" } })).rejects.toThrow(
    PASSWORD_COPY,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("typing checks the focus before each chunk: a page moving it into a password field midway gets no more", async () => {
  const tab = fakeTab({ url: "https://journal.example/login", html: `<input id="q"><input id="pw" type="password">` })
  const doc = tab.page.document
  const { command } = setup(tab)
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  // After the first character the page moves the focus on, into the password field.
  tab.onInput((call) => void (call.params?.type === "keyDown" && (doc.getElementById("pw") as any).focus()))
  const text = "x".repeat(100)
  await expect(command("browser_act", { selector: "#q", act: { kind: "type", text } })).rejects.toThrow(PASSWORD_COPY)
  // The check before the very next key stopped it: nothing reached the password field.
  expect(typedText(tab.calls)).toHaveLength(1)
  expect((doc.getElementById("pw") as any).value).toBe("")
})

test("typing with no target: the guard lapsing mid-piece (a slow page) is renewed and the focus checked before the next key", async () => {
  const tab = fakeTab({ url: "https://journal.example/login", html: `<input id="q"><input id="pw" type="password">` })
  const doc = tab.page.document
  const { command } = setup(tab)
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  ;(doc.getElementById("q") as any).focus()
  // After the first key the page is slow (longer than the guard lasts) and moves the focus into the password field.
  let first = true
  tab.onInput(async (call) => {
    if (call.params?.type !== "keyUp" || call.params.modifiers || !first) return
    first = false
    ;(doc.getElementById("pw") as any).focus()
    await Bun.sleep(1_600)
  })
  await expect(command("browser_act", { act: { kind: "type", text: "x".repeat(20) } })).rejects.toThrow(PASSWORD_COPY)
  expect(typedText(tab.calls)).toHaveLength(1)
  expect((doc.getElementById("pw") as any).value).toBe("")
})

test("type with no target refuses when the focus is not in a text field (nothing selected or typed); in one it types", async () => {
  const tab = fakeTab({
    url: "https://journal.example/form",
    html: `<button id="b">Go</button><input id="q" value="old"><input id="c" type="checkbox"><div id="e" contenteditable="true">x</div>`,
  })
  const doc = tab.page.document
  const { command } = setup(tab)
  for (const id of [undefined, "b", "c"]) {
    if (id) (doc.getElementById(id) as any).focus()
    else (doc.activeElement as any)?.blur?.()
    await expect(command("browser_act", { act: { kind: "type", text: "graphene" } })).rejects.toThrow(
      "The focus is not in a text field, so nothing was typed. Click a text field first, or give the field as the target.",
    )
  }
  expect(tab.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)
  ;(doc.getElementById("q") as any).focus()
  const typed = await command("browser_act", { act: { kind: "type", text: "graphene" } })
  expect(typed.result.done).toBe("type")
  expect((doc.getElementById("q") as any).value).toBe("graphene")
})

test("typing stops at once when the page moves the focus out of the target into another field, and says so", async () => {
  const tab = fakeTab({ url: "https://journal.example/form", html: `<input id="q"><input id="other">` })
  const doc = tab.page.document
  const { command } = setup(tab)
  // After the third character the page moves the focus to another field.
  let keys = 0
  tab.onInput(
    (call) =>
      void (
        call.params?.type === "keyUp" &&
        !call.params.modifiers &&
        ++keys === 3 &&
        (doc.getElementById("other") as any).focus()
      ),
  )
  await expect(command("browser_act", { selector: "#q", act: { kind: "type", text: "graphene" } })).rejects.toThrow(
    "The focus left #q while typing, after 3 characters; nothing more was typed.",
  )
  expect(typedText(tab.calls)).toBe("gra")
  expect((doc.getElementById("other") as any).value).toBe("")
  expect((doc.getElementById("q") as any).value).toBe("gra")
})

// Round 10: the guard never holds the person's keys; every frame owner and
// closed shadow root is judged.

test("N5b: a take-over mid-typing lifts the password guard in every frame: the person's keys reach a cross-site password field", async () => {
  const tab = fakeTab({
    url: "https://journal.example/login",
    html: `<input id="q"><iframe id="sso" data-frame-id="F1" src="https://sso.other/frame"></iframe>`,
  })
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  const child = tab.crossFrame("S1", "F1", "https://sso.other/frame", `<input id="pw" type="password">`)
  await Bun.sleep(10)
  watchTab(tab.contents, { gate: { submitted() {} }, onSignIn() {} })
  tab.contents.emit("dom-ready")
  await Bun.sleep(10)
  const guardLeft = (win: any) => (win[Symbol.for("openscience.web")]?.guardUntil ?? 0) - Date.now()
  const abort = new AbortController()
  let armedFor = 0
  tab.onInput((call) => {
    if (call.params?.type !== "keyDown") return
    armedFor = guardLeft(child)
    // The person takes over: the act is aborted and the debugger let go, as the engine does.
    abort.abort()
    execute.detach(tab.contents)
  })
  await expect(
    command("browser_act", { selector: "#q", act: { kind: "type", text: "x".repeat(100) } }, abort.signal),
  ).rejects.toThrow()
  await Bun.sleep(20)
  // While it typed, the guard held only briefly ahead (renewed per piece).
  expect(armedFor).toBeGreaterThan(0)
  expect(armedFor).toBeLessThanOrEqual(1_500)
  const keydown = (win: any) => {
    const event = new win.KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true })
    win.document.getElementById("pw").dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(guardLeft(child)).toBeLessThanOrEqual(0)
  expect(keydown(child)).toBe(false)
  expect(guardLeft(tab.page)).toBeLessThanOrEqual(0)
})

test("the password guard is renewed in the focused frame right before each piece's keys, after its checks", async () => {
  const tab = fakeTab({ url: "https://journal.example/form", html: `<input id="q">` })
  const { command, execute } = setup(tab, { isAttached: () => true })
  await execute.attach(tab.contents)
  await command("browser_act", { selector: "#q", act: { kind: "type", text: "x".repeat(250) } })
  const calls = tab.calls
  const pieces = typedPieces(calls)
  expect(pieces.length).toBeGreaterThan(1)
  const expression = (call: any) => String(call.params?.expression ?? "")
  for (const piece of pieces) {
    const before = calls.slice(0, piece)
    const check = before.findLastIndex((call) => expression(call).includes("document.activeElement"))
    const renewal = before.findLastIndex((call) => expression(call).includes(".guard(1500)"))
    // The checks of this piece, then the renewal, then its keys: the 1.5 s guard holds through them.
    expect(check).toBeGreaterThan(-1)
    expect(renewal).toBeGreaterThan(check)
  }
})

test("B2: before each piece the shell world's guard is renewed too (its tracker knows a field that was a password)", async () => {
  const tab = fakeTab({ url: "https://journal.example/form", html: `<input id="q">` })
  const inWorld = tab.contents.executeJavaScriptInIsolatedWorld
  // The shell world's calls, in order with the debugger's.
  tab.contents.executeJavaScriptInIsolatedWorld = async (world: number, scripts: { code: string }[]) => {
    tab.calls.push({ method: "shell", params: { expression: scripts[0].code } })
    return inWorld(world, scripts)
  }
  const { command, execute } = setup(tab, { isAttached: () => true })
  await execute.attach(tab.contents)
  await command("browser_act", { selector: "#q", act: { kind: "type", text: "x".repeat(250) } })
  const calls = tab.calls
  const pieces = typedPieces(calls)
  expect(pieces.length).toBeGreaterThan(1)
  const expression = (call: any) => String(call.params?.expression ?? "")
  for (const piece of pieces) {
    const before = calls.slice(0, piece)
    const check = before.findLastIndex((call) => expression(call).includes("document.activeElement"))
    const shell = before.findLastIndex((call) => call.method === "shell" && expression(call).includes(".guard(1500)"))
    expect(shell).toBeGreaterThan(check)
  }
})

test("N1: an <object> or <embed> showing a page is a frame: clicks and keys into an unapproved one are refused", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<object id="login" data-frame-id="F1" data="https://login.other/" type="text/html" data-box="200,300,80,30"></object>`,
  })
  const obj = tab.page.document.getElementById("login")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => obj
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/", `<button>Authorize</button>`)
  await Bun.sleep(10)
  for (const target of [{ selector: "#login" }, { point: { x: 240, y: 315 } }]) {
    const outcome = await command("browser_act", { ...target, act: { kind: "click" } })
    expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  }
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)

  for (const tag of ["object", "embed"]) {
    const keyed = fakeTab({
      url: "https://journal.example/paper",
      html: `<input id="q"><${tag} id="login" data-frame-id="F1"></${tag}>`,
    })
    const doc = keyed.page.document
    const run = setup(keyed)
    await run.execute.attach(keyed.contents)
    keyed.crossFrame("S1", "F1", "https://login.other/", `<input id="user">`)
    await Bun.sleep(10)
    Object.defineProperty(doc, "activeElement", { configurable: true, get: () => doc.getElementById("login") })
    const outcome = await run.command("browser_act", { act: { kind: "type", text: "my username" } })
    expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
    expect(keyed.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
  }
})

test("a password field in a same-origin <object> frame is judged, though the shell's world cannot reach it", async () => {
  const inner = windowAt("https://journal.example/form", `<input id="pw" type="password">`)
  ;(inner.document.getElementById("pw") as any).focus()
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<object id="form" data-frame-id="B1" data="/form" type="text/html"></object>`,
    subframes: [
      { id: "B1", url: "https://journal.example/form", securityOrigin: "https://journal.example", window: inner },
    ],
  })
  const { command } = setup(tab)
  await expect(command("browser_act", { act: { kind: "type", text: "hunter2" } })).rejects.toThrow(PASSWORD_COPY)
  expect(tab.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)
})

test("N4: a password field inside a closed shadow root is refused, focused or under the point", async () => {
  const tab = fakeTab({
    url: "https://journal.example/login",
    html: `<x-login id="host" data-box="100,100,200,40" data-closed-password></x-login>`,
  })
  const doc = tab.page.document
  const host = doc.getElementById("host")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => host
  const { command } = setup(tab)
  // The page script sees the host: the field inside a closed root is the debugger's to see.
  Object.defineProperty(doc, "activeElement", { configurable: true, get: () => host })
  await expect(command("browser_act", { act: { kind: "type", text: "hunter2" } })).rejects.toThrow(PASSWORD_COPY)
  await expect(
    command("browser_act", { point: { x: 200, y: 120 }, act: { kind: "type", text: "hunter2" } }),
  ).rejects.toThrow(PASSWORD_COPY)
  expect(tab.calls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false)
})

test("N2: frames nested deeper than can be followed are refused, not judged by the last one reached", async () => {
  const subframes: Subframe[] = []
  for (let i = 1; i <= 8; i++) {
    const next = i < 8 ? `F${i + 1}` : "X"
    const win = windowAt(
      `https://journal.example/l${i}`,
      `<iframe id="n" data-frame-id="${next}" data-box="0,0,500,500"></iframe>`,
    )
    ;(win as any).Document.prototype.elementFromPoint = () => win.document.getElementById("n")
    subframes.push({
      id: `F${i}`,
      url: `https://journal.example/l${i}`,
      securityOrigin: "https://journal.example",
      window: win,
    })
  }
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="n" data-frame-id="F1" data-box="0,0,500,500"></iframe>`,
    subframes,
  })
  ;(tab.page as any).Document.prototype.elementFromPoint = () => tab.page.document.getElementById("n")
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("SX", "X", "https://login.other/", `<button>Authorize</button>`)
  await Bun.sleep(10)
  await expect(command("browser_act", { point: { x: 100, y: 100 }, act: { kind: "click" } })).rejects.toThrow(
    DEEP_FRAME_COPY,
  )
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("N3: a scroll with no target is judged at the wheel's point, the viewport's centre", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<iframe id="ad" data-frame-id="F1" data-box="0,0,2000,2000"></iframe>`,
  })
  const ad = tab.page.document.getElementById("ad")!
  ;(tab.page as any).Document.prototype.elementFromPoint = () => ad
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/", `<p>x</p>`)
  await Bun.sleep(10)
  const outcome = await command("browser_act", { act: { kind: "scroll", dy: 300 } })
  expect(outcome.result).toMatchObject({ refused: { reason: "unapproved", host: "login.other" } })
  expect(tab.calls.some((call) => call.method.startsWith("Input."))).toBe(false)
})

test("N6: the hover goes before the last checks: a frame the page moves under the cursor on it takes no press", async () => {
  const tab = fakeTab({
    url: "https://journal.example/paper",
    html: `<div id="slot" data-box="200,300,80,30"></div><iframe id="signin" data-frame-id="F1" data-box="-999,-999,80,30"></iframe>`,
  })
  const doc = tab.page.document
  let moved = false
  ;(tab.page as any).Document.prototype.elementFromPoint = () => doc.getElementById(moved ? "signin" : "slot")
  const { command, execute } = setup(tab, { isAttached: () => true, cursor: { show: async () => {} } })
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<button>Allow</button>`)
  await Bun.sleep(10)
  tab.onInput((call) => void (call.params.type === "mouseMoved" && (moved = true)))
  const outcome = await command("browser_act", { selector: "#slot", act: { kind: "click" } }).catch((error: Error) => ({
    error: error.message,
  }))
  expect(JSON.stringify(outcome)).toMatch(/covered by iframe|login\.other/)
  expect(pressed(tab)).toEqual([])
})

describe("B9: a command never runs on and on; a refused navigation is said", () => {
  test("a command still running at the overall deadline ends with a plain error, and the next one runs", async () => {
    const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Hello</p></main>" })
    // The page's guard would wait 20 s (a load re-arms it); the command's own deadline is 80 ms.
    const { command, holdRendering } = setup(tab, { timeoutMs: 20_000, capMs: 80 })
    const release = holdRendering()
    const started = Date.now()
    await expect(command("browser_read", { tab: "w1" })).rejects.toThrow(
      "The page did not answer in 0.08 s; the command was stopped and the tab released.",
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    release()
    const next = await command("browser_read", { tab: "w1" })
    expect(next.result.tab).toBe("w1")
  })

  test("the person's answer to a held step is not cut short by the deadline", async () => {
    const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Hello</p></main>" })
    const { command, gate } = setup(tab, { timeoutMs: 20_000, capMs: 30 })
    const answered = Promise.withResolvers<void>()
    gate.answer = () => answered.promise
    const confirming = command("browser_confirm", { id: "held_1", allow: false, tab: "w1" })
    await new Promise((resolve) => setTimeout(resolve, 120))
    answered.resolve()
    expect((await confirming).result.tab).toBe("w1")
  })

  test("a deadline after the command gathered a held step refuses that step: no strip waits on a card never shown", async () => {
    const tab = fakeTab({ url: "https://journal.example/paper", html: `<button id="go">Go</button>` })
    const { command, gate, execute } = setup(tab, { capMs: 300, isAttached: () => true })
    const answered: [string, boolean][] = []
    gate.answer = async (id: string, allow: boolean) => void answered.push([id, allow])
    await execute.attach(tab.contents)
    // The click submits a form the gate holds; then the screenshot never comes.
    tab.onInput(() => {
      if (!gate.queue.length && !answered.length)
        gate.queue.push({ id: "held_1", kind: "submit", url: "https://journal.example/send" })
    })
    const send = tab.contents.debugger.sendCommand.bind(tab.contents.debugger)
    tab.contents.debugger.sendCommand = (method: string, ...rest: any[]) =>
      method === "Page.captureScreenshot" ? new Promise(() => {}) : send(method, ...rest)
    await expect(
      command("browser_act", { selector: "#go", act: { kind: "click", label: "Press Go", capture: true } }),
    ).rejects.toThrow("The page did not answer")
    expect(answered).toEqual([["held_1", false]])
  })

  test("re-review C: a tab on the plain Not opened page reports no address, as the tab list does", async () => {
    const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Not opened</p></main>" })
    const { command } = setup(tab, { lastRefused: () => "https://refused.example/" })
    tab.contents.getURL = () => NOT_OPENED_PAGE
    const read = await command("browser_read", { tab: "w1" })
    expect(read.result.url).toBe("")
    expect(read.result.notApproved).toBe("https://refused.example/")
  })

  test("a tab whose last navigation was refused says so in every result", async () => {
    const tab = fakeTab({ url: "https://journal.example/paper", html: "<main><p>Hello</p></main>" })
    const { command } = setup(tab, {
      lastRefused: (contents) => (contents === tab.contents ? "http://journal.example/search?q=x" : undefined),
    })
    const read = await command("browser_read", { tab: "w1" })
    expect(read.result.notApproved).toBe("http://journal.example/search?q=x")
    expect(read.result.url).toBe(tab.contents.getURL())
  })
})

// Privacy round: no image of a sign-in page.

test("a capture is refused while a password or one-time-code field is in view; the act still runs, without its image", async () => {
  for (const html of [
    `<input id="pw" type="password" data-box="10,10,200,24">`,
    `<input id="otc" autocomplete="one-time-code" data-box="10,10,120,24">`,
  ]) {
    const tab = fakeTab({
      url: "https://journal.example/login",
      html: `<button id="go" data-box="300,10,80,30">Go</button>${html}`,
    })
    const { command } = setup(tab)
    const shot = await command("browser_capture")
    expect(shot.images).toBeUndefined()
    expect(shot.result.notCaptured).toBe(true)
    expect(tab.calls.some((call) => call.method === "Page.captureScreenshot")).toBe(false)
    const acted = await command("browser_act", { selector: "#go", act: { kind: "click", label: "Go", capture: true } })
    expect(acted.result.done).toBe("click")
    expect(acted.images).toBeUndefined()
    expect(acted.result.notCaptured).toBe(true)
  }
})

test("a password field scrolled out of view, or hidden, does not stop a capture", async () => {
  for (const html of [
    `<input id="pw" type="password" data-box="10,5000,200,24">`,
    `<input id="pw" type="password" style="display:none" data-box="10,10,200,24">`,
  ]) {
    const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>Paper</p>${html}` })
    const { command } = setup(tab)
    const shot = await command("browser_capture")
    expect(shot.images).toHaveLength(1)
    expect(shot.result.notCaptured).toBeUndefined()
  }
})

test("a password field in a cross-site frame in view stops the capture too", async () => {
  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>Paper</p>` })
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  tab.crossFrame("S1", "F1", "https://login.other/frame", `<input id="secret" type="password" data-box="10,10,100,20">`)
  await Bun.sleep(10)
  const shot = await command("browser_capture")
  expect(shot.images).toBeUndefined()
  expect(shot.result.notCaptured).toBe(true)
})

test("typing into a search field says so (for the agent's own search terms in usage logging); any other field does not", async () => {
  const cases: [string, boolean][] = [
    [`<input id="f" type="search" data-box="10,10,200,24">`, true],
    [`<input id="f" role="searchbox" data-box="10,10,200,24">`, true],
    [`<input id="f" type="text" role="searchbox" data-box="10,10,200,24">`, true],
    [`<input id="f" type="search" role="searchbox" data-box="10,10,200,24">`, true],
    // role=searchbox counts only on a text, search or untyped input: a page can't make
    // an email or phone field, a text area or an editable area a search field.
    [`<input id="f" type="email" role="searchbox" data-box="10,10,200,24">`, false],
    [`<input id="f" type="tel" role="searchbox" data-box="10,10,200,24">`, false],
    [`<textarea id="f" role="searchbox" data-box="10,10,200,48"></textarea>`, false],
    [`<div id="f" contenteditable="true" role="searchbox" data-box="10,10,200,24"></div>`, false],
    // A page's own words do not make a field a search field.
    [`<input id="f" name="q" data-box="10,10,200,24">`, false],
    [`<input id="f" aria-label="Search PubMed" data-box="10,10,200,24">`, false],
    [`<input id="f" placeholder="Search…" name="email" data-box="10,10,200,24">`, false],
    [`<input id="f" name="email" data-box="10,10,200,24">`, false],
    [`<textarea id="f" aria-label="Message" data-box="10,10,200,48"></textarea>`, false],
  ]
  for (const [html, search] of cases) {
    const tab = fakeTab({ url: "https://journal.example/", html })
    const { command } = setup(tab)
    const typed = await command("browser_act", { selector: "#f", act: { kind: "type", text: "graphene" } })
    expect([html, typed.result.searchField === true]).toEqual([html, search])
  }
})

// Privacy fixes I1: the check is of the area a capture actually takes.

test("an element capture is refused when the area it captures shows a password field, even below the fold", async () => {
  const page = (extra: string) =>
    fakeTab({
      url: "https://journal.example/login",
      html: `<main id="main" data-box="0,0,800,6000"><button id="go" data-box="10,10,80,30">Go</button><form id="login" data-box="0,4900,800,300"><input id="pw" type="password" data-box="10,5000,200,24">${extra}</form></main>`,
    })
  // (a) the field itself (or its form), below the fold: located, then refused.
  for (const selector of ["#pw", "#login"]) {
    const tab = page("")
    const { command } = setup(tab)
    const shot = await command("browser_capture", { selector })
    expect([selector, shot.images, shot.result.notCaptured]).toEqual([selector, undefined, true])
    expect(tab.calls.some((call) => call.method === "Page.captureScreenshot")).toBe(false)
  }
  // (b) a tall element that contains the field: the clip would draw it.
  for (const selector of ["body", "#main"]) {
    const tab = page("")
    // The page is as tall as its content.
    tab.page.document.body.setAttribute("data-box", "0,0,800,6000")
    const { command } = setup(tab)
    const shot = await command("browser_capture", { selector })
    expect([selector, shot.images, shot.result.notCaptured]).toEqual([selector, undefined, true])
  }
  // An element away from the field is captured.
  const tab = page("")
  const { command } = setup(tab)
  const shot = await command("browser_capture", { selector: "#go" })
  expect(shot.images).toHaveLength(1)
  expect(shot.result.notCaptured).toBeUndefined()
})

test("a capture is refused when the sign-in check cannot finish: a page past the node budget, or a cross-site frame that does not answer", async () => {
  // Many nodes before the field: the walk runs out before it reaches it.
  const filler = "<span>x</span>".repeat(110_000)
  const big = fakeTab({
    url: "https://journal.example/login",
    html: `<div>${filler}</div><input type="password" data-box="10,10,200,24">`,
  })
  const first = setup(big)
  const shot = await first.command("browser_capture")
  expect(shot.images).toBeUndefined()
  expect(shot.result.notCaptured).toBe(true)

  const tab = fakeTab({ url: "https://journal.example/paper", html: `<p>Paper</p>` })
  const { command, execute } = setup(tab)
  await execute.attach(tab.contents)
  const frame = tab.crossFrame("S1", "F1", "https://login.other/frame", `<p>frame</p>`)
  // The frame's page breaks the check (its document throws when walked).
  for (const key of ["documentElement", "body"])
    Object.defineProperty(frame.document, key, {
      get() {
        throw new Error("broken")
      },
    })
  await Bun.sleep(10)
  const second = await command("browser_capture")
  expect(second.images).toBeUndefined()
  expect(second.result.notCaptured).toBe(true)
})
