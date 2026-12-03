import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../test/vite"
import solid from "vite-plugin-solid"
import type { VisualBridge, VisualReport, VisualState } from "./bridge"

const server = await createServer({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web", "solid-js/store"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
// Loaded one after another: concurrent loads can instantiate solid-js twice.
const runtime = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const subject = (await server.ssrLoadModule("/src/atlas/visual/VisualPane.tsx")) as typeof import("./VisualPane")
const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const DIRECTORY = "/work/project"
const SIR = `${DIRECTORY}/visuals/sir/index.html`
const PHASE = `${DIRECTORY}/visuals/phase/index.html`

function fakeBridge(zoom = 1) {
  const reports: VisualReport[] = []
  const calls: unknown[][] = []
  const listeners = new Set<(state: VisualState) => void>()
  const bridge: VisualBridge = {
    report: (report) => void reports.push(structuredClone(report)),
    control: async (...args) => void calls.push(["control", ...args]),
    open: async (...args) => void calls.push(["open", ...args]),
    exportAs: async (...args) => {
      calls.push(["exportAs", ...args])
      return { ok: false, error: "not yet available" }
    },
    onState(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    zoomFactor: () => zoom,
  }
  return { bridge, reports, calls, push: (state: VisualState) => listeners.forEach((listener) => listener(state)) }
}

const state = (value: Partial<VisualState> = {}): VisualState => ({
  sessionID: "ses_a",
  tabs: [SIR],
  active: SIR,
  control: "agent",
  shownElsewhere: false,
  ...value,
})

function rect(left: number, top: number, width: number, height: number) {
  return () => ({ left, top, width, height, x: left, y: top, right: left + width, bottom: top + height }) as DOMRect
}

function mount(bridge: VisualBridge, active = () => true) {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        web.createComponent(subject.VisualPane, {
          bridge,
          sessionID: "ses_a",
          directory: DIRECTORY,
          get active() {
            return active()
          },
        }),
      host,
    ),
  )
  const placeholder = host.querySelector<HTMLElement>('[data-slot="visual-placeholder"]')!
  placeholder.getBoundingClientRect = rect(100, 40, 400, 300)
  return { host, placeholder }
}

const frames = () => new Promise((resolve) => setTimeout(resolve, 40))
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await frames()
}
// The pane notices portalled dialogs through a MutationObserver, but happy-dom holds
// an observer's listener in a WeakRef, so after a GC it may never report. A resize
// is the pane's other trigger; it makes these checks independent of that bug.
const relayout = () => window.dispatchEvent(new Event("resize"))
const last = (fake: { reports: VisualReport[] }) => fake.reports.at(-1)
const buttonNamed = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === name)

describe("Visual pane", () => {
  test("reports the scaled rect and visibility of the placeholder", async () => {
    const fake = fakeBridge(1.25)
    const [active, setActive] = runtime.createSignal(true)
    mount(fake.bridge, active)
    await until(() => last(fake)?.visible === true)
    expect(fake.reports.at(-1)).toEqual({
      sessionID: "ses_a",
      rect: { x: 125, y: 50, width: 500, height: 375 },
      visible: true,
      occluded: false,
    })

    // Another right-pane tab: the page leaves the window.
    setActive(false)
    await until(() => last(fake)?.visible === false)
    expect(fake.reports.at(-1)).toEqual({ sessionID: "ses_a", visible: false, occluded: false })

    // An unchanged layout sends nothing more.
    const sent = fake.reports.length
    window.dispatchEvent(new Event("resize"))
    await frames()
    expect(fake.reports).toHaveLength(sent)
  })

  test("marks itself occluded while a dialog overlaps the pane", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    expect(fake.reports.at(-1)?.occluded).toBe(false)

    // A menu elsewhere on screen does not hide the page.
    const menu = document.createElement("div")
    menu.setAttribute("role", "menu")
    menu.getBoundingClientRect = rect(0, 0, 80, 30)
    document.body.append(menu)
    relayout()
    await frames()
    expect(fake.reports.at(-1)?.occluded).toBe(false)

    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    dialog.getBoundingClientRect = rect(300, 200, 400, 200)
    document.body.append(dialog)
    relayout()
    await until(() => last(fake)?.occluded === true)
    expect(fake.reports.at(-1)).toMatchObject({ visible: true, occluded: true })

    dialog.remove()
    relayout()
    await until(() => last(fake)?.occluded === false)
    expect(fake.reports.at(-1)).toMatchObject({ visible: true, occluded: false })

    // The inspector itself becomes a dialog when the window is narrow: that one holds the pane.
    const frame = document.createElement("aside")
    frame.setAttribute("role", "dialog")
    frame.getBoundingClientRect = rect(0, 0, 800, 600)
    document.body.append(frame)
    frame.append(host)
    relayout()
    await frames()
    await frames()
    expect(fake.reports.at(-1)).toMatchObject({ visible: true, occluded: false })
  })

  test("Take over and Hand back call the bridge and follow the pushed state", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state())
    expect(host.textContent).toContain("Page written by the agent")
    expect(host.textContent).toContain("Agent driving")
    expect(host.textContent).toContain("visuals/sir/index.html")

    buttonNamed(host, "Take over")!.click()
    expect(fake.calls).toEqual([["control", "ses_a", "take_over"]])
    // Nothing changes until the shell says so.
    expect(host.textContent).toContain("Agent driving")

    fake.push(state({ control: "person" }))
    expect(host.textContent).toContain("You're in control")
    expect(buttonNamed(host, "Take over")).toBeUndefined()
    buttonNamed(host, "Hand back")!.click()
    expect(fake.calls.at(-1)).toEqual(["control", "ses_a", "hand_back"])

    // Another conversation's state is not this pane's.
    fake.push(state({ sessionID: "ses_b", control: "agent" }))
    expect(host.textContent).toContain("You're in control")
  })

  test("file tabs switch and close through the bridge", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [SIR, PHASE], active: SIR }))
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["sir", "phase"])
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"])

    tabs[1].click()
    expect(fake.calls.at(-1)).toEqual(["control", "ses_a", "switch_tab", PHASE])
    host.querySelector<HTMLElement>('[aria-label="Close sir"]')!.click()
    expect(fake.calls.at(-1)).toEqual(["control", "ses_a", "close_tab", SIR])
  })

  test("Hand back stays when the person has closed the last tab", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [], active: undefined, control: "person" }))
    expect(host.querySelectorAll('[role="tab"]')).toHaveLength(0)
    expect(host.textContent).toContain("You're in control")
    buttonNamed(host, "Hand back")!.click()
    expect(fake.calls).toEqual([["control", "ses_a", "hand_back"]])
    // Nothing to export without a page.
    expect(buttonNamed(host, "Export")).toBeUndefined()

    // Handed back with nothing open: nothing to take over either.
    fake.push(state({ tabs: [], active: undefined, control: "agent" }))
    expect(buttonNamed(host, "Take over")).toBeUndefined()
    expect(buttonNamed(host, "Hand back")).toBeUndefined()
  })

  test("tabs wait while the agent's command runs; Take over does not", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [SIR, PHASE], active: SIR, busy: "act" }))
    const controls = () => [
      ...host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ...host.querySelectorAll<HTMLButtonElement>('[aria-label^="Close "]'),
    ]
    expect(controls()).toHaveLength(4)
    expect(controls().map((button) => button.disabled)).toEqual([true, true, true, true])
    controls()[1].click()
    controls()[2].click()
    expect(fake.calls).toEqual([])
    expect(buttonNamed(host, "Take over")!.disabled).toBe(false)

    // The person's own switch runs in turn with the agent's commands: not locked.
    fake.push(state({ tabs: [SIR, PHASE], active: SIR, busy: "act", control: "person" }))
    expect(controls().map((button) => button.disabled)).toEqual([false, false, false, false])
    fake.push(state({ tabs: [SIR, PHASE], active: SIR }))
    expect(controls().map((button) => button.disabled)).toEqual([false, false, false, false])
    controls()[1].click()
    expect(fake.calls).toEqual([["control", "ses_a", "switch_tab", PHASE]])
  })

  test("shows 'Shown in another window' when the state says shownElsewhere", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state())
    expect(host.textContent).not.toContain("Shown in another window")
    fake.push(state({ shownElsewhere: true }))
    expect(host.querySelector('[data-slot="visual-placeholder"]')?.textContent).toContain("Shown in another window")
  })

  test("an export the shell cannot make yet shows inline", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state())
    const trigger = buttonNamed(host, "Export")!
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await frames()
    const png = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      item.textContent?.includes("PNG"),
    )!
    png.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await frames()
    expect(fake.calls).toEqual([["exportAs", "ses_a", "png"]])
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Couldn’t export PNG: not yet available")
  })
})
