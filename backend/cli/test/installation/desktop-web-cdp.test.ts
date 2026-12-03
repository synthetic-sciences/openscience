import { afterEach, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { GlobalWindow } from "happy-dom"
import {
  PASSWORD_COPY,
  WEB_WORLD,
  createWebExecutor,
  watchTab,
} from "../../../../frontend/desktop/src/visual/web-cdp.mjs"

// A website tab, faked: a happy-dom window stands for the page. The shell's
// isolated world (executeJavaScriptInIsolatedWorld) and the DevTools
// Protocol's isolated worlds both evaluate the source they are sent against
// it, as Chromium would against the frame's DOM; a cross-site frame is a
// second window behind a flattened child session.

const opened: GlobalWindow[] = []
afterEach(async () => {
  for (const window of opened.splice(0)) await window.happyDOM.close()
})

function windowAt(url: string, html: string) {
  const window = new GlobalWindow({ url })
  opened.push(window)
  window.document.body.innerHTML = html
  return window
}

const run = (window: GlobalWindow, code: string) =>
  new Function("window", "document", `return (${code})`)(window, window.document)

type Call = { method: string; params: any; sessionId?: string }

function fakeTab(options: { url: string; html: string; title?: string }) {
  const page = windowAt(options.url, options.html)
  page.document.title = options.title ?? "A page"
  const calls: Call[] = []
  const worlds: number[] = []
  const objects = new Map<string, any>()
  /** sessionId -> { targetId, window } for cross-site frames. */
  const children = new Map<string, { targetId: string; url: string; window: GlobalWindow }>()
  /** Runs on every input event the executor sends. */
  let onInput: (call: Call) => void = () => {}
  const contexts = new Map<number, GlobalWindow>()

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
      if (method.startsWith("Input.")) onInput({ method, params, sessionId })
      const frameWindow = sessionId ? children.get(sessionId)?.window : page
      switch (method) {
        case "Page.getFrameTree": {
          if (sessionId) {
            const child = children.get(sessionId)!
            return {
              frameTree: { frame: { id: child.targetId, url: child.url, securityOrigin: new URL(child.url).origin } },
            }
          }
          return {
            frameTree: { frame: { id: "main", url: contents.url, securityOrigin: new URL(contents.url).origin } },
          }
        }
        case "Page.createIsolatedWorld": {
          const id = 100 + contexts.size
          contexts.set(id, frameWindow!)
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
          const target = objects.get(params.objectId)
          return {
            node: {
              nodeName: String(target?.tagName ?? ""),
              frameId: target?.getAttribute?.("data-frame-id") ?? undefined,
            },
          }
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
    async executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]) {
      worlds.push(world)
      return run(page, scripts[0].code)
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
    onInput: (fn: (call: Call) => void) => (onInput = fn),
    sent: (sessionId?: string) => calls.filter((call) => call.sessionId === sessionId).map((call) => call.method),
  }
}

const SITES = { origins: ["https://journal.example"], domains: [], blocked: [] }

function setup(tab: ReturnType<typeof fakeTab>, extra: { signedIn?: (url: string) => boolean } = {}) {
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
    answer: async () => {},
    upload: () => undefined,
    expectDownload: async () => true,
    inherit() {},
  }
  const active = new Map<string, string>([["ses_a", "w1"]])
  const pages = {
    list: () => [
      { id: "w1", url: tab.contents.getURL(), title: tab.contents.getTitle(), loaded: true, signedIn: false },
    ],
    contents: () => tab.contents,
    open: () => ({ tabId: "w1" }),
    load: async (_s: string, _t: string, url: string) => {
      await tab.contents.loadURL(url)
      return { url, title: tab.contents.getTitle(), status: 200 }
    },
    withRendering: (_s: string, _t: string, fn: (view: any) => Promise<any>) => fn({ webContents: tab.contents }),
    isAttached: () => false,
    close() {},
  }
  const execute = createWebExecutor({
    pages,
    gate,
    cursor: { show: async () => {} },
    signedIn: extra.signedIn ?? (() => false),
    active: {
      get: (sessionID: string) => active.get(sessionID),
      set: (sessionID: string, tab: string) => active.set(sessionID, tab),
    },
    sidecar: () => undefined,
    sleep: async () => {},
    // Captures are cropped by Electron's image decoder; here the shot is kept as it is.
    crop: async (data: string) => data,
    settleMs: 20,
    pollMs: 5,
  })
  const command = (action: string, args: Record<string, any> = {}) =>
    execute.execute({ sessionID: "ses_a", directory: "/project", action, args: { sites: SITES, ...args } })
  return { execute, command, gate, windows }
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
  const read = await command("browser_read")
  expect(read.result).toMatchObject({
    tab: "w1",
    url: "https://journal.example/paper",
    title: "Results page",
    signedIn: true,
  })
  expect(read.result.refused).toBeUndefined()
  expect(read.result.data.text).toContain("Results")
  expect(read.result.data.links[0].href).toBe("https://other.example/next")
  expect(read.result.data.fields).toEqual([
    { name: "user", type: "text", label: "" },
    { name: "pass", type: "password", label: "" },
  ])
  // Read in the shell's isolated world, not by the debugger.
  expect(tab.worlds.every((world) => world === WEB_WORLD)).toBe(true)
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
  expect(tab.calls.some((call) => call.method === "Input.insertText")).toBe(false)

  // Typing where the focus already is in that field is refused too.
  ;(tab.page.document.getElementById("pw") as any).focus()
  await expect(command("browser_act", { act: { kind: "key", key: "Enter" } })).rejects.toThrow(PASSWORD_COPY)

  // Another field takes the text, inside an agent window that saw what was typed.
  const typed = await command("browser_act", { selector: "#q", act: { kind: "type", text: "graphene" } })
  expect(typed.result.done).toBe("type")
  expect(tab.calls.filter((call) => call.method === "Input.insertText").map((call) => call.params.text)).toEqual([
    "graphene",
  ])
  expect(windows.at(-1)).toMatchObject({ typed: [{ field: "#q", value: "graphene" }], closed: true })
})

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
  // The agent window carried the command's site lists and closed with the command.
  expect(windows).toHaveLength(1)
  expect(windows[0]).toMatchObject({ sessionID: "ses_a", lists: SITES, directory: "/project", closed: true })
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
