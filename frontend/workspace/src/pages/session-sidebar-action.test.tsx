import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createComponent, createSignal, type JSX } from "solid-js"
import { createContextState } from "@/atlas/store/ui"

const cleanups: Array<() => void> = []
const server = fileURLToPath(import.meta.resolve("solid-js/web"))
const browser = server.replace(/server\.js$/, "web.js")
const hyper = fileURLToPath(import.meta.resolve("solid-js/h"))
const source = (await Bun.file(hyper).text()).replace("from 'solid-js/web';", `from '${pathToFileURL(browser).href}';`)
const temp = await mkdtemp(join(tmpdir(), "openscience-sidebar-actions-"))
const module = join(temp, "h.mjs")
await Bun.write(module, source)
const h = (await import(pathToFileURL(module).href)).default
const render = (await import(browser)).render
Object.assign(globalThis, { React: { createElement: h, Fragment: h.Fragment } })

afterAll(() => rm(temp, { recursive: true, force: true }))

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const mount = (view: () => JSX.Element) => {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(render(view, host))
  return host
}

const button = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

describe("SessionSidebarActions", () => {
  test("invokes the current callback supplied by its parent", async () => {
    const subject = await import("./session-sidebar-action")
    const calls: string[] = []
    const [action, setAction] = createSignal(() => calls.push("initial"))
    const host = mount(() =>
      createComponent(subject.SidebarAction, {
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
    const subject = await import("./session-sidebar-action")
    const state = createContextState()
    const compact = mount(() => (
      <subject.CompactContextActions
        context={state.context()}
        contextOpen={state.open()}
        onContext={state.openContext}
      />
    ))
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

    const connected = mount(() => (
      <subject.CompactContextActions context="kernels" contextOpen={true} onContext={() => {}} />
    ))
    expect(
      Array.from(connected.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Compute")
        ?.getAttribute("aria-pressed"),
    ).toBe("true")
    expect(connected.textContent).not.toContain("Gateway")
    expect(connected.textContent).not.toContain("Trace")
  })

  test("never exposes Gateway or Trace in public project navigation", async () => {
    const subject = await import("./session-sidebar-action")
    const hidden = mount(() => (
      <subject.SessionSidebarActions context="trace" contextOpen={true} onContext={() => {}} />
    ))
    const canvas = mount(() => (
      <subject.SessionSidebarActions context="canvas" contextOpen={true} onContext={() => {}} />
    ))

    expect(button(hidden, "Open session trace")).toBeNull()
    expect(button(canvas, "Open Gateway")).toBeNull()
  })

  test("keeps rail labels semantic while visual density stays in the shell CSS", async () => {
    const subject = await import("./session-sidebar-action")
    const action = mount(() => (
      <subject.SidebarAction
        label="New research"
        detail="Start a session"
        ariaLabel="New research"
        shortcut="⌘N"
        onClick={() => {}}
      >
        <span />
      </subject.SidebarAction>
    ))
    const actions = mount(() => (
      <subject.SessionSidebarActions context="canvas" contextOpen={false} onContext={() => {}} />
    ))

    expect(action.querySelector(".session-sidebar__action-copy strong")?.textContent).toBe("New research")
    expect(action.querySelector(".session-sidebar__action-copy > span")?.textContent).toBe("Start a session")
    expect(action.querySelector("kbd")?.textContent).toBe("⌘N")
    expect(button(action, "New research")?.dataset.tooltip).toBe("New research")
    expect(button(action, "New research")?.hasAttribute("title")).toBe(false)
    expect(actions.querySelector(".session-sidebar__group-label")?.textContent?.trim()).toBe("Workspace")
  })

  test("opens contextual surfaces without toggling the active surface closed", async () => {
    const subject = (await import("./session-sidebar-action")) as typeof import("./session-sidebar-action") & {
      SessionSidebarActions?: (props: {
        context: "files" | "terminal" | "canvas" | "kernels" | "artifact"
        contextOpen: boolean
        onContext: (context: "files" | "terminal" | "canvas" | "kernels" | "artifact") => void
      }) => JSX.Element
    }
    expect(subject.SessionSidebarActions).toBeDefined()
    if (!subject.SessionSidebarActions) return

    const state = createContextState()
    const host = mount(() => (
      <subject.SessionSidebarActions
        context={state.context()}
        contextOpen={state.open()}
        onContext={state.openContext}
      />
    ))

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

    const selected = mount(() => (
      <subject.SessionSidebarActions context="canvas" contextOpen={true} onContext={() => {}} />
    ))
    expect(button(selected, "Open Gateway")).toBeNull()
    expect(button(selected, "Open project terminal")).not.toBeNull()
    expect(button(selected, "Open Evidence")).toBeNull()

    const files = mount(() => <subject.SessionSidebarActions context="files" contextOpen={true} onContext={() => {}} />)
    expect(button(files, "Open project files")?.getAttribute("aria-pressed")).toBe("true")
    expect(button(files, "Open Gateway")).toBeNull()
  })

  test("keeps Browser on the desktop sidebar and Browser references in the compact menu", async () => {
    const subject = await import("./session-sidebar-action")
    const desktop = window as unknown as { openscienceDesktop?: unknown }
    const before = desktop.openscienceDesktop
    try {
      // The web workspace (or a shell whose engine did not start): no Browser action.
      desktop.openscienceDesktop = undefined
      const web = mount(() => <subject.SessionSidebarActions context="files" contextOpen={true} onContext={() => {}} />)
      expect(button(web, "Open the browser")).toBeNull()
      const webMenu = mount(() => (
        <subject.CompactContextActions context="files" contextOpen={true} onContext={() => {}} />
      ))
      expect(
        Array.from(webMenu.querySelectorAll('button[role="menuitem"]')).map((item) => item.textContent?.trim()),
      ).not.toContain("Browser")

      // Browser references are desktop-app only as well.
      expect(button(web, "Open browser references")).toBeNull()
      expect(webMenu.textContent).not.toContain("Browser references")

      desktop.openscienceDesktop = { visual: {} }
      const state = createContextState()
      const host = mount(() => (
        <subject.SessionSidebarActions
          context={state.context()}
          contextOpen={state.open()}
          onContext={state.openContext}
        />
      ))
      expect(button(host, "Open browser references")).toBeNull()
      button(host, "Open the browser")!.click()
      await Promise.resolve()
      expect(state.context()).toBe("visual")
      expect(state.open()).toBe(true)
      const pressed = mount(() => (
        <subject.SessionSidebarActions context="visual" contextOpen={true} onContext={() => {}} />
      ))
      expect(button(pressed, "Open the browser")?.getAttribute("aria-pressed")).toBe("true")

      const opened: string[] = []
      const menu = mount(() => (
        <subject.CompactContextActions context="files" contextOpen={true} onContext={(c) => opened.push(c)} />
      ))
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Browser")!
        .click()
      Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'))
        .find((item) => item.textContent?.trim() === "Browser references")!
        .click()
      expect(opened).toEqual(["visual", "references"])

      // In the person's language.
      const zh = mount(() => (
        <subject.SessionSidebarActions
          context="files"
          contextOpen={true}
          onContext={() => {}}
          t={(key) => ({ "session.context.browser": "浏览器" })[key as string] ?? key}
        />
      ))
      expect(zh.textContent).toContain("浏览器")
    } finally {
      desktop.openscienceDesktop = before
    }
  })

  test("opening the Terminal or the Browser from a new conversation starts its session", async () => {
    const subject = await import("./session-sidebar-action")
    expect(subject.contextNeedsSession("terminal")).toBe(true)
    expect(subject.contextNeedsSession("visual")).toBe(true)
    expect(subject.contextNeedsSession("files")).toBe(false)
    expect(subject.contextNeedsSession("kernels")).toBe(false)
  })

  test("keeps file details and provenance out of project navigation", async () => {
    const subject = (await import("./session-sidebar-action")) as typeof import("./session-sidebar-action") & {
      SessionSidebarActions?: (props: {
        context: "files" | "terminal" | "canvas" | "kernels" | "artifact"
        contextOpen: boolean
        onContext: (context: "files" | "terminal" | "canvas" | "kernels" | "artifact") => void
      }) => JSX.Element
    }
    expect(subject.SessionSidebarActions).toBeDefined()
    if (!subject.SessionSidebarActions) return

    const navigation = mount(() => (
      <subject.SessionSidebarActions context="files" contextOpen={true} onContext={() => {}} />
    ))

    expect(button(navigation, "Open file details")).toBeNull()
    expect(navigation.textContent).not.toContain("Provenance")
  })
})
