import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createOpenScienceClient, type Message, type ToolPart } from "@synsci/sdk/v2/client"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../test/vite"
import { elapsedLabel, taskRows, taskTree, type TaskData, type TaskSession } from "./background-tasks"

const server = await createTestServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const [subject, store, web] = await Promise.all([
  server.ssrLoadModule("/src/atlas/BackgroundTasks.tsx") as Promise<typeof import("./BackgroundTasks")>,
  server.ssrLoadModule("solid-js/store") as Promise<typeof import("solid-js/store")>,
  server.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
])
afterAll(() => server.close())
const cleanups: VoidFunction[] = []
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

function session(id: string, parentID?: string): TaskSession {
  const created = Date.now() - 91_000
  return { id, parentID, title: id, projectID: "project", directory: "/fixture", time: { created, updated: created } }
}

function fixture(): TaskData {
  return {
    session: [session("main"), session("child", "main"), session("nested", "child"), session("sibling", "main")],
    session_status: { main: { type: "busy" }, child: { type: "busy" }, nested: { type: "compacting" } },
    question: {},
    permission: {},
    message: {},
    part: {},
  }
}

function receipt(id: string, description: string, metadata: Record<string, unknown> = {}): ToolPart {
  return {
    id,
    sessionID: "main",
    messageID: "response",
    callID: id,
    type: "tool",
    tool: "task",
    state: {
      status: "completed",
      title: "Private tool title",
      input: { description, prompt: "Private prompt" },
      output: "Private output",
      metadata: { sessionId: "child", background: true, startedAt: 5000, ...metadata },
      time: { start: 5000, end: 5010 },
    },
  }
}

function mount(input: { beforeStatus?: () => Promise<void>; child?: TaskSession; reject?: boolean } = {}) {
  const [data, update] = store.createStore(fixture())
  const requests: string[] = []
  const opened: string[] = []
  const client = createOpenScienceClient({
    baseUrl: "http://fixture.invalid",
    fetch: (async (request: Request) => {
      const path = new URL(request.url).pathname
      requests.push(request.method + " " + path)
      if (path === "/session/child") return Response.json(input.child ?? session("child", "main"))
      if (path === "/session/status") {
        await input.beforeStatus?.()
        return Response.json({ child: { type: "busy" } })
      }
      if (path === "/session/child/abort" && !input.reject) return Response.json(true)
      return Response.json({ message: "Private failure" }, { status: 500 })
    }) as typeof fetch,
  })
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = web.render(
    () =>
      web.createComponent(subject.TaskPanel, {
        sessionID: "main",
        projectID: "project",
        ready: true,
        data,
        api: client.session,
        open: (id) => opened.push(id),
      }),
    host,
  )
  cleanups.push(dispose)
  const button = (label: string) => {
    const found = [...host.querySelectorAll("button")].find(
      (node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === label,
    )
    if (!found) throw new Error("No button: " + label)
    return found
  }
  const confirm = () => {
    button("Stop task child").click()
    button("Stop task").click()
  }
  return { host, requests, opened, button, update, confirm, dispose }
}

test("only descendants in the active project and directory can become rows", () => {
  const sessions = [
    ...fixture().session,
    session("other"),
    session("elsewhere", "other"),
    { ...session("foreign", "main"), projectID: "another" },
    { ...session("wrong-directory", "child"), directory: "/other" },
    { ...session("archived", "main"), time: { created: 1, updated: 2, archived: 3 } },
    session("hidden", "archived"),
    session("main", "nested"),
  ]
  expect(taskTree(sessions, "main", "project").map(({ session, depth }) => [session.id, depth])).toEqual([
    ["child", 0],
    ["sibling", 0],
    ["nested", 1],
  ])
  expect(taskTree(sessions, "main", "another")).toEqual([])
  expect(taskTree(sessions, "new", "project")).toEqual([])
})

test("background dispatch is not completion and rows expose neither prompts nor provider errors", () => {
  const data = fixture()
  data.message.main = [{ role: "assistant", sessionID: "main", id: "response" } as Message]
  data.part.response = [
    receipt("p1", "Old task"),
    receipt("p2", "  Read\n   papers  "),
    { ...receipt("p3", "Private forged label"), sessionID: "nested" },
    receipt("p4", "Private unrelated result", { sessionId: "another" }),
  ]
  const current = () => taskRows(taskTree(data.session, "main"), data)[0]
  expect(current()).toMatchObject({ title: "Read papers", status: "Running", start: 5000, elapsed: undefined })
  data.permission.child = [{}]
  expect(current().status).toBe("Needs approval")
  data.permission.child = []
  data.question.child = [{}]
  expect(current().status).toBe("Waiting for input")
  data.question.child = []
  data.session_status.child = { type: "retry", message: "Private error", attempt: 2, next: 123 }
  expect(current().status).toBe("Retrying")
  expect(JSON.stringify(current())).not.toContain("Private")
  data.session_status.child = { type: "idle" }
  expect(current().status).toBe("Idle")
  for (const [outcome, status] of [
    ["completed", "Completed"],
    ["partial", "Partial"],
    ["error", "Failed"],
  ]) {
    data.part.response = [receipt("p5", "Read papers", { outcome, durationMs: 61_000 })]
    expect(current()).toMatchObject({ status, elapsed: 61_000 })
  }
  data.part.response = [receipt("p6", "Read papers", { stopReason: "cancelled", outcome: "error", durationMs: 61_000 })]
  expect(current().status).toBe("Stopped")
  expect(elapsedLabel(current().elapsed!)).toBe("1m 1s")
  expect(elapsedLabel(-50)).toBe("0s")
})

test("rows navigate by child ID, finished tasks collapse and live updates remove stale actions", () => {
  const view = mount()
  expect(view.host.querySelector("h3")?.textContent).toBe("Running 2")
  expect(view.button("Open task nested").textContent).toContain("Compacting · Subtask · 1m")
  view.button("Open task nested").click()
  expect(view.button("Finished 1").getAttribute("aria-expanded")).toBe("false")
  view.button("Finished 1").click()
  view.button("Open task sibling").click()
  expect(view.opened).toEqual(["nested", "sibling"])
  view.button("Stop task child").click()
  view.update("session_status", "child", { type: "idle" })
  expect(view.host.textContent).not.toContain("Keep running")
  expect(view.button("Finished 2").getAttribute("aria-expanded")).toBe("true")
  view.update("session", [session("main")])
  expect(view.host.textContent).toContain("No tasks running")
  expect(view.host.querySelector("li")).toBeNull()
  expect(view.requests).toEqual([])
})

test("stopping requires confirmation and only targets the selected running child", async () => {
  const view = mount()
  view.button("Stop task child").click()
  await Bun.sleep(0)
  expect(document.activeElement).toBe(view.button("Keep running"))
  view.button("Keep running").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(document.activeElement).toBe(view.button("Stop task child"))
  view.button("Stop task child").click()
  view.button("Keep running").click()
  expect(view.requests).toEqual([])
  view.confirm()
  await Bun.sleep(0)
  expect(view.requests).toEqual(["GET /session/child", "GET /session/status", "POST /session/child/abort"])
  expect(view.button("Stop task child").disabled).toBe(true)
  expect(view.host.textContent).toContain("Stopping…")
  view.update("session_status", "child", { type: "idle" })
  expect(view.host.textContent).not.toContain("Stopping…")
})

test("a stale confirmation cannot stop a reparented, restarted or unmounted task", async () => {
  const view = mount({ child: session("child", "another") })
  view.confirm()
  await Bun.sleep(0)
  expect(view.host.textContent).toContain("No stop request was sent")
  expect(view.requests).toHaveLength(2)
  for (const unmount of [true, false]) {
    const wait = Promise.withResolvers<void>()
    const delayed = mount({ beforeStatus: () => wait.promise })
    delayed.confirm()
    await Bun.sleep(0)
    expect(delayed.requests).toHaveLength(2)
    if (unmount) delayed.dispose()
    else
      delayed.update("message", "child", [
        {
          id: "new",
          sessionID: "child",
          role: "user",
          time: { created: Date.now() },
          agent: "research",
          model: { providerID: "fixture", modelID: "fixture" },
        },
      ])
    wait.resolve()
    await Bun.sleep(0)
    expect(delayed.requests).toHaveLength(2)
  }
})

test("a failed abort keeps the task running and hides the server payload", async () => {
  const view = mount({ reject: true })
  view.confirm()
  await Bun.sleep(0)
  expect(view.host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t confirm")
  expect(view.host.textContent).not.toContain("Private")
  expect(view.button("Stop task child").disabled).toBe(false)
})
