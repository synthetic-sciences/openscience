import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { sideChatTitle } from "./side-chat"
import { createOpenScienceClient, type OpenScienceClient } from "@synsci/sdk/v2/client"
import { createTestServer } from "../../test/vite"
import solid from "vite-plugin-solid"

const root = fileURLToPath(new URL("../..", import.meta.url))
const source = `
import { createStore } from "solid-js/store"
export const [data,set] = createStore({config:{},session_status:{},message:{},part:{},permission:{},question:{}})
export const sdk = {directory:"/study",projectID:"project_test",scope:"project_test",event:{on:()=>()=>{}}}
export const paths=[]
export const usePrompt=()=>({quote:()=>false})
export const useNavigate=()=>path=>paths.push(path)
export const useSDK=()=>sdk
export const useSync=()=>({data,session:{get:()=>undefined,sync:async id=>{await sdk.client.session.messages({sessionID:id})}}})
export const useLocal=()=>({
  agent:{current:()=>({name:"research"})},
  model:{current:()=>({id:"example",name:"Example",provider:{id:"openai-codex",source:"custom"}}),
    variant:{prompt:()=>"high"},tier:{prompt:()=>"fast"},context:{prompt:()=>64000}}
})
`
const modules = new Set([
  "@solidjs/router",
  ...["sdk", "sync", "local", "prompt"].map((name) => root + "/src/context/" + name),
])
const vite = await createTestServer({
  configFile: false,
  root,
  logLevel: "silent",
  plugins: [
    {
      name: "side-chat-scope",
      enforce: "pre",
      resolveId: (id) => (modules.has(id) ? "\0side-chat-fixture" : undefined),
      load: (id) => (id === "\0side-chat-fixture" ? source : undefined),
    },
    solid({ ssr: false, dev: false }),
  ],
  server: { middlewareMode: true, watch: null },
  appType: "custom",
  resolve: { alias: { "@": root + "/src" }, conditions: ["browser", "production"], dedupe: ["solid-js"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const subject = (await vite.ssrLoadModule("/src/atlas/SideChat.tsx")) as typeof import("./SideChat")
const fixture = (await vite.ssrLoadModule("\0side-chat-fixture")) as {
  sdk: { client: OpenScienceClient; url: string }
  paths: string[]
  set: (...args: unknown[]) => void
}
const cleanups: (() => void)[] = []
afterAll(() => vite.close())
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup())
  document.body.replaceChildren()
  fixture.paths.length = 0
})
const Response = (await Bun.fetch("data:text/plain,")).constructor as typeof globalThis.Response
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

function scenario(primary: string, saved = false, options: { parentID?: string; delivery?: Promise<void> } = {}) {
  const id = "ses_side_" + primary.slice(4)
  const metadata = {
    projectID: "project_test",
    directory: "/study",
    workspace: "isolated",
    time: { created: 1, updated: 1 },
  }
  const requests: { path: string; body?: unknown }[] = []
  const json = (body: unknown, init: ResponseInit = {}) =>
    Response.json(body, {
      ...init,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      },
    })
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "OPTIONS") return json({})
      const path = new URL(request.url).pathname
      const raw = await request.text()
      requests.push({ path, body: raw ? JSON.parse(raw) : undefined })
      if (
        request.headers.get("x-openscience-project") !== "project_test" ||
        request.headers.get("x-openscience-directory") !== "/study"
      )
        return json({}, { status: 403 })
      if (path === "/session/" + primary)
        return json({ ...metadata, id: primary, projectID: "project_test", parentID: options.parentID })
      if (path === "/session" && request.method === "POST") saved = true
      if (path === "/session/" + id || path === "/session")
        return saved ? json({ ...metadata, id }) : json({}, { status: 404 })
      if (path.endsWith("/message")) return json([])
      if (path === "/runtime/capabilities")
        return json({ protocolVersion: "1.0", idempotentPrompts: true, richInputs: true })
      if (path === "/runtime/prompt") {
        await options.delivery
        return json({ sessionID: id, runID: "run_test", status: "accepted" }, { status: 202 })
      }
      if (path === "/session/" + id + "/abort") return json(true)
      return json({}, { status: 400 })
    },
  })
  cleanups.push(() => void service.stop(true))
  fixture.sdk.url = service.url.origin
  fixture.sdk.client = createOpenScienceClient({
    baseUrl: service.url.origin,
    directory: "/study",
    projectID: "project_test",
    throwOnError: true,
  })
  const mount = (sessionID = primary, onNavigate?: () => void) => {
    const host = document.createElement("div")
    document.body.append(host)
    const dispose = web.render(() => web.createComponent(subject.SideChat, { sessionID, onNavigate }), host)
    cleanups.push(dispose)
    return { host, dispose }
  }
  return { mount, requests, id, metadata }
}

test("the first explicit send creates one isolated companion and uses only its own text and the selected route", async () => {
  const { requests, mount, id } = scenario("ses_main")
  const { host } = mount()
  const input = () => host.querySelector<HTMLTextAreaElement>("[data-side-chat-input]")
  await until(() => !!input())
  expect(requests.map((r) => r.path)).toEqual(["/session/ses_main", "/session/ses_side_main"])
  input()!.value = "A separate question"
  input()!.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }))
  expect(requests).toHaveLength(2)
  input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await until(() => requests.some((r) => r.path === "/session/" + id + "/message"))
  expect(requests.find((r) => r.path === "/session")?.body).toMatchObject({ id, workspace: "isolated" })
  expect(requests.filter((r) => r.path === "/runtime/prompt").map((r) => r.body)).toEqual([
    expect.objectContaining({
      sessionID: id,
      model: { modelID: "example", providerID: "openai-codex" },
      variant: "high",
      tier: "fast",
      context: 64000,
      parts: [expect.objectContaining({ type: "text", text: "A separate question" })],
    }),
  ])
  expect(input()?.value).toBe("")
  fixture.set("session_status", id, { type: "busy" })
  fixture.set("permission", id, [{ id: "per_1" }])
  host.querySelector<HTMLButtonElement>(".side-chat__review")!.click()
  await until(() => fixture.paths.length > 0)
  expect(fixture.paths).toEqual(["/project_test/session/" + id])
  host.querySelector<HTMLButtonElement>('[aria-label="Stop side chat"]')!.click()
  await until(() => requests.some((r) => r.path === "/session/" + id + "/abort"))
  expect(requests.some((r) => r.path === "/session/ses_main/abort")).toBe(false)
})

test("a reopened side chat follows only visible parts of its own transcript and restores an independent draft", async () => {
  const { mount, id, requests } = scenario("ses_private", true)
  const { host, dispose } = mount()
  await until(() => !!host.querySelector("textarea"))
  fixture.set("message", id, [{ id: "msg_reply", role: "assistant", sessionID: id }])
  const part = { id: "prt_a", messageID: "msg_reply", sessionID: id, type: "text", text: "Hello" }
  fixture.set("part", "msg_reply", [
    part,
    { ...part, text: "secret", synthetic: true },
    { ...part, text: "main only", sessionID: "ses_private" },
  ])
  expect(host.textContent).toContain("Hello")
  fixture.set("part", "msg_reply", 0, "text", "Streamed reply")
  expect(host.textContent).toContain("Streamed reply")
  expect(host.textContent).not.toContain("secret")
  expect(host.textContent).not.toContain("main only")
  const input = host.querySelector("textarea")!
  input.value = "Unsaved"
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  dispose()
  const reopened = mount()
  await until(() => !!reopened.host.querySelector("textarea"))
  expect(reopened.host.querySelector("textarea")!.value).toBe("Unsaved")
  expect(requests.some((r) => !!r.body)).toBe(false)
})

test("a delayed side reply leaves focus in the main chat once the user returns there", async () => {
  const delivery = Promise.withResolvers<void>()
  const { mount, requests } = scenario("ses_focus", true, { delivery: delivery.promise })
  const { host } = mount()
  const main = document.createElement("textarea")
  document.body.append(main)
  await until(() => !!host.querySelector("textarea"))
  const input = host.querySelector("textarea")!
  input.value = "Review notes"
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  expect(document.activeElement).toBe(input)
  await until(() => requests.some((r) => r.path === "/runtime/prompt"))
  main.focus()
  delivery.resolve()
  await until(() => input.value === "")
  expect(document.activeElement).toBe(main)
})

test("remounting while a send is pending keeps one submission and clears the delivered draft", async () => {
  const delivery = Promise.withResolvers<void>()
  const { mount, requests } = scenario("ses_pending", true, { delivery: delivery.promise })
  const { host, dispose } = mount()
  await until(() => !!host.querySelector("textarea"))
  const input = host.querySelector("textarea")!
  input.value = "One submission"
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await until(() => requests.some((r) => r.path === "/runtime/prompt"))
  dispose()
  const reopened = mount()
  await until(() => !!reopened.host.querySelector("textarea"))
  const next = reopened.host.querySelector("textarea")!
  expect(next.readOnly).toBe(true)
  next.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  delivery.resolve()
  await until(() => next.value === "" && !next.readOnly)
  expect(requests.filter((r) => r.path === "/runtime/prompt")).toHaveLength(1)
})

test("a delegated task links back to its parent without opening a companion", async () => {
  const { mount, requests } = scenario("ses_task", false, { parentID: "ses_owner" })
  const steps: number[] = []
  const { host } = mount("ses_task", () => steps.push(fixture.paths.length))
  await until(() => !!host.querySelector("button"))
  expect(host.querySelector("textarea")).toBeNull()
  expect(host.querySelector('[role="alert"]')).toBeNull()
  const button = host.querySelector("button")!
  expect(button.textContent).toContain("Open parent conversation")
  button.click()
  expect(steps).toEqual([0])
  expect(fixture.paths).toEqual(["/project_test/session/ses_owner"])
  expect(requests.map((request) => request.path)).toEqual(["/session/ses_task"])
})

test("a mismatched workspace is never hydrated or submitted", async () => {
  const { mount, metadata, requests } = scenario("ses_wrong", true)
  metadata.projectID = "other"
  const { host } = mount()
  await until(() => !!host.querySelector('[role="alert"]'))
  expect(host.querySelector("textarea")).toBeNull()
  expect(requests.map((r) => r.path)).toEqual(["/session/ses_wrong", "/session/ses_side_wrong"])
})

test("a full companion goes back to its main conversation without creating another side chat", async () => {
  const { mount, id, requests } = scenario("ses_full", true)
  const { host } = mount(id)
  await until(() => !!host.querySelector("button"))
  host.querySelector("button")!.click()
  await until(() => fixture.paths.length > 0)
  expect(fixture.paths).toEqual(["/project_test/session/ses_full"])
  expect(requests.map((item) => item.path)).toEqual([
    "/session/ses_full",
    "/session/ses_side_full",
    "/session/ses_full",
    "/session/ses_side_full",
  ])
  expect(host.querySelector("textarea")).toBeNull()
})

test("concurrent windows address the same companion with distinct submissions", async () => {
  const { mount, requests, id } = scenario("ses_concurrent")
  const windows = [mount(), mount()]
  await until(() => windows.every((item) => !!item.host.querySelector("textarea")))
  for (const [index, item] of windows.entries()) {
    const input = item.host.querySelector("textarea")!
    input.value = "Note " + index
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  }
  await until(() => requests.filter((r) => r.path.endsWith("/message")).length === 2)
  const writes = requests
    .filter((r) => r.path === "/runtime/prompt")
    .map((r) => r.body as { sessionID: string; messageID: string; parts: { text: string }[] })
  expect(writes.map((w) => w.sessionID)).toEqual([id, id])
  expect(writes.map((w) => w.parts[0]!.text).sort()).toEqual(["Note 0", "Note 1"])
  expect(new Set(writes.map((w) => w.messageID)).size).toBe(2)
  expect(requests.filter((r) => r.path === "/session").every((r) => (r.body as { id: string }).id === id)).toBe(true)
})

test("losing ownership while open prevents new messages and aborts", async () => {
  const { mount, requests, metadata, id } = scenario("ses_moved", true)
  const { host } = mount()
  await until(() => !!host.querySelector("textarea"))
  metadata.directory = "/other"
  const input = host.querySelector("textarea")!
  input.value = "Private question"
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await until(() => !!host.querySelector('[role="alert"]'))
  expect(input.value).toBe("Private question")
  fixture.set("session_status", id, { type: "busy" })
  host.querySelector<HTMLButtonElement>('[aria-label="Stop side chat"]')!.click()
  await until(() => !!host.querySelector('[role="alert"]')?.textContent?.includes("stop"))
  expect(requests.some((item) => item.path === "/runtime/prompt" || item.path.endsWith("/abort"))).toBe(false)
})

test("only an unrenamed, isolated companion can display its own project's parent title", () => {
  const main = {
    id: "ses_parent",
    directory: "/study",
    title: "Observation dates",
    projectID: "project_test",
    slug: "dates",
    version: "1",
    time: { created: 1, updated: 2 },
  }
  const side = { ...main, id: "ses_side_parent", workspace: "isolated" as const, title: "Side chat" }
  expect(sideChatTitle(side, () => main)).toBe("Side chat · Observation dates")
  expect(sideChatTitle({ ...side, title: "Side chat · parent" }, () => main)).toBe("Side chat · Observation dates")
  expect(sideChatTitle({ ...side, title: "My notes" }, () => main)).toBe("My notes")
  expect(sideChatTitle({ ...side, workspace: "project" }, () => main)).toBe("Side chat")
  for (const other of [
    undefined,
    { ...main, id: "ses_other" },
    { ...main, directory: "/other" },
    { ...main, projectID: "project_other" },
    { ...main, time: { ...main.time, archived: 3 } },
  ])
    expect(sideChatTitle(side, () => other)).toBe("Side chat")
})
