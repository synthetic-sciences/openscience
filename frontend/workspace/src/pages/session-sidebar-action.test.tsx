import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"
import { createContextState } from "@/atlas/store/ui"
import type { Platform } from "@/context/platform"

// Context providers only propagate when every module — including solid-js itself —
// is evaluated by the same runtime, so load the subject and the contexts through
// one vite instance (see transcript-hydration.test.ts for the full rationale).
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
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const solidCore = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const platform = (await server.ssrLoadModule("/src/context/platform.tsx")) as typeof import("@/context/platform")
const language = (await server.ssrLoadModule("/src/context/language.tsx")) as typeof import("@/context/language")
const subject = (await server.ssrLoadModule(
  "/src/pages/session-sidebar-action.tsx",
)) as typeof import("./session-sidebar-action")

const cleanups: Array<() => void> = []

afterAll(() => server.close())

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const platformValue: Platform = {
  platform: "web",
  openLink() {},
  back() {},
  forward() {},
  restart: async () => {},
  notify: async () => {},
  fetch: (async () => new Response("{}")) as unknown as typeof globalThis.fetch,
}

const mount = (view: () => any) => {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        web.createComponent(platform.PlatformProvider, {
          value: platformValue,
          get children() {
            return web.createComponent(language.LanguageProvider, {
              get children() {
                return view()
              },
            })
          },
        }),
      host,
    ),
  )
  return host
}

const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

describe("SessionSidebarActions", () => {
  test("invokes the current callback supplied by its parent", async () => {
    const calls: string[] = []
    const [action, setAction] = solidCore.createSignal(() => calls.push("initial"))
    const host = mount(() =>
      web.createComponent(subject.SidebarAction, {
        label: "Files",
        detail: "Project files",
        ariaLabel: "Open project files",
        get onClick() {
          return action()
        },
        children: "F",
      }),
    )
    setAction(() => () => calls.push("current"))
    button(host, "Open project files")!.click()
    expect(calls).toEqual(["current"])
  })

  test("keeps Files, Terminal, and Compute reachable in the compact menu", async () => {
    const state = createContextState()
    const compact = mount(() =>
      web.createComponent(subject.CompactContextActions, {
        get context() {
          return state.context()
        },
        get contextOpen() {
          return state.open()
        },
        onContext: state.openContext,
      }),
    )
    const menu = (label: string) =>
      Array.from(compact.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find(
        (item) => item.textContent?.trim() === label,
      )

    menu("Files")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("files")
    expect(state.open()).toBe(true)

    menu("Terminal")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("terminal")
    expect(state.open()).toBe(true)

    menu("Compute")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("kernels")
    expect(menu("Gateway")).toBeUndefined()
    expect(menu("Evidence")).toBeUndefined()
    expect(menu("Trace")).toBeUndefined()

    const connected = mount(() =>
      web.createComponent(subject.CompactContextActions, {
        context: "kernels",
        contextOpen: true,
        onContext: () => {},
      }),
    )
    expect(
      Array.from(connected.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Compute")
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(connected.textContent).not.toContain("Gateway")
    expect(connected.textContent).not.toContain("Trace")
  })

  test("never exposes Gateway or Trace in public project navigation", async () => {
    const hidden = mount(() =>
      web.createComponent(subject.SessionSidebarActions, { context: "trace", contextOpen: true, onContext: () => {} }),
    )
    const canvas = mount(() =>
      web.createComponent(subject.SessionSidebarActions, { context: "canvas", contextOpen: true, onContext: () => {} }),
    )

    expect(button(hidden, "Open session trace")).toBeNull()
    expect(button(canvas, "Open Gateway")).toBeNull()
  })

  test("keeps rail labels semantic while visual density stays in the shell CSS", async () => {
    const action = mount(() =>
      web.createComponent(subject.SidebarAction, {
        label: "New research",
        detail: "Start a session",
        ariaLabel: "New research",
        shortcut: "⌘N",
        onClick: () => {},
        children: "",
      }),
    )
    const actions = mount(() =>
      web.createComponent(subject.SessionSidebarActions, {
        context: "canvas",
        contextOpen: false,
        onContext: () => {},
      }),
    )

    expect(action.querySelector(".session-sidebar__action-copy strong")?.textContent).toBe("New research")
    expect(action.querySelector(".session-sidebar__action-copy > span")?.textContent).toBe("Start a session")
    expect(action.querySelector("kbd")?.textContent).toBe("⌘N")
    expect(button(action, "New research")?.dataset.tooltip).toBe("New research")
    expect(button(action, "New research")?.hasAttribute("title")).toBe(false)
    expect(actions.querySelector(".session-sidebar__group-label")?.textContent?.trim()).toBe("Workspace")
  })

  test("opens contextual surfaces without toggling the active surface closed", async () => {
    const state = createContextState()
    const host = mount(() =>
      web.createComponent(subject.SessionSidebarActions, {
        get context() {
          return state.context()
        },
        get contextOpen() {
          return state.open()
        },
        onContext: state.openContext,
      }),
    )

    button(host, "Open project files")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("files")
    expect(state.open()).toBe(true)

    button(host, "Open project terminal")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("terminal")
    expect(state.open()).toBe(true)

    button(host, "Open project compute")?.click()
    await Promise.resolve()
    expect(state.context()).toBe("kernels")

    const selected = mount(() =>
      web.createComponent(subject.SessionSidebarActions, { context: "canvas", contextOpen: true, onContext: () => {} }),
    )
    expect(button(selected, "Open Gateway")).toBeNull()
    expect(button(selected, "Open project terminal")).not.toBeNull()
    expect(button(selected, "Open Evidence")).toBeNull()

    const files = mount(() =>
      web.createComponent(subject.SessionSidebarActions, { context: "files", contextOpen: true, onContext: () => {} }),
    )
    expect(button(files, "Open project files")?.getAttribute("aria-pressed")).toBe("true")
    expect(button(files, "Open Gateway")).toBeNull()
  })

  test("keeps file details and provenance out of project navigation", async () => {
    const navigation = mount(() =>
      web.createComponent(subject.SessionSidebarActions, { context: "files", contextOpen: true, onContext: () => {} }),
    )

    expect(button(navigation, "Open file details")).toBeNull()
    expect(navigation.textContent).not.toContain("Provenance")
  })
})
