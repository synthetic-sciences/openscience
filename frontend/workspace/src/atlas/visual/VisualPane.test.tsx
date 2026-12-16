import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../test/vite"
import solid from "vite-plugin-solid"
import type { HandBackAnswer, VisualBridge, VisualReport, VisualState, WebTab } from "./bridge"
import type { LinkSites } from "./LinkBar"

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
const rightPane = (await server.ssrLoadModule("/src/atlas/RightPane.tsx")) as typeof import("../RightPane")
const store = (await server.ssrLoadModule("/src/atlas/store/ui.ts")) as typeof import("../store/ui")
const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const DIRECTORY = "/work/project"
const SIR = `${DIRECTORY}/visuals/sir/index.html`
const PHASE = `${DIRECTORY}/visuals/phase/index.html`

function fakeBridge(zoom = 1, tracing = true) {
  const reports: VisualReport[] = []
  const calls: unknown[][] = []
  const listeners = new Set<(state: VisualState) => void>()
  const bridge: VisualBridge = {
    report: (report) => void reports.push(structuredClone(report)),
    control: async (...args) => {
      calls.push(["control", ...args])
      // The shell's hand-back answers once the sidecar has its note, with who holds the browser then.
      return args[1] === "hand_back" ? { noted: true, control: "agent" as const } : undefined
    },
    open: async (...args) => void calls.push(["open", ...args]),
    exportAs: async (...args) => {
      calls.push(["exportAs", ...args])
      return { ok: false, error: "not yet available" }
    },
    web: async (...args) => {
      calls.push(["web", ...args])
      return undefined
    },
    signOut: async () => void calls.push(["signOut"]),
    profile: async () => ({ persistent: true, backend: "gnome_libsecret" }),
    onState(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    zoomFactor: () => zoom,
    tracing: () => tracing,
  }
  // A copy each time, as IPC delivers it: the store keeps (and later updates) the object it is given.
  const push = (state: VisualState) => listeners.forEach((listener) => listener(structuredClone(state)))
  return { bridge, reports, calls, push }
}

const state = (value: Partial<VisualState> = {}): VisualState => ({
  sessionID: "ses_a",
  tabs: [SIR],
  active: SIR,
  control: "agent",
  shownElsewhere: false,
  view: "visual",
  web: { tabs: [] },
  persistent: true,
  ...value,
})

const ARXIV: WebTab = {
  id: "web_1",
  url: "https://arxiv.org/abs/2401.00001",
  title: "A paper on arXiv",
  loaded: true,
  signedIn: false,
  canGoBack: false,
  canGoForward: false,
}
const UNTITLED: WebTab = { ...ARXIV, id: "web_2", url: "https://www.example.org/data", title: "" }
const BLANK: WebTab = { ...ARXIV, id: "web_3", url: "about:blank", title: "" }

function fakeSites(initial: string[] = []) {
  const origins = [...initial]
  const sites: LinkSites = {
    list: async () => [...origins],
    add: async (origin) => void origins.push(origin),
  }
  return { sites, origins }
}

function rect(left: number, top: number, width: number, height: number) {
  return () => ({ left, top, width, height, x: left, y: top, right: left + width, bottom: top + height }) as DOMRect
}

function mount(
  bridge: VisualBridge,
  active = () => true,
  sites = fakeSites().sites,
  extra: {
    projectID?: string
    webBrowsing?: () => Promise<boolean>
    openSettings?: () => void
    quote?: (text: string) => boolean
    send?: (text: string) => boolean
    working?: () => boolean
    notice?: { dismissed: () => Promise<boolean>; dismiss: () => Promise<void> }
  } = {},
) {
  const { working, ...rest } = extra
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        web.createComponent(subject.VisualPane, {
          bridge,
          sessionID: "ses_a",
          directory: DIRECTORY,
          sites,
          get active() {
            return active()
          },
          get working() {
            return working?.()
          },
          ...rest,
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

async function menu(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!
  if (trigger.getAttribute("aria-expanded") !== "true") trigger.click()
  await frames()
  const panel = document.querySelector<HTMLElement>(".browser-menu")
  if (!panel) throw new Error("Browser menu did not open")
  return panel
}

function nativeMenu(bridge: VisualBridge) {
  type Request = NonNullable<Parameters<NonNullable<VisualBridge["browserMenu"]>>[0]>
  const menus: { request: Request; choose: (label?: string) => void }[] = []
  let dismissals = 0
  bridge.browserMenu = async (request) => {
    if (!request) {
      dismissals++
      return null
    }
    return new Promise((resolve) => {
      menus.push({
        request,
        choose(label) {
          if (!label) return resolve(null)
          const index = request.groups.flat().findIndex((item) => item.label === label)
          if (index === -1) throw new Error(`Missing browser action ${label}`)
          resolve(index)
        },
      })
    })
  }
  return { menus, dismissals: () => dismissals }
}

describe("Visual pane", () => {
  test("reader hides the live page, displays plain text locally and restores the page on Escape", async () => {
    const fake = fakeBridge()
    const drafts: string[] = []
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, {
      quote: (value) => !!drafts.push(value),
      send: (value) => !!drafts.push(value),
    })
    const page = state({ control: "person", view: "web", web: { active: ARXIV.id, tabs: [ARXIV] } })
    const reading = {
      kind: "reader" as const,
      tab: ARXIV.id,
      url: ARXIV.url,
      title: ARXIV.title,
      text: "<img src='https://example.org/unsafe'> Findings",
      truncated: true,
    }
    fake.push({ ...page, reading })
    fake.push(page)
    await until(() => last(fake)?.visible === false)
    expect(last(fake)?.visible).toBe(false)
    const section = host.querySelector<HTMLElement>('[aria-label="Reader view"]')!
    expect(document.activeElement).toBe(section)
    expect(section.querySelector("article p")?.textContent).toBe(reading.text)
    expect(section.querySelector("img,iframe,a")).toBeNull()
    expect(section.querySelector("small")).not.toBeNull()
    const size = () => section.querySelector<HTMLElement>("article")?.parentElement?.style.fontSize
    const before = size()
    section.querySelector<HTMLButtonElement>('button[aria-label="Increase text size"]')!.click()
    expect(size()).not.toBe(before)
    expect(fake.calls).toEqual([])
    expect(drafts).toEqual([])
    section.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await until(() => last(fake)?.visible === true)
    expect(last(fake)?.visible).toBe(true)
    expect(host.querySelector("article")).toBeNull()
  })

  test("compare waits for two different page selections and discards excerpts on dismissal or lost access", () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const select = (tab: WebTab, text: string) =>
      state({
        control: "person",
        view: "web",
        web: { active: tab.id, tabs: [ARXIV, UNTITLED] },
        reading: { kind: "compare", tab: tab.id, url: tab.url, text },
      })
    const one = select(ARXIV, "Private passage")
    const two = select(UNTITLED, "Second")
    fake.push(one)
    expect(buttonNamed(host, "Clear")).toBeDefined()
    expect(host.textContent).not.toContain("Private passage")
    fake.push(select(ARXIV, "Revised first"))
    expect(host.querySelector("article")).toBeNull()
    fake.push({ ...two, reading: undefined })
    fake.push(two)
    expect([...host.querySelectorAll("article p")].map((node) => node.textContent)).toEqual(["Revised first", "Second"])
    expect(fake.calls).toEqual([])
    buttonNamed(host, "Back to page")!.click()
    expect(host.querySelector("article")).toBeNull()
    for (const lost of [
      { ...one, control: "agent" as const },
      { ...one, shownElsewhere: true },
      { ...one, busy: "read" },
      { ...one, web: { ...one.web, handover: true } },
      { ...one, web: { ...one.web, tabs: [{ ...ARXIV, signedIn: true }] } },
    ]) {
      fake.push(one)
      fake.push(lost)
      fake.push(two)
      expect(host.querySelector("article")).toBeNull()
      buttonNamed(host, "Clear")!.click()
    }
    fake.push({ ...one, reading: { ...one.reading!, tab: UNTITLED.id } })
    expect(buttonNamed(host, "Clear")).toBeUndefined()
  })

  test("a website quote goes to the draft once, only in the visible owning conversation", () => {
    const { bridge, push } = fakeBridge()
    const quotes: string[] = []
    const sends: string[] = []
    mount(bridge, () => true, fakeSites().sites, {
      quote: (text) => !!quotes.push(text),
      send: (text) => !!sends.push(text),
    })
    const page = state({ control: "person", view: "web", web: { active: ARXIV.id, tabs: [ARXIV] } })
    const quote = { tab: ARXIV.id, url: ARXIV.url, text: "A passage", date: "2026-12-14" }
    push({ ...page, quote, sessionID: "ses_b" })
    push({ ...page, quote, shownElsewhere: true })
    push({ ...page, quote, control: "agent" })
    push({ ...page, quote: { ...quote, tab: BLANK.id } })
    push({ ...page, quote })
    push(page)
    expect(quotes).toEqual([ARXIV.url + " · 2026-12-14\nA passage"])
    expect(sends).toEqual([])
  })
  test("only non-default profiles add a compact shortcut to Browser settings", async () => {
    const fake = fakeBridge()
    const actions: string[] = []
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, {
      openSettings: () => actions.push("customize"),
    })
    fake.push(state({ web: { profile: "default", tabs: [] } }))
    expect(host.querySelector('[aria-label^="Browser profile"]')).toBeNull()
    fake.push(state({ web: { profile: "work", tabs: [] } }))
    const panel = await menu(host)
    panel.querySelector<HTMLButtonElement>('[aria-label="Browser profile, Work"]')!.click()
    expect(actions).toEqual(["customize"])
    fake.push(state({ view: "web", web: { active: ARXIV.id, tabs: [ARXIV], profile: "work" } }))
    expect(host.querySelector('[aria-label="Browser menu"]')?.getAttribute("data-profile")).toBe("W")
  })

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
      // For the shell's opt-in trace: no divider is being dragged; the box before the handles are cut.
      trace: { resizing: false, box: { x: 100, y: 40, width: 400, height: 300 } },
    })

    // Another right-pane tab: the page leaves the window, and the trace says why.
    setActive(false)
    await until(() => last(fake)?.visible === false)
    expect(fake.reports.at(-1)).toEqual({
      sessionID: "ses_a",
      visible: false,
      occluded: false,
      trace: { resizing: false, hidden: "inactive" },
    })

    // Without the shell's trace on, reports carry no trace (nothing is measured for it).
    const plain = fakeBridge(1, false)
    mount(plain.bridge, () => true)
    await until(() => last(plain)?.visible === true)
    expect(plain.reports.every((report) => report.trace === undefined)).toBe(true)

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

  test("B8: a tooltip never hides the page, nor does anything drawn invisible (a closed tooltip kept mounted)", async () => {
    const fake = fakeBridge()
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    // The composer's Stop button keeps its tooltip mounted while closed (opacity 0):
    // repositioned a frame late as the divider moves, it lay over the pane's edge.
    const closed = document.createElement("div")
    closed.setAttribute("role", "tooltip")
    closed.setAttribute("data-component", "tooltip")
    closed.setAttribute("data-closed", "")
    closed.style.opacity = "0"
    closed.textContent = "Stop Esc"
    closed.getBoundingClientRect = rect(90, 300, 60, 24)
    // An open tooltip over the page (a pane button's) does not hide it either.
    const open = document.createElement("div")
    open.setAttribute("role", "tooltip")
    open.getBoundingClientRect = rect(200, 60, 80, 24)
    // A popover closing (data-closed, fading to opacity 0) is not over the page,
    // nor is one inside a closed container.
    const fading = document.createElement("div")
    fading.setAttribute("data-component", "popover-content")
    fading.setAttribute("data-closed", "")
    fading.style.opacity = "0"
    fading.getBoundingClientRect = rect(150, 100, 100, 100)
    const container = document.createElement("div")
    container.setAttribute("data-closed", "")
    const inner = document.createElement("div")
    inner.setAttribute("data-component", "popover-content")
    inner.getBoundingClientRect = rect(150, 200, 100, 100)
    container.append(inner)
    document.body.append(container)
    for (const element of [closed, open, fading]) document.body.append(element)
    relayout()
    await frames()
    await new Promise((resolve) => setTimeout(resolve, 250))
    relayout()
    await frames()
    expect(fake.reports.every((report) => report.occluded === false)).toBe(true)
    for (const element of [closed, open, fading, container]) element.remove()
  })

  test("B8: while the divider is dragged nothing hides the page; a dialog does at once otherwise", async () => {
    const fake = fakeBridge()
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    const shield = document.createElement("div")
    shield.setAttribute("data-pane-resize-shield", "")
    document.body.append(shield)
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    dialog.getBoundingClientRect = rect(300, 200, 400, 200)
    document.body.append(dialog)
    relayout()
    await frames()
    expect(fake.reports.every((report) => report.occluded === false)).toBe(true)
    // The drag ends: the dialog hides the page on the next frame (no settling for a dialog).
    shield.remove()
    relayout()
    await frames()
    expect(last(fake)).toMatchObject({ visible: true, occluded: true })
    dialog.remove()
  })

  test("B8: a popover flapping over the pane's edge never takes the page out; one that stays does", async () => {
    const fake = fakeBridge()
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    const menu = document.createElement("div")
    menu.setAttribute("data-component", "popover-content")
    menu.getBoundingClientRect = rect(80, 100, 40, 100)
    // Over, away, over again: each within the settle time.
    for (let i = 0; i < 4; i++) {
      document.body.append(menu)
      relayout()
      await frames()
      menu.remove()
      relayout()
      await frames()
    }
    expect(fake.reports.every((report) => report.occluded === false)).toBe(true)
    // A menu the person opened and that stays: the page gets out of its way.
    document.body.append(menu)
    relayout()
    await until(() => last(fake)?.occluded === true)
    menu.remove()
  })

  test("B8: a pane hidden meanwhile starts a popover's settling afresh once shown again", async () => {
    const fake = fakeBridge()
    const [shown, setShown] = runtime.createSignal(true)
    mount(fake.bridge, shown)
    await until(() => last(fake)?.visible === true)
    const popover = document.createElement("div")
    popover.setAttribute("data-component", "popover-content")
    popover.getBoundingClientRect = rect(150, 100, 100, 100)
    document.body.append(popover)
    relayout()
    await frames()
    // Hidden for longer than the settle time, the popover still there.
    setShown(false)
    await until(() => last(fake)?.visible === false)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const before = fake.reports.length
    setShown(true)
    await until(() => fake.reports.slice(before).some((report) => report.visible))
    // The first measure back counts from now: the page is not taken out at once.
    expect(fake.reports.slice(before).find((report) => report.visible)).toMatchObject({ occluded: false })
    await until(() => last(fake)?.occluded === true)
    expect(last(fake)).toMatchObject({ visible: true, occluded: true })
    popover.remove()
  })

  test("B8: a menu or listbox the person opens moves the page at once", async () => {
    const fake = fakeBridge()
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    for (const role of ["menu", "listbox"]) {
      const element = document.createElement("div")
      element.setAttribute("role", role)
      element.getBoundingClientRect = rect(150, 100, 100, 100)
      document.body.append(element)
      relayout()
      await frames()
      expect(last(fake)).toMatchObject({ visible: true, occluded: true })
      element.remove()
      relayout()
      await until(() => last(fake)?.occluded === false)
    }
  })

  test("B8: a popover or toast that fades in from opacity 0 (no data-closed) still takes the page out of its way", async () => {
    const fake = fakeBridge()
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    // Its enter animation starts at opacity 0; nothing in the DOM changes as it runs.
    const toast = document.createElement("div")
    toast.setAttribute("data-component", "toast")
    toast.style.opacity = "0"
    toast.getBoundingClientRect = rect(300, 250, 150, 60)
    document.body.append(toast)
    relayout()
    await until(() => last(fake)?.occluded === true)
    expect(last(fake)).toMatchObject({ visible: true, occluded: true })
    toast.remove()
  })

  test("the indicator reads Agent driving for the agent's whole turn, between its commands too", async () => {
    const fake = fakeBridge()
    const [working, setWorking] = runtime.createSignal(false)
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, { working })
    const indicator = () => host.querySelector(".visual-pane__indicator")!.textContent
    fake.push(state())
    expect(indicator()).toBe("Agent idle")
    // The turn runs: between two acts no command is busy, and the agent still drives.
    setWorking(true)
    expect(indicator()).toBe("Agent driving")
    fake.push(state({ busy: "browser_act" }))
    expect(indicator()).toBe("Agent driving")
    fake.push(state())
    expect(indicator()).toBe("Agent driving")
    setWorking(false)
    expect(indicator()).toBe("Agent idle")
    // A command outside a turn still shows as driving.
    fake.push(state({ busy: "act" }))
    expect(indicator()).toBe("Agent driving")
  })

  test("a navigation waiting for the person's answer shows a strip naming the site; clicking it shows the live card", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    // The live card, in this conversation; before it, another conversation's
    // card and an unrelated permission card in this one.
    const wrapper = (sessionID: string, permission: string) => {
      const element = document.createElement("div")
      element.setAttribute("data-component", "tool-part-wrapper")
      element.setAttribute("data-permission", "true")
      element.setAttribute("data-session-id", sessionID)
      element.setAttribute("data-request-permission", permission)
      element.scrollIntoView = () => void wrong++
      document.body.append(element)
      return element
    }
    let wrong = 0
    const others = [wrapper("ses_other", "browser_site"), wrapper("ses_a", "bash")]
    const card = wrapper("ses_a", "browser_site")
    let shown = 0
    card.scrollIntoView = () => void shown++
    const strip = () => host.querySelector<HTMLButtonElement>('[data-slot="visual-waiting"]')
    fake.push(state({ view: "web", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(strip()).toBeNull()
    fake.push(
      state({
        view: "web",
        web: { tabs: [ARXIV], active: ARXIV.id, waiting: { kind: "site", origin: "https://elsewhere.example" } },
      }),
    )
    expect(strip()?.textContent).toBe(
      "Waiting for your approval to open https://elsewhere.example — answer in the conversation",
    )
    // A form waiting to be sent says so.
    fake.push(
      state({
        view: "web",
        web: { tabs: [ARXIV], active: ARXIV.id, waiting: { kind: "submit", origin: "https://elsewhere.example" } },
      }),
    )
    expect(strip()?.textContent).toBe(
      "Waiting for your approval to send a form to https://elsewhere.example — answer in the conversation",
    )
    // In the bar, not a row of its own above the page: the page keeps its size and place.
    expect(strip()!.closest(".visual-pane__bar")).not.toBeNull()
    // It takes the indicator's room (the agent waits on the person).
    expect(host.querySelector<HTMLElement>(".visual-pane__indicator")!.hidden).toBe(true)
    strip()!.click()
    expect(shown).toBe(1)
    expect(wrong).toBe(0)
    // Answered (or refused, or stopped): the strip goes.
    fake.push(state({ view: "web", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(strip()).toBeNull()
    expect(host.querySelector(".visual-pane__bar")).toBeNull()
    for (const element of [card, ...others]) element.remove()
  })

  test("Take over and Hand back call the bridge and follow the pushed state", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    // Idle: the indicator does not claim the agent is driving.
    fake.push(state())
    expect(host.textContent).toContain("Agent idle")
    expect(host.textContent).not.toContain("Agent driving")
    fake.push(state({ busy: "inspect" }))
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

  test("Hand back and continue hands back, then sends the conversation a message to carry on", async () => {
    const fake = fakeBridge()
    const sent: unknown[] = []
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, {
      send: (text) => {
        // The hand-back has answered (its note reached the conversation) before the message goes.
        sent.push(["send", text, fake.calls.length])
        return true
      },
    })
    // The agent has the browser: nothing to hand back.
    fake.push(state())
    expect(buttonNamed(host, "Hand back and continue")).toBeUndefined()

    fake.push(state({ control: "person" }))
    expect(buttonNamed(host, "Hand back")).toBeDefined()
    buttonNamed(host, "Hand back and continue")!.click()
    await until(() => sent.length > 0)
    expect(fake.calls).toEqual([["control", "ses_a", "hand_back"]])
    expect(sent).toEqual([["send", "Continue.", 1]])

    // Plain Hand back sends nothing: the note rides the person's next message.
    buttonNamed(host, "Hand back")!.click()
    await frames()
    expect(fake.calls.at(-1)).toEqual(["control", "ses_a", "hand_back"])
    expect(sent).toHaveLength(1)
  })

  test("Hand back and continue is not offered while a turn runs, and is once it has ended", async () => {
    const fake = fakeBridge()
    const [working, setWorking] = runtime.createSignal(true)
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, { send: () => true, working })
    // The agent asked for the browser (a sign-in) and its turn waits on the hand-back:
    // handing it back already resumes the agent.
    fake.push({ ...state({ control: "person" }), handover: true } as VisualState)
    expect(buttonNamed(host, "Hand back")).toBeDefined()
    expect(buttonNamed(host, "Hand back and continue")).toBeUndefined()
    // The handover's wait ended (it timed out, or the person pressed Stop): nothing resumes
    // the agent any more, so the person may hand back and tell it to carry on.
    setWorking(false)
    expect(buttonNamed(host, "Hand back and continue")).toBeDefined()
    // A turn runs: the message would only queue behind it.
    setWorking(true)
    expect(buttonNamed(host, "Hand back and continue")).toBeUndefined()
    expect(buttonNamed(host, "Hand back")).toBeDefined()
  })

  test("Hand back and continue runs once: a second click or a take-over during the wait sends nothing more", async () => {
    const fake = fakeBridge()
    const answers: Array<(answer: HandBackAnswer | void) => void> = []
    fake.bridge.control = (...args) => {
      fake.calls.push(["control", ...args])
      return new Promise((resolve) => answers.push(resolve))
    }
    const sent: string[] = []
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, {
      send: (text) => {
        sent.push(text)
        return true
      },
    })
    fake.push(state({ control: "person" }))
    const button = buttonNamed(host, "Hand back and continue")!
    button.click()
    button.click()
    await frames()
    expect(fake.calls).toEqual([["control", "ses_a", "hand_back"]])
    // While the hand-back waits, the control buttons wait too.
    expect(buttonNamed(host, "Hand back")!.disabled).toBe(true)
    expect(buttonNamed(host, "Hand back and continue")!.disabled).toBe(true)
    // The person took the browser again (a click on the page) before the hand-back answered.
    answers[0]({ noted: true, control: "person" })
    await frames()
    expect(sent).toEqual([])
    expect(buttonNamed(host, "Hand back and continue")!.disabled).toBe(false)

    // Handed back already (the shell answers nothing): nothing to continue either.
    buttonNamed(host, "Hand back and continue")!.click()
    answers[1](undefined)
    await frames()
    expect(sent).toEqual([])
  })

  test("a hand-back the agent could not be told about says so, and sends nothing", async () => {
    const fake = fakeBridge()
    fake.bridge.control = async () => ({ noted: false, control: "agent" as const })
    const sent: string[] = []
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, {
      send: (text) => {
        sent.push(text)
        return true
      },
    })
    fake.push(state({ control: "person" }))
    buttonNamed(host, "Hand back and continue")!.click()
    await until(() => host.textContent?.includes("could not be told") === true)
    expect(host.textContent).toContain(
      "Handed back, but the agent could not be told. Ask it to continue from the composer.",
    )
    expect(sent).toEqual([])
  })

  test("a message that could not be sent after the hand-back says so", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, { send: () => false })
    fake.push(state({ control: "person" }))
    buttonNamed(host, "Hand back and continue")!.click()
    await until(() => host.textContent?.includes("could not be sent") === true)
    expect(host.textContent).toContain("Handed back, but the message could not be sent. Send it from the composer.")
  })

  test("the hand-back copy follows the workspace language", async () => {
    const fake = fakeBridge()
    const t = (key: string) => `«${key}»`
    const host = document.createElement("div")
    document.body.append(host)
    cleanups.push(
      web.render(
        () =>
          web.createComponent(subject.VisualPane, {
            bridge: fake.bridge,
            sessionID: "ses_a",
            directory: DIRECTORY,
            sites: fakeSites().sites,
            active: true,
            send: () => true,
            t,
          }),
        host,
      ),
    )
    fake.push(state({ control: "person" }))
    expect(buttonNamed(host, "«visual.control.handBack»")).toBeDefined()
    expect(buttonNamed(host, "«visual.control.handBackContinue»")).toBeDefined()
    expect(host.textContent).toContain("«visual.control.inControl»")
    fake.push(state())
    expect(buttonNamed(host, "«visual.control.takeOver»")).toBeDefined()
  })

  test("the end of the agent's turn tells the shell, so the agent's cursor goes", async () => {
    const fake = fakeBridge()
    const [working, setWorking] = runtime.createSignal(false)
    mount(fake.bridge, () => true, fakeSites().sites, { working })
    fake.push(state())
    setWorking(true)
    await frames()
    expect(fake.calls).toEqual([])
    setWorking(false)
    await until(() => fake.calls.length > 0)
    expect(fake.calls).toEqual([["control", "ses_a", "turn_end"]])
  })

  test("the page is never drawn under a resize handle that overlaps the pane", async () => {
    const fake = fakeBridge()
    const handle = document.createElement("div")
    handle.setAttribute("data-pane-resizer", "")
    // The right pane's handle: 16 px centred on the pane's left edge (x 100).
    handle.getBoundingClientRect = rect(92, 0, 16, 600)
    document.body.append(handle)
    mount(fake.bridge)
    await until(() => last(fake)?.visible === true)
    expect(fake.reports.at(-1)?.rect).toEqual({ x: 108, y: 40, width: 392, height: 300 })
    // The handle gone (a narrow window): the page fills the placeholder again.
    handle.remove()
    relayout()
    await until(() => last(fake)?.rect?.x === 100)
    expect(fake.reports.at(-1)?.rect).toEqual({ x: 100, y: 40, width: 400, height: 300 })
  })

  test("file tabs switch and close through the bridge", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [SIR, PHASE], active: SIR }))
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["Visual: sir", "Visual: phase"])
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
  test("confirming a sign-in during a handover leaves the person in control", () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const web = { active: ARXIV.id, tabs: [ARXIV] }
    fake.push(state({ view: "web", control: "person", web }))
    expect(buttonNamed(host, "I signed in")).toBeUndefined()
    fake.push(state({ view: "web", control: "person", web: { ...web, handover: true } }))
    buttonNamed(host, "I signed in")!.click()
    expect(fake.calls).toEqual([["web", "ses_a", "mark_signed_in", { tab: ARXIV.id, url: ARXIV.url }]])
    fake.push(
      state({ view: "web", control: "person", web: { ...web, handover: true, tabs: [{ ...ARXIV, signedIn: true }] } }),
    )
    expect(buttonNamed(host, "I signed in")).toBeUndefined()
    expect(buttonNamed(host, "Hand back")).toBeDefined()
  })

  test("saving and reopening a page are explicit and agent activity locks the actions", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const entry = { ...ARXIV, saveable: true }
    fake.push(state({ view: "web", web: { tabs: [entry], active: entry.id, saved: [] } }))
    const star = (await menu(host)).querySelector<HTMLButtonElement>('[aria-label="Save page in this conversation"]')!
    expect(star.getAttribute("aria-pressed")).toBe("false")
    star.click()
    expect(fake.calls).toEqual([["web", "ses_a", "save_page", { tab: entry.id, url: entry.url }]])
    const web = { tabs: [], saved: [entry.url], savedPersistent: true }
    fake.push(state({ tabs: [], web }))
    expect(host.querySelector('[aria-label="Saved pages"]')).toBeNull()
    ;(await menu(host)).querySelector<HTMLButtonElement>(".visual-pane__saved-toggle")!.click()
    expect(host.textContent).toContain("Saved on this device")
    const reopen = host.querySelector<HTMLButtonElement>('[aria-label^="Reopen "]')!
    const remove = host.querySelector<HTMLButtonElement>('[aria-label^="Remove https:"]')!
    fake.push(state({ tabs: [], web, busy: "browser_read" }))
    expect(reopen.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(fake.calls).toHaveLength(1)
    fake.push(state({ tabs: [], web }))
    reopen.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "reopen_page", { url: entry.url }])
    remove.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "remove_page", { url: entry.url }])
    fake.push(state({ tabs: [], web: { tabs: [] } }))
    expect(host.querySelector('[aria-label="Saved pages"]')).toBeNull()
  })
  test("projects keep explicitly grouped bookmarks separate from the conversation star", async () => {
    const fake = fakeBridge()
    const projectID = "prj_" + "a".repeat(32)
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, { projectID })
    const library = { projectID, bookmarks: [], tabs: [], tabsLocked: false, projectLocked: false }
    const entry = { ...ARXIV, saveable: true }
    const web = { tabs: [entry], active: entry.id, library }
    fake.push(state({ view: "web", web }))
    await until(() => last(fake)?.projectID === projectID)
    expect(last(fake)?.projectID).toBe(projectID)
    ;(await menu(host)).querySelector<HTMLButtonElement>(".visual-pane__saved-toggle")!.click()
    const group = host.querySelector<HTMLInputElement>('[aria-label="Collection name"]')!
    group.value = "Review papers"
    buttonNamed(host, "Save to project")!.click()
    expect(fake.calls.at(-1)).toEqual([
      "web",
      "ses_a",
      "save_bookmark",
      { tab: entry.id, url: entry.url, projectID, group: "Review papers" },
    ])
    const saved = {
      ...web,
      library: {
        ...library,
        bookmarks: [{ url: entry.url, group: "Review papers", excerpt: "<b>Untrusted passage</b>" }],
      },
    }
    fake.push(state({ view: "web", web: saved }))
    expect(host.querySelector(".visual-pane__collection")?.textContent).toContain("Review papers")
    expect(host.querySelector("blockquote")?.textContent).toBe("<b>Untrusted passage</b>")
    expect(host.querySelector("blockquote b")).toBeNull()
    expect(
      (await menu(host)).querySelector('[aria-label="Save page in this conversation"]')?.getAttribute("aria-pressed"),
    ).toBe("false")
    buttonNamed(host, "Chat")!.click()
    expect(host.querySelector(".visual-pane__collection")).toBeNull()
    buttonNamed(host, "Project")!.click()
    fake.push(state({ view: "web", web: saved, busy: "browser_read" }))
    const reopen = () => host.querySelector<HTMLButtonElement>('[aria-label^="Reopen https"]')!
    expect(reopen().disabled).toBe(true)
    fake.push(state({ view: "web", web: saved }))
    reopen().click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "reopen_bookmark", { projectID, url: entry.url }])
    host.querySelector<HTMLButtonElement>('[aria-label$="from project bookmarks"]')!.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "remove_bookmark", { projectID, url: entry.url }])
  })

  test("a tab set is reviewed before saving and restores from an empty pane on request only", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const library = { bookmarks: [], tabs: [], tabsLocked: false, projectLocked: false }
    const safe = { ...ARXIV, saveable: true }
    fake.push(state({ view: "web", web: { tabs: [safe, BLANK], active: safe.id, library } }))
    ;(await menu(host)).querySelector<HTMLButtonElement>(".visual-pane__saved-toggle")!.click()
    host.querySelector<HTMLElement>(".visual-pane__saved summary")!.click()
    expect(host.querySelector(".visual-pane__saved")?.textContent).toContain("arxiv.org")
    expect(host.querySelector(".visual-pane__saved")?.textContent).not.toContain("about:blank")
    expect(fake.calls).toEqual([])
    buttonNamed(host, "Save tabs")!.click()
    const urls = [safe.url]
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "save_tabs", { urls, previous: [] }])
    fake.push(state({ tabs: [], web: { tabs: [], library: { ...library, tabs: urls, recent: safe.url } } }))
    expect(fake.calls).toHaveLength(1)
    buttonNamed(host, "Restore 1 tab")!.click()
    expect(structuredClone(fake.calls.at(-1))).toEqual(["web", "ses_a", "restore_tabs", { urls }])
    host.querySelector<HTMLButtonElement>('[aria-label^="Reopen closed tab"]')!.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "reopen_closed", { url: safe.url }])
    buttonNamed(host, "Clear saved tabs")!.click()
    expect(structuredClone(fake.calls.at(-1))).toEqual(["web", "ses_a", "clear_tabs", { urls }])
  })

  test("keyboard navigation crosses visual and website tabs, wraps and stops while locked", () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const value = { web: { tabs: [ARXIV, UNTITLED], active: ARXIV.id } }
    fake.push(state(value))
    const keys = (index: number, key: string) =>
      host
        .querySelectorAll<HTMLElement>('[role="tab"]')
        [index]!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
    keys(0, "ArrowLeft")
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "switch_tab", { tab: UNTITLED.id }])
    keys(0, "ArrowRight")
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "switch_tab", { tab: ARXIV.id }])
    fake.push(state({ ...value, view: "web" }))
    keys(1, "Home")
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "switch_visual", {}])
    fake.push(state({ ...value, busy: "browser_read" }))
    keys(0, "End")
    expect(fake.calls).toHaveLength(3)
  })

  test("visual and website tabs share one row; switching calls the bridge", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [SIR, PHASE], active: SIR, web: { tabs: [ARXIV, UNTITLED], active: ARXIV.id } }))
    expect(host.querySelectorAll('[role="tablist"]')).toHaveLength(1)
    const tabs = () => [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    // A website tab shows the page title, falling back to the host.
    expect(tabs().map((tab) => tab.textContent?.trim())).toEqual([
      "Visual: sir",
      "Visual: phase",
      "Website: A paper on arXiv",
      "Website: www.example.org",
    ])
    // The kind is told to screen readers; the glyph is not. A page's title cannot reorder the tab's text.
    expect(tabs().map((tab) => tab.querySelector(".sr-only")?.textContent)).toEqual([
      "Visual: ",
      "Visual: ",
      "Website: ",
      "Website: ",
    ])
    expect(tabs()[2].querySelector("bdi")?.textContent).toBe("A paper on arXiv")
    // New tab is a button beside the tab list, not one of its tabs.
    expect(host.querySelector('[role="tablist"] [aria-label="New tab"]')).toBeNull()
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"])
    expect(host.textContent).toContain("Page written by the agent")

    tabs()[2].click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "switch_tab", { tab: ARXIV.id }])

    // The shell shows the website: the visual tab is no longer the selected one.
    fake.push(
      state({ tabs: [SIR, PHASE], active: SIR, view: "web", web: { tabs: [ARXIV, UNTITLED], active: ARXIV.id } }),
    )
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "false", "true", "false"])
    expect(host.textContent).not.toContain("Page written by the agent")
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Address"]')?.value).toBe(ARXIV.url)
    // The title shows in its tab only.
    expect(host.querySelector(".visual-pane__bar")).toBeNull()

    // Back to the visual already open, then to another one.
    tabs()[0].click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "switch_visual", {}])
    tabs()[1].click()
    expect(fake.calls.at(-1)).toEqual(["control", "ses_a", "switch_tab", PHASE])

    host.querySelector<HTMLElement>('[aria-label="Close www.example.org"]')!.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "close_tab", { tab: UNTITLED.id }])

    // A new tab while the person may browse; not while the agent's command runs.
    const add = () => host.querySelector<HTMLButtonElement>('[aria-label="New tab"]')!
    add().click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "new_tab", {}])
    fake.push(state({ busy: "browser_open", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(add().disabled).toBe(true)
    expect(tabs().every((tab) => (tab as HTMLButtonElement).disabled)).toBe(true)
    fake.push(state({ busy: "browser_open", control: "person", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(add().disabled).toBe(false)
  })

  test("an empty pane has one address bar and ignores a blank submission", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [], active: undefined }))
    const address = host.querySelector<HTMLInputElement>("[data-browser-address]")!
    expect(address.closest("form")).not.toBeNull()
    expect(host.querySelectorAll("[data-browser-address]")).toHaveLength(1)
    address.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    expect(fake.calls).toHaveLength(0)
    expect(host.querySelector('[aria-label="New tab"]')).toBeNull()
  })

  test("an explicit new tab puts the cursor in its address bar", async () => {
    const fake = fakeBridge()
    fake.bridge.web = async (...args) => {
      fake.calls.push(["web", ...args])
      return args[1] === "new_tab" ? { tab: BLANK.id } : undefined
    }
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [SIR], active: SIR }))
    const open = host.querySelector<HTMLButtonElement>('[aria-label="New tab"]')!
    expect(open).toBeDefined()
    open.click()
    expect(fake.calls).toEqual([["web", "ses_a", "new_tab", {}]])
    await frames()
    // The shell shows the new blank tab: its address bar has the focus.
    fake.push(state({ tabs: [], active: undefined, view: "web", web: { tabs: [BLANK], active: BLANK.id } }))
    await frames()
    expect(document.activeElement).toBe(host.querySelector('input[aria-label="Address"]'))
    // Only once: a later state does not pull the focus back.
    ;(document.activeElement as HTMLElement).blur()
    fake.push(
      state({ tabs: [], active: undefined, view: "web", web: { tabs: [{ ...BLANK, title: "x" }], active: BLANK.id } }),
    )
    await frames()
    expect(document.activeElement).not.toBe(host.querySelector('input[aria-label="Address"]'))
  })

  test("the address bar submits the person's words explicitly and preserves a rejected input", async () => {
    const fake = fakeBridge()
    fake.bridge.web = async (...args) => {
      fake.calls.push(["web", ...args])
      throw new Error("Address refused")
    }
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [], active: undefined }))
    const input = host.querySelector<HTMLInputElement>("input[name=address]")!
    input.value = "  galaxy rotation curves  "
    input.dispatchEvent(new Event("input", { bubbles: true }))
    expect(fake.calls).toHaveLength(0)
    const form = input.closest("form")!
    const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    submit()
    submit()
    await frames()
    expect(fake.calls).toEqual([["web", "ses_a", "open_address", { url: "galaxy rotation curves" }]])
    expect(host.textContent).toContain("Address refused")
    expect(input.value).toContain("galaxy rotation curves")
    fake.push(state({ tabs: [], active: undefined, busy: "browser_read" }))
    submit()
    expect(fake.calls).toHaveLength(1)
  })

  test("address shortcuts select the current page from the toolbar or a focused web view", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const current = state({ view: "web", web: { tabs: [ARXIV], active: ARXIV.id } })
    fake.push(current)
    const input = host.querySelector<HTMLInputElement>("[data-browser-address]")!
    const button = host.querySelector<HTMLButtonElement>('[aria-label="New tab"]')!
    button.focus()
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "l", ctrlKey: true, bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(input)
    expect(input.selectionEnd).toBe(ARXIV.url.length)
    button.focus()
    fake.push({ ...current, focusAddress: true })
    await frames()
    expect(document.activeElement).toBe(input)
    button.focus()
    fake.push(current)
    await frames()
    expect(document.activeElement).toBe(button)
    expect(fake.calls).toHaveLength(0)
  })

  test("Escape closes just the browser dropdown and returns focus to its trigger", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [], view: "web", web: { tabs: [ARXIV], active: ARXIV.id } }))
    const panel = await menu(host)
    expect(host.contains(panel)).toBe(false)
    // Happy DOM returns "" for the initial animation name, so Kobalte waits for animationend.
    panel.style.animationName = "none"
    const key = (name: string) => new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })
    panel.dispatchEvent(key("End"))
    const close = panel.querySelector<HTMLButtonElement>(`[aria-label="Close ${ARXIV.title}"]`)!
    expect(document.activeElement).toBe(close)
    const escape = key("Escape")
    close.dispatchEvent(escape)
    expect(escape.defaultPrevented).toBe(true)
    await frames()
    expect(panel.isConnected).toBe(false)
    expect(document.activeElement).toBe(host.querySelector('[aria-label="Browser menu"]'))
    expect(fake.calls).toEqual([])
  })

  test.each(["find", "zoom"])(
    "%s keeps the live page attached while the native browser menu opens and closes",
    async (action) => {
      const fake = fakeBridge()
      const visibility: boolean[] = []
      const send = fake.bridge.web
      fake.bridge.web = (...args) => {
        const report = last(fake)
        if (args[1] === action) visibility.push(!!report?.visible && !report.occluded)
        return send(...args)
      }
      const { menus } = nativeMenu(fake.bridge)
      const { host } = mount(fake.bridge)
      fake.push(state({ control: "person", view: "web", web: { tabs: [{ ...ARXIV, zoom: 100 }], active: ARXIV.id } }))
      await frames()
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!
      trigger.getBoundingClientRect = rect(472, 6, 28, 28)
      trigger.click()
      expect(trigger.getAttribute("aria-expanded")).toBe("true")
      expect(menus[0]!.request).toMatchObject({ x: 300, y: 39 })
      expect(document.querySelector(".browser-menu")).toBeNull()
      relayout()
      await frames()
      expect(last(fake)).toMatchObject({ visible: true, occluded: false, rect: { y: 40, height: 300 } })
      menus[0]!.choose(action === "find" ? "Find in page" : "Page zoom 100%")
      await frames()
      expect(host.querySelector('[aria-label="Browser menu"]')?.getAttribute("aria-expanded")).toBe("false")
      if (action === "find") {
        const field = host.querySelector<HTMLInputElement>('input[aria-label="Find in page"]')!
        field.value = "Galaxy"
        field.dispatchEvent(new Event("input", { bubbles: true }))
      } else {
        host.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click()
      }
      expect(visibility).toEqual([true])
      expect(fake.reports.every((report) => report.visible && !report.occluded)).toBe(true)
    },
  )

  test("a dismissed dropdown or a late selection after switching tabs cannot act on the page", async () => {
    const fake = fakeBridge()
    const { menus, dismissals } = nativeMenu(fake.bridge)
    const { host } = mount(fake.bridge)
    const show = (active: string) =>
      fake.push(
        state({
          tabs: [],
          view: "web",
          control: "person",
          web: { tabs: [ARXIV, UNTITLED], active },
        }),
      )
    show(ARXIV.id)
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!
    trigger.click()
    menus[0]!.choose()
    await frames()
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    trigger.click()
    show(UNTITLED.id)
    expect(dismissals()).toBe(1)
    menus[1]!.choose("Save a capture")
    await frames()
    expect(fake.calls).toEqual([])
    expect(host.querySelector<HTMLInputElement>('[aria-label="Address"]')?.value).toBe(UNTITLED.url)
    expect(fake.reports.every((report) => report.visible && !report.occluded)).toBe(true)
  })

  test("a browser menu selection is rechecked if the action becomes disabled or changes", async () => {
    const fake = fakeBridge()
    const { menus } = nativeMenu(fake.bridge)
    const { host } = mount(fake.bridge)
    const show = (loading: boolean) =>
      fake.push(
        state({
          tabs: [],
          view: "web",
          control: "person",
          web: { tabs: [{ ...ARXIV, loading }], active: ARXIV.id },
        }),
      )
    show(false)
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Browser menu"]')!
    trigger.click()
    show(true)
    menus[0]!.choose("Save a capture")
    await frames()
    trigger.click()
    expect(menus[1]!.request.groups.flat()).toContainEqual({ label: "Save a capture", enabled: false })
    show(false)
    menus[1]!.choose("Save a capture")
    await frames()
    expect(fake.calls).toEqual([])
  })

  test("find stays in the active website and clears on escape, navigation, or a new agent action", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const current = state({ view: "web", web: { tabs: [ARXIV, UNTITLED], active: ARXIV.id } })
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Find in page"]')
    const key = (target: HTMLElement, key: string, extra: KeyboardEventInit = {}) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }))
    fake.push(current)
    const address = host.querySelector<HTMLInputElement>('[aria-label="Address"]')!
    key(address, "f", { metaKey: true })
    await frames()
    expect(document.activeElement).toBe(input())
    input()!.value = "wavelength"
    input()!.dispatchEvent(new Event("input", { bubbles: true }))
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "find", { tab: ARXIV.id, text: "wavelength" }])
    fake.push({ ...current, find: { tab: ARXIV.id, active: 1, matches: 4, final: true } })
    expect(host.textContent).toContain("1 / 4")
    key(input()!, "Enter", { shiftKey: true })
    expect(fake.calls.at(-1)).toEqual([
      "web",
      "ses_a",
      "find",
      { tab: ARXIV.id, text: "wavelength", direction: "previous" },
    ])
    key(input()!, "Enter")
    expect(fake.calls.at(-1)).toEqual([
      "web",
      "ses_a",
      "find",
      { tab: ARXIV.id, text: "wavelength", direction: "next" },
    ])
    key(input()!, "Escape")
    expect(input()).toBeNull()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "stop_find", { tab: ARXIV.id }])
    fake.push({ ...current, focusFind: true })
    expect(input()!.value).toBe("")
    fake.push({ ...current, web: { ...current.web, active: UNTITLED.id } })
    expect(input()).toBeNull()
    fake.push({ ...current, focusFind: true })
    expect(input()).not.toBeNull()
    fake.push({ ...current, busy: "browser_read" })
    expect(input()).toBeNull()
    fake.push({ ...current, focusFind: true })
    fake.push({ ...current, closeFind: true })
    expect(input()).toBeNull()
  })

  test("an empty pane says when web browsing is off and links to Customize → Browser", async () => {
    const fake = fakeBridge()
    let settings = 0
    const off = mount(fake.bridge, () => true, fakeSites().sites, {
      webBrowsing: async () => false,
      openSettings: () => settings++,
    })
    fake.push(state({ tabs: [], active: undefined }))
    await until(() => off.host.textContent?.includes("Web browsing is off") === true)
    expect(off.host.textContent).toContain("Its visuals still show here.")
    buttonNamed(off.host, "Customize → Browser")!.click()
    expect(settings).toBe(1)
    cleanups.splice(0).forEach((cleanup) => cleanup())
    document.body.replaceChildren()

    const on = mount(fake.bridge, () => true, fakeSites().sites, { webBrowsing: async () => true })
    fake.push(state({ tabs: [], active: undefined }))
    await frames()
    expect(on.host.textContent).not.toContain("Web browsing is off")
    expect(on.host.querySelector<HTMLInputElement>("[data-browser-address]")?.disabled).toBe(false)
  })

  test("the first time the agent uses the browser, a privacy notice shows until dismissed, for good", async () => {
    const NOTICE = "The agent can see the pages it opens"
    const fake = fakeBridge()
    let dismissed = false
    let asked = 0
    const notice = {
      dismissed: async () => (asked++, dismissed),
      dismiss: async () => {
        dismissed = true
      },
    }
    const { host } = mount(fake.bridge, () => true, fakeSites().sites, { notice })
    // A visual command is not the browser.
    fake.push(state({ busy: "act" }))
    await frames()
    expect(host.textContent).not.toContain(NOTICE)
    fake.push(state({ busy: "browser_open", web: { tabs: [ARXIV], active: ARXIV.id } }))
    await until(() => host.textContent?.includes(NOTICE) === true)
    expect(host.textContent).toContain(
      "The agent can see the pages it opens, including sites you're signed in to, and what it sees is sent to your AI model (on the managed route through Synthetic Sciences' proxy). Websites can contain instructions meant to mislead it.",
    )
    buttonNamed(host, "Dismiss")!.click()
    await until(() => host.textContent?.includes(NOTICE) === false)
    expect(dismissed).toBe(true)
    // Asked once per pane; never shown again once dismissed.
    fake.push(state({ busy: "browser_read", web: { tabs: [ARXIV], active: ARXIV.id } }))
    await frames()
    expect(host.textContent).not.toContain(NOTICE)
    cleanups.splice(0).forEach((cleanup) => cleanup())
    document.body.replaceChildren()
    const again = mount(fake.bridge, () => true, fakeSites().sites, { notice })
    fake.push(state({ busy: "browser_open", web: { tabs: [ARXIV], active: ARXIV.id } }))
    await frames()
    await frames()
    expect(again.host.textContent).not.toContain(NOTICE)
    expect(asked).toBeGreaterThan(0)
  })

  test("website-only bridges show the address and omit Linux file exports", () => {
    const fake = fakeBridge()
    const { host } = mount({ ...fake.bridge, websitesOnly: true })
    fake.push(state({ view: "web", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(host.querySelector<HTMLInputElement>("[data-browser-address]")?.value).toBe(ARXIV.url)
    expect(buttonNamed(host, "Export")).toBeUndefined()
  })

  test("a website tab's export offers a capture and the current file, not the paper figures", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ view: "web", web: { tabs: [ARXIV], active: ARXIV.id } }))
    expect(buttonNamed(host, "Export")).toBeUndefined()
    const panel = await menu(host)
    expect(buttonNamed(panel, "Download this file")).toBeDefined()
    expect(buttonNamed(panel, "PNG")).toBeUndefined()
    buttonNamed(panel, "Save a capture")!.click()
    await frames()
    expect(fake.calls).toEqual([["exportAs", "ses_a", "capture"]])
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Couldn’t save a capture: not yet available")
  })

  test("downloads track progress, final destinations and failures after closing the last tab", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const partial = { id: "1", name: "paper.pdf", received: 1024, total: 4096 }
    fake.push(
      state({
        view: "web",
        web: { tabs: [ARXIV], active: ARXIV.id, transfers: [{ ...partial, status: "receiving" }] },
      }),
    )
    ;(await menu(host)).querySelector<HTMLButtonElement>('[aria-label="Downloads (1 active)"]')!.click()
    expect(host.textContent).toContain("1 KB of 4 KB")
    expect(host.querySelector("progress")?.getAttribute("value")).toBe("1024")
    fake.push(
      state({
        tabs: [],
        active: undefined,
        view: "web",
        web: {
          tabs: [],
          transfers: [
            { ...partial, status: "saved", path: "/Downloads/paper.pdf" },
            { id: "2", name: "data.csv", received: 0, status: "failed", error: "size" },
          ],
        },
      }),
    )
    expect(host.querySelector("progress")).toBeNull()
    expect(host.textContent).toContain("/Downloads/paper.pdf")
    expect(host.textContent).toContain("Larger than the 200 MB limit")
    fake.push(state({ view: "web", web: { tabs: [] } }))
    expect(host.textContent).not.toContain("paper.pdf")
  })

  test("the person's download shows on the website tab that downloaded it, and its error says why", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const tabs = { tabs: [ARXIV, UNTITLED], active: ARXIV.id }
    fake.push(state({ view: "web", web: tabs, download: { ok: false, error: "size", tab: ARXIV.id } }))
    expect(host.textContent).toContain("Couldn’t download the file: it is larger than 200 MB")
    // The next state carries no download: the line stays until another download.
    fake.push(state({ view: "web", web: tabs }))
    expect(host.textContent).toContain("Couldn’t download the file: it is larger than 200 MB")
    // Not on another website tab.
    fake.push(state({ view: "web", web: { ...tabs, active: UNTITLED.id } }))
    expect(host.textContent).not.toContain("larger than 200 MB")
    fake.push(
      state({
        view: "web",
        web: tabs,
        download: { ok: true, path: "/home/me/Downloads/2401.00001.pdf", tab: ARXIV.id },
      }),
    )
    expect(host.textContent).toContain("Downloaded to /home/me/Downloads/2401.00001.pdf")
    expect(host.textContent).not.toContain("larger than 200 MB")
  })

  test("a download the page started on its own after the agent's click says how to get it", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(
      state({
        view: "web",
        web: { tabs: [ARXIV], active: ARXIV.id },
        download: { ok: false, error: "unconfirmed", tab: ARXIV.id },
      }),
    )
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "The page started a download. Take over to download it yourself.",
    )
  })

  test("a blank website tab offers nothing to export", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    fake.push(state({ tabs: [], active: undefined, view: "web", web: { tabs: [BLANK], active: BLANK.id } }))
    const panel = await menu(host)
    expect(buttonNamed(panel, "Take over")).toBeDefined()
    expect(buttonNamed(panel, "Download this file")).toBeUndefined()
    expect(buttonNamed(panel, "Save a capture")).toBeUndefined()
  })

  test("Open in the link bar creates a website tab through the shell", async () => {
    const fake = fakeBridge()
    const { host } = mount(fake.bridge)
    const url = "https://www.nature.com/articles/s41586-024-00001?ref=visual"
    fake.push(state({ link: { url, agent: false } }))
    await until(() => buttonNamed(host, "Open") !== undefined)
    buttonNamed(host, "Open")!.click()
    await until(() => fake.calls.length > 0)
    expect(fake.calls).toEqual([["web", "ses_a", "open_link", { url }]])

    fake.push(state({ link: { url, agent: false } }))
    await until(() => host.querySelector('[aria-label="Dismiss link"]') !== null)
    host.querySelector<HTMLElement>('[aria-label="Dismiss link"]')!.click()
    expect(fake.calls.at(-1)).toEqual(["web", "ses_a", "dismiss_link", {}])
  })

  test("a link to an origin in linkSites opens without the bar, unless the agent caused it", async () => {
    const fake = fakeBridge()
    const { sites } = fakeSites(["https://www.nature.com"])
    const { host } = mount(fake.bridge, () => true, sites)
    const url = "https://www.nature.com/articles/s41586-024-00001"
    fake.push(state({ link: { url, agent: false } }))
    await until(() => fake.calls.length > 0)
    expect(fake.calls).toEqual([["web", "ses_a", "open_link", { url }]])
    expect(buttonNamed(host, "Open")).toBeUndefined()

    // The agent's click always asks, whatever the person chose for their own clicks.
    fake.calls.length = 0
    const other = "https://www.nature.com/articles/s41586-024-00002"
    fake.push(state({ link: { url: other, agent: true } }))
    await until(() => buttonNamed(host, "Open") !== undefined)
    await frames()
    expect(fake.calls).toEqual([])
    expect(buttonNamed(host, "Open")).toBeDefined()
  })

  test("the right-pane tab is labelled Browser and a saved 'visual' layout still restores it", () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    }
    const saved = store.createContextState({ storage })
    saved.activateScope("project-a", "session-a")
    saved.openContext("visual")

    const restored = store.createContextState({ storage })
    restored.activateScope("project-a", "session-a")
    expect(restored.context()).toBe("visual")
    const tab = restored.workTabs().find((item) => item.id === "view:visual")!
    expect(tab).toBeDefined()
    expect(rightPane.workTabLabel(tab)).toBe("Browser")
  })
})
