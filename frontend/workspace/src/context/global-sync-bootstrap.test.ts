import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"
import type { Project } from "@synsci/sdk/v2/client"
import type { Platform } from "@/context/platform"

const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
// Sequential: concurrent ssrLoadModule entries can each evaluate their own
// solid-js instance, and the providers below would then hand their context to
// a different runtime than the one the subject reads it from.
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const platform = (await server.ssrLoadModule("/src/context/platform.tsx")) as typeof import("./platform")
const serverContext = (await server.ssrLoadModule("/src/context/server.tsx")) as typeof import("./server")
const language = (await server.ssrLoadModule("/src/context/language.tsx")) as typeof import("./language")
const globalSdk = (await server.ssrLoadModule("/src/context/global-sdk.tsx")) as typeof import("./global-sdk")
const subject = (await server.ssrLoadModule("/src/context/global-sync.tsx")) as typeof import("./global-sync")
// The same module instance the subject toasts through, so a mounted region
// shows exactly what the user would see.
const toast = (await server.ssrLoadModule("@synsci/ui/toast")) as typeof import("@synsci/ui/toast")

const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  toast.toaster.clear()
  document.body.replaceChildren()
  globalThis.localStorage?.clear()
})

const toasts = () => document.querySelectorAll('[data-component="toast"]')

const origin = "http://127.0.0.1:4096"
// The server's own worktree: the install catalog is read through it during the
// global bootstrap, and that instance exists before any project is opened.
const cwd = "/cwd"

function project(id: string, worktree: string, activity: number): Project {
  return { id, worktree, time: { created: 1, updated: 1, activity }, sandboxes: [] }
}

type Hit = { path: string; directory?: string; project?: string; body?: Record<string, unknown> }

/**
 * The server as the workspace sees it: every route the bootstrap touches,
 * a global event stream the test can push events into, and a record of the
 * project selector each request carried. Requests scoped to a directory in
 * `broken` fail the way the server's directory validation does for a folder
 * that no longer exists.
 */
function createFakeServer(projects: Project[], provider?: (directory?: string) => Promise<Response> | Response) {
  const hits: Hit[] = []
  const broken = new Set<string>()
  // What the server is doing now. A project can load twice at the start, so a
  // reply must report what an event already told.
  const live: Record<string, unknown> = { "/session/status": {}, "/permission": [], "/question": [] }
  const encoder = new TextEncoder()
  const events = { controller: undefined as ReadableStreamDefaultController<Uint8Array> | undefined }
  const frame = (event: unknown) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const directory = request.headers.get("x-openscience-directory") ?? undefined
    const selector = request.headers.get("x-openscience-project") ?? undefined
    const body = url.pathname === "/log" ? ((await request.json()) as Record<string, unknown>) : undefined
    hits.push({ path: url.pathname, directory, project: selector, body })
    if (directory && broken.has(directory)) {
      return new Response(JSON.stringify({ name: "ProjectDirectoryError", data: { directory } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    switch (url.pathname) {
      case "/global/health":
        return json({ healthy: true, version: "test", sourceSha: null, sourceWorktreeHash: null, runId: "run" })
      case "/global/event": {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            events.controller = controller
            controller.enqueue(frame({ payload: { type: "server.connected", properties: {} } }))
          },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      case "/path":
        return json({
          home: "/home",
          state: "/state",
          config: "/config",
          worktree: directory ?? cwd,
          directory: directory ?? cwd,
        })
      case "/project":
        return json(projects)
      case "/project/current":
        return json(projects.find((item) => item.worktree === directory) ?? projects[0])
      case "/provider":
        return provider?.(directory) ?? json({ all: [], connected: [], default: {} })
      case "/vcs":
        return json({ branch: "main" })
      case "/global/config":
      case "/config":
      case "/provider/auth":
      case "/mcp":
        return json({})
      case "/agent":
      case "/command":
      case "/skill":
      case "/session":
      case "/lsp":
        return json([])
      case "/session/status":
      case "/permission":
      case "/question":
        return json(live[url.pathname])
      case "/log":
        return json(true)
    }
    return new Response(JSON.stringify({ error: "not_found", path: url.pathname }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })
  }) as typeof globalThis.fetch
  return {
    hits,
    broken,
    live,
    fetch,
    emit(payload: unknown, directory = "global") {
      events.controller?.enqueue(frame({ directory, payload }))
    },
    /** Every project directory any request was scoped to. */
    directories: () => new Set(hits.map((hit) => hit.directory).filter((item): item is string => !!item)),
  }
}

function mount(fetch: typeof globalThis.fetch, visual?: Platform["visual"]) {
  const host = document.createElement("div")
  document.body.append(host)
  const value: Platform = {
    platform: "web",
    openLink() {},
    back() {},
    forward() {},
    restart: async () => {},
    notify: async () => {},
    fetch,
    visual,
  }
  let captured: ReturnType<typeof subject.useGlobalSync> | undefined
  const Capture = () => {
    captured = subject.useGlobalSync()
    return null
  }
  const tree = () => [
    web.createComponent(toast.Toast.Region, {}),
    web.createComponent(platform.PlatformProvider, {
      value,
      get children() {
        return web.createComponent(serverContext.ServerProvider, {
          defaultUrl: origin,
          get children() {
            return web.createComponent(language.LanguageProvider, {
              get children() {
                return web.createComponent(globalSdk.GlobalSDKProvider, {
                  get children() {
                    return web.createComponent(subject.GlobalSyncProvider, {
                      get children() {
                        return web.createComponent(Capture, {})
                      },
                    })
                  },
                })
              },
            })
          },
        })
      },
    }),
  ]
  cleanups.push(web.render(tree, host))
  return () => captured
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(predicate: () => boolean, timeout = 5_000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for the workspace")
    await settle(10)
  }
}

const projects = [
  project("prj_a", "/research/a", 10),
  project("prj_b", "/research/b", 30),
  project("prj_c", "/research/c", 20),
]

describe("project bootstrap", () => {
  test.each([false, true])(
    "a superseded provider bootstrap cannot replace the latest refresh (latest failed=%s)",
    async (failed) => {
      const pending = new Map<string, (response: Response) => void>()
      const response = (name: string) =>
        new Response(
          JSON.stringify({ all: [{ id: "openrouter", name, models: {} }], connected: ["openrouter"], default: {} }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      let refreshed = false
      const fake = createFakeServer(projects, (directory = "global") => {
        if (refreshed) {
          if (failed) return new Response("catalog unavailable", { status: 503 })
          return response("Current account catalog")
        }
        return new Promise((resolve) => pending.set(directory, resolve))
      })
      const sync = mount(fake.fetch)
      await until(() => !!sync())
      const app = sync()!
      const [store] = app.child("/research/a", { projectID: "prj_a" })
      await until(() => pending.has(cwd) && pending.has("/research/a"))

      refreshed = true
      const error = await app.refreshProviders().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(Boolean(error)).toBe(failed)
      if (!failed) {
        expect(app.data.provider.all[0]?.name).toBe("Current account catalog")
        expect(store.provider.all[0]?.name).toBe("Current account catalog")
      }
      for (const resolve of pending.values()) resolve(response("Stale previous account catalog"))
      await until(() => app.ready && store.status === "complete")
      expect(app.data.provider.all.map((provider) => provider.name)).toEqual(failed ? [] : ["Current account catalog"])
      expect(store.provider.all.map((provider) => provider.name)).toEqual(failed ? [] : ["Current account catalog"])
    },
  )

  test.each([
    ["asked", "a new request and a busy session stay when an older reply arrives"],
    ["answered", "an answered request and an idle session stay gone when an older reply arrives"],
  ] as const)("while the project loads, %s: %s", async (change) => {
    const request = (id: string) => ({ id, sessionID: "ses_a" })
    const asked = change === "asked"
    const state = (busy: boolean, open: string[]) => ({
      "/session/status": busy ? { ses_a: { type: "busy" } } : {},
      "/permission": open.map((id) => request(`per_${id}`)),
      "/question": open.map((id) => request(`que_${id}`)),
    })
    const fake = createFakeServer(projects)
    Object.assign(fake.live, state(!asked, asked ? ["1"] : ["1", "2"]))
    // The replies are written now, and reach the page after the events.
    const held: Array<() => void> = []
    const hold = { on: true }
    const sync = mount((async (input: RequestInfo | URL, init?: RequestInit) => {
      const reply = await fake.fetch(input, init)
      const path = new URL(input instanceof Request ? input.url : input).pathname
      if (hold.on && path in fake.live) await new Promise<void>((resolve) => held.push(resolve))
      return reply
    }) as typeof globalThis.fetch)
    await until(() => !!sync())
    const app = sync()!
    // Past the start of the app, which can load an open project a second time.
    await until(() => app.ready)
    await settle(100)
    const [store] = app.child("/research/a", { projectID: "prj_a" })
    await until(() => held.length === 3)

    Object.assign(fake.live, state(asked, asked ? ["1", "2"] : ["1"]))
    const emit = (type: string, properties: object) => fake.emit({ type, properties }, "/research/a")
    emit("session.status", { sessionID: "ses_a", status: { type: asked ? "busy" : "idle" } })
    for (const [kind, id] of [
      ["permission", "per_2"],
      ["question", "que_2"],
    ]) {
      if (asked) emit(`${kind}.asked`, request(id))
      else emit(`${kind}.replied`, { sessionID: "ses_a", requestID: id })
    }
    await until(() => store.session_status.ses_a?.type === (asked ? "busy" : "idle"))
    await settle(50)

    hold.on = false
    for (const release of held) release()
    await until(() => store.status === "complete")
    expect(held).toHaveLength(3)
    expect(store.session_status.ses_a?.type).toBe(asked ? "busy" : "idle")
    // The reply still brings what was open before the page listened.
    expect(store.permission.ses_a.map((item) => item.id)).toEqual(asked ? ["per_1", "per_2"] : ["per_1"])
    expect(store.question.ses_a.map((item) => item.id)).toEqual(asked ? ["que_1", "que_2"] : ["que_1"])
  })

  test("a project route bootstraps only the active project, through catalog refreshes and reconnects", async () => {
    const fake = createFakeServer(projects)
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!

    // Home cards, sidebar entries and notification lookups own metadata-only
    // child stores for every known project.
    for (const item of projects) app.child(item.worktree, { bootstrap: false, projectID: item.id })
    // The route being opened.
    app.child("/research/a", { projectID: "prj_a" })

    await until(() => app.ready && app.child("/research/a", { bootstrap: false })[0].status === "complete")
    await settle(subject.CATALOG_DELAY_MS + subject.PREFETCH_DELAY_MS + 150)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))

    // The project's catalogs still arrive, after the session list.
    for (const path of ["/command", "/skill", "/mcp", "/lsp"]) {
      expect(fake.hits.some((hit) => hit.path === path && hit.directory === "/research/a")).toBe(true)
    }

    // Managed pricing landing on the server refreshes the provider catalog.
    fake.emit({ type: "global.disposed", properties: {} })
    await settle(250)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))

    // A reconnect re-bootstraps what was open, never the cards.
    fake.emit({ type: "server.connected", properties: {} })
    await settle(400)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))

    // The skill fan-out is gated the same way.
    fake.emit({ type: "skill.updated", properties: {} })
    await settle(250)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))

    const reports = fake.hits.filter((hit) => hit.body?.service === "startup" && hit.body?.message === "interactive")
    expect(reports).toHaveLength(1)
  })

  test("deletion clears browser data for unopened projects and child conversations", async () => {
    const fake = createFakeServer(projects)
    const calls: [string, string][] = []
    const sync = mount(fake.fetch, {
      async control(sessionID, action) {
        calls.push([sessionID, action])
      },
    } as Platform["visual"])
    await until(() => !!sync())
    const app = sync()!
    const [store] = app.child("/research/a", { projectID: "prj_a" })
    await until(() => app.ready && store.status === "complete")

    fake.emit(
      { type: "session.status", properties: { sessionID: "ses_child", status: { type: "busy" } } },
      "/research/a",
    )
    await until(() => store.session_status.ses_child?.type === "busy")
    fake.emit({ type: "session.deleted", properties: { info: { id: "ses_other" } } }, "/research/c")
    fake.emit(
      { type: "session.deleted", properties: { info: { id: "ses_child", parentID: "ses_parent" } } },
      "/research/a",
    )
    await until(() => !store.session_status.ses_child)
    expect(calls).toEqual([
      ["ses_other", "forget"],
      ["ses_child", "forget"],
    ])
    expect(fake.directories().has("/research/c")).toBe(false)
  })

  test("a reconnect clears the working state of a session that finished while the stream was down", async () => {
    const fake = createFakeServer(projects)
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!
    const [store] = app.child("/research/a", { projectID: "prj_a" })
    await until(() => app.ready && store.status === "complete")

    fake.live["/session/status"] = { ses_busy: { type: "busy" } }
    fake.emit(
      { type: "session.status", properties: { sessionID: "ses_busy", status: { type: "busy" } } },
      "/research/a",
    )
    await until(() => store.session_status["ses_busy"]?.type === "busy")

    // The server finished the turn while the stream was down, so its status
    // list (busy sessions only) comes back empty on reconnect.
    fake.live["/session/status"] = {}
    fake.emit({ type: "server.connected", properties: {} })
    await until(() => store.session_status["ses_busy"] === undefined)
    expect(store.session_status["ses_busy"]).toBeUndefined()
  })

  test("transcript mutations arriving during a snapshot request are reported for the merge", async () => {
    const fake = createFakeServer(projects)
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!
    const [store] = app.child("/research/a", { projectID: "prj_a" })
    await until(() => app.ready && store.status === "complete")

    // A route-entry snapshot begins here; SSE keeps streaming meanwhile.
    const startedAt = app.transcript.revision("/research/a", "ses_live")
    const part = { id: "prt_live", sessionID: "ses_live", messageID: "msg_live", type: "text", text: "abcd" }
    fake.emit({ type: "message.part.updated", properties: { part } }, "/research/a")
    await until(() => store.part["msg_live"]?.[0]?.id === "prt_live")
    fake.emit(
      {
        type: "message.part.removed",
        properties: { sessionID: "ses_live", messageID: "msg_live", partID: "prt_gone" },
      },
      "/research/a",
    )
    await settle(50)

    const changes = app.transcript.changesSince("/research/a", "ses_live", startedAt)
    expect([...changes.parts.changed]).toEqual(["prt_live"])
    expect([...changes.parts.removed]).toEqual(["prt_gone"])
    // Nothing before the request began is reported.
    expect(
      app.transcript.changesSince("/research/a", "ses_live", app.transcript.revision("/research/a", "ses_live")).parts
        .changed.size,
    ).toBe(0)
  })

  test("Home warms only the most recently used project, after the launch screen paints", async () => {
    const fake = createFakeServer(projects)
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!
    for (const item of projects) app.child(item.worktree, { bootstrap: false, projectID: item.id })

    await until(() => app.ready)
    expect(fake.directories()).toEqual(new Set([cwd]))

    const [store] = app.child("/research/b", { bootstrap: false })
    await settle(subject.PREFETCH_DELAY_MS + 400)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/b"]))
    await until(() => store.status === "complete")
    const reports = fake.hits.filter((hit) => hit.body?.service === "startup" && hit.body?.message === "interactive")
    expect(reports).toHaveLength(1)
    expect(reports[0]?.body?.extra).toMatchObject({ phase: "home" })

    // The warmup stops short of the catalogs: MCP status would start the
    // project's MCP servers for a folder nobody opened this session.
    const catalogs = ["/command", "/skill", "/mcp", "/lsp"]
    const scoped = (path: string) => fake.hits.filter((hit) => hit.path === path && hit.directory === "/research/b")
    await settle(subject.CATALOG_DELAY_MS + 150)
    for (const path of catalogs) expect(scoped(path)).toHaveLength(0)

    // Opening the warmed project fetches them, without a second bootstrap.
    const bootstraps = scoped("/project/current").length
    app.child("/research/b", { projectID: "prj_b" })
    await until(() => catalogs.every((path) => scoped(path).length === 1))
    expect(scoped("/project/current")).toHaveLength(bootstraps)
  })

  test("a disposed server instance is re-pushed only for a project that was opened", async () => {
    const fake = createFakeServer(projects)
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!
    for (const item of projects) app.child(item.worktree, { bootstrap: false, projectID: item.id })
    app.child("/research/a", { projectID: "prj_a" })
    await until(() => app.ready && app.child("/research/a", { bootstrap: false })[0].status === "complete")
    await settle(subject.CATALOG_DELAY_MS + subject.PREFETCH_DELAY_MS + 150)

    // The stream's opening server.connected can land after ready and re-push
    // the open project once, so count bootstraps from here.
    const current = (directory: string) =>
      fake.hits.filter((hit) => hit.path === "/project/current" && hit.directory === directory)
    const bootstraps = current("/research/a").length
    expect(bootstraps).toBeGreaterThan(0)

    // A card-only project: the server released an instance the workspace
    // never asked for, so there is nothing to bring back.
    fake.emit({ type: "server.instance.disposed", properties: { directory: "/research/c" } }, "/research/c")
    await settle(250)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))
    expect(current("/research/a")).toHaveLength(bootstraps)

    // The opened project is bootstrapped again.
    fake.emit({ type: "server.instance.disposed", properties: { directory: "/research/a" } }, "/research/a")
    await until(() => current("/research/a").length === bootstraps + 1)
    expect(fake.directories()).toEqual(new Set([cwd, "/research/a"]))
  })

  test("a failed warmup stays quiet and leaves the project to bootstrap on an explicit open", async () => {
    const fake = createFakeServer(projects)
    // The most recent project's folder is gone: every request scoped to it
    // fails directory validation on the server.
    fake.broken.add("/research/b")
    const sync = mount(fake.fetch)
    await until(() => !!sync())
    const app = sync()!
    for (const item of projects) app.child(item.worktree, { bootstrap: false, projectID: item.id })

    await until(() => app.ready)
    await settle(subject.PREFETCH_DELAY_MS + 400)
    const scoped = () => fake.hits.filter((hit) => hit.directory === "/research/b")
    const current = () => scoped().filter((hit) => hit.path === "/project/current")
    expect(current()).toHaveLength(1)

    // Nothing on the launch screen: no toast, and the project looks untouched.
    const [store] = app.child("/research/b", { bootstrap: false })
    expect(store.status).toBe("loading")
    expect(toasts()).toHaveLength(0)

    // Reconnect and catalog fan-outs no longer carry the failed directory.
    const before = scoped().length
    fake.emit({ type: "server.connected", properties: {} })
    fake.emit({ type: "global.disposed", properties: {} })
    fake.emit({ type: "skill.updated", properties: {} })
    await settle(400)
    expect(scoped()).toHaveLength(before)

    // An explicit open bootstraps again, and its failure is the user's to see.
    app.child("/research/b", { projectID: "prj_b" })
    await until(() => current().length === 2)
    await until(() => store.status === "partial")
    await until(() => toasts().length === 1)
  })
})

describe("recentProject", () => {
  test("prefers substantive activity, falls back to creation, and skips archived projects", () => {
    const archived = {
      ...project("prj_z", "/research/z", 99),
      time: { created: 1, updated: 1, activity: 99, archived: 5 },
    }
    const created = { ...project("prj_d", "/research/d", 0), time: { created: 25, updated: 25 } }
    expect(subject.recentProject([...projects, archived, created])?.id).toBe("prj_b")
    expect(subject.recentProject([projects[0]!, created])?.id).toBe("prj_d")
    expect(subject.recentProject([archived])).toBeUndefined()
    expect(subject.recentProject([])).toBeUndefined()
  })
})
