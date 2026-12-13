import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../test/vite"
import type { FileDiff } from "@synsci/sdk/v2/client"
import { changePath, changeSummary, previewIssue } from "./changes"

const server = await createTestServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const solidjs = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const renderer = (await server.ssrLoadModule("@synsci/ui/context/diff")) as typeof import("@synsci/ui/context/diff")
const view = (await server.ssrLoadModule("/src/atlas/ChangesPane.tsx")) as typeof import("./ChangesPane")
type Source = NonNullable<Parameters<typeof view.ConversationChanges>[0]["source"]>
const cleanups: Array<() => void> = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))
afterAll(() => server.close())

const file = (name: string): FileDiff => ({
  file: name,
  before: "Original\n",
  after: "Changed\nAgain\n",
  additions: 2,
  deletions: 1,
})

function source(read: Source["read"]) {
  const opened: string[] = []
  const listeners = new Set<(files: FileDiff[]) => void>()
  return {
    read,
    opened,
    listeners,
    path: (path: string) => changePath("/repo", "/repo", path),
    open: (path: string) => opened.push(path),
    listen: (receive: (files: FileDiff[]) => void) => {
      listeners.add(receive)
      return () => listeners.delete(receive)
    },
    emit: (files: FileDiff[]) => listeners.forEach((listener) => listener(files)),
  }
}

function mount(initial?: Source) {
  const host = document.createElement("div")
  document.body.append(host)
  const [current, change] = solidjs.createSignal(initial)
  // The shared diff renderer uses browser workers. Capture what the pane
  // hands to its renderer without starting a worker in the test DOM.
  const preview = (props: { before: { contents: string }; after: { contents: string } }) =>
    props.before.contents + " → " + props.after.contents
  const dispose = web.render(
    () =>
      solidjs.createComponent(renderer.DiffComponentProvider, {
        component: preview,
        get children() {
          return solidjs.createComponent(view.ConversationChanges, {
            get source() {
              return current()
            },
          })
        },
      }),
    host,
  )
  cleanups.push(dispose, () => host.remove())
  return {
    host,
    change,
    click: (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click(),
  }
}

test("opens only worktree snapshots within the current project, including nested project roots", () => {
  expect(changePath("/repo/project", "/repo", "project/src/δ.ts")).toBe("src/δ.ts")
  expect(changePath("C:\\Repo\\Project", "c:/repo", "project/src/δ.ts")).toBe("src/δ.ts")
  for (const name of ["project2/other", "project/../other", "/project/file", "project/..\\other", "project/C:/file"])
    expect(changePath("/repo/project", "/repo", name)).toBeUndefined()
})

test("shows counts, switches a single inline preview, and opens the file on explicit request", async () => {
  const data = [file("dir/a.md"), file("b.ts")]
  const session = source(async () => data)
  const pane = mount(session)
  await Promise.resolve()
  expect(changeSummary(data)).toEqual({ files: 2, additions: 4, deletions: 2 })
  expect(pane.host.textContent).toContain("2 files+4−2")
  pane.click("Review changes to dir/a.md")
  expect(pane.host.textContent).toContain("Original\n → Changed\nAgain")
  expect(session.opened).toEqual([])
  pane.click("Open dir/a.md")
  expect(session.opened).toEqual(["dir/a.md"])
  pane.click("Review changes to b.ts")
  expect(pane.host.querySelectorAll("[aria-expanded=true]")).toHaveLength(1)
  expect(pane.host.querySelector('[aria-label="Open dir/a.md"]')).toBeNull()
  session.emit([])
  expect(pane.host.textContent).toContain("No file changes")
})

test("new streamed changes supersede a pending request and switching conversations removes old contents", async () => {
  const delayed = Promise.withResolvers<FileDiff[]>()
  const old = source(() => delayed.promise)
  const pane = mount()
  expect(pane.host.textContent).toContain("Open a conversation")
  pane.change(old)
  old.emit([file("latest.md")])
  delayed.resolve([file("stale.md")])
  await Promise.resolve()
  expect(pane.host.textContent).toContain("latest.md")
  expect(pane.host.textContent).not.toContain("stale.md")
  const next = Promise.withResolvers<FileDiff[]>()
  let signal: AbortSignal | undefined
  pane.change(
    source((request) => {
      signal = request
      return next.promise
    }),
  )
  expect(old.listeners.size).toBe(0)
  expect(pane.host.textContent).not.toContain("latest.md")
  pane.change(source(async () => [file("private.md")]))
  expect(signal?.aborted).toBe(true)
  next.resolve([file("late.md")])
  await Promise.resolve()
  expect(pane.host.textContent).toContain("private.md")
  expect(pane.host.textContent).not.toContain("late.md")
})

test("recovers from a failed read, limits initial rendering, filters across pages and guards oversized snapshots", async () => {
  const data = Array.from({ length: 52 }, (_, index) => file(`item-${index}.txt`))
  data[51]!.after = "x".repeat(160001)
  let ready = false
  const pane = mount(
    source(async () => {
      if (!ready) throw new Error("server details")
      return data
    }),
  )
  await Promise.resolve()
  expect(pane.host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t load")
  expect(pane.host.textContent).not.toContain("server details")
  ready = true
  pane.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click()
  await Promise.resolve()
  expect(pane.host.querySelectorAll("button[aria-expanded]")).toHaveLength(50)
  const input = pane.host.querySelector("input")!
  input.value = "ITEM-51"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  pane.click("Review changes to item-51.txt")
  expect(pane.host.textContent).toContain("Too large")
  expect(pane.host.textContent).not.toContain("x".repeat(1000))
  expect(previewIssue({ ...file("image.png"), before: "", after: "" })).toContain("No text")
  expect(previewIssue({ ...file("huge.txt"), before: "x\n".repeat(9000) })).toContain("Too large")
})
