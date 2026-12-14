import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { JSX } from "solid-js"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"

const cleanups: Array<() => void> = []
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web", "solid-js/store"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const runtime = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const store = (await server.ssrLoadModule("/src/atlas/store/ui.ts")) as typeof import("../atlas/store/ui")
const subject = (await server.ssrLoadModule(
  "/src/pages/session-sidebar-action.tsx",
)) as typeof import("./session-sidebar-action")

afterAll(() => server.close())

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const mount = (view: () => JSX.Element) => {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(web.render(view, host))
  return host
}

const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

describe("SessionSidebarActions", () => {
  test("invokes the current callback supplied by its parent", async () => {
    const calls: string[] = []
    const [action, setAction] = runtime.createSignal(() => calls.push("initial"))
    const host = mount(() =>
      runtime.createComponent(subject.SidebarAction, {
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
    const state = store.createContextState()
    const compact = mount(() =>
      runtime.createComponent(subject.CompactContextActions, {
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
      runtime.createComponent(subject.CompactContextActions, {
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
      runtime.createComponent(subject.SessionSidebarActions, {
        context: "trace",
        contextOpen: true,
        onContext: () => {},
      }),
    )
    const canvas = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
        context: "canvas",
        contextOpen: true,
        onContext: () => {},
      }),
    )

    expect(button(hidden, "Open session trace")).toBeNull()
    expect(button(canvas, "Open Gateway")).toBeNull()
  })

  test("keeps rail labels semantic while visual density stays in the shell CSS", async () => {
    const action = mount(() =>
      runtime.createComponent(subject.SidebarAction, {
        label: "New research",
        detail: "Start a session",
        ariaLabel: "New research",
        shortcut: "⌘N",
        onClick: () => {},
        children: "N",
      }),
    )
    const actions = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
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
    expect(button(actions, "More workspace tools")?.getAttribute("aria-haspopup")).toBe("true")
  })

  test("opens contextual surfaces without toggling the active surface closed", async () => {
    const state = store.createContextState()
    const host = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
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

    expect(button(host, "More workspace tools")?.getAttribute("data-selected")).toBeNull()
    state.openContext("kernels")
    expect(button(host, "More workspace tools")?.getAttribute("data-selected")).toBe("true")

    const selected = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
        context: "canvas",
        contextOpen: true,
        onContext: () => {},
      }),
    )
    expect(button(selected, "Open Gateway")).toBeNull()
    expect(button(selected, "Open project terminal")).not.toBeNull()
    expect(button(selected, "Open Evidence")).toBeNull()

    const files = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
        context: "files",
        contextOpen: true,
        onContext: () => {},
      }),
    )
    expect(button(files, "Open project files")?.getAttribute("aria-pressed")).toBe("true")
    expect(button(files, "Open Gateway")).toBeNull()
  })

  test("keeps Browser on the desktop sidebar and Browser references in the compact menu", async () => {
    const desktop = window as unknown as { openscienceDesktop?: unknown }
    const before = desktop.openscienceDesktop
    try {
      // The web workspace (or a shell whose engine did not start): no Browser action.
      desktop.openscienceDesktop = undefined
      const web = mount(() =>
        runtime.createComponent(subject.SessionSidebarActions, {
          context: "files",
          contextOpen: true,
          onContext: () => {},
        }),
      )
      expect(button(web, "Open the browser")).toBeNull()
      const webMenu = mount(() =>
        runtime.createComponent(subject.CompactContextActions, {
          context: "files",
          contextOpen: true,
          onContext: () => {},
        }),
      )
      expect(
        Array.from(webMenu.querySelectorAll('button[role="menuitem"]')).map((item) => item.textContent?.trim()),
      ).not.toContain("Browser")

      // Browser references are desktop-app only as well.
      expect(button(web, "Open browser references")).toBeNull()
      expect(webMenu.textContent).not.toContain("Browser references")

      desktop.openscienceDesktop = { visual: {} }
      const state = store.createContextState()
      const host = mount(() =>
        runtime.createComponent(subject.SessionSidebarActions, {
          get context() {
            return state.context()
          },
          get contextOpen() {
            return state.open()
          },
          onContext: state.openContext,
        }),
      )
      expect(button(host, "Open browser references")).toBeNull()
      button(host, "Open the browser")!.click()
      await Promise.resolve()
      expect(state.context()).toBe("visual")
      expect(state.open()).toBe(true)
      const pressed = mount(() =>
        runtime.createComponent(subject.SessionSidebarActions, {
          context: "visual",
          contextOpen: true,
          onContext: () => {},
        }),
      )
      expect(button(pressed, "Open the browser")?.getAttribute("aria-pressed")).toBe("true")

      const opened: string[] = []
      const menu = mount(() =>
        runtime.createComponent(subject.CompactContextActions, {
          context: "files",
          contextOpen: true,
          onContext: (c) => opened.push(c),
        }),
      )
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Browser")!
        .click()
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Browser references")!
        .click()
      expect(opened).toEqual(["visual", "references"])

      // In the person's language.
      const zh = mount(() =>
        runtime.createComponent(subject.SessionSidebarActions, {
          context: "files",
          contextOpen: true,
          onContext: () => {},
          t: (key) => (key === "session.context.browser" ? "浏览器" : key),
        }),
      )
      expect(zh.textContent).toContain("浏览器")
    } finally {
      desktop.openscienceDesktop = before
    }
  })

  test("opening the Terminal or the Browser from a new conversation starts its session", async () => {
    expect(subject.contextNeedsSession("terminal")).toBe(true)
    expect(subject.contextNeedsSession("visual")).toBe(true)
    expect(subject.contextNeedsSession("files")).toBe(false)
    expect(subject.contextNeedsSession("kernels")).toBe(false)
  })

  test("keeps file details and provenance out of project navigation", async () => {
    const navigation = mount(() =>
      runtime.createComponent(subject.SessionSidebarActions, {
        context: "files",
        contextOpen: true,
        onContext: () => {},
      }),
    )

    expect(button(navigation, "Open file details")).toBeNull()
    expect(navigation.textContent).not.toContain("Provenance")
  })
})
