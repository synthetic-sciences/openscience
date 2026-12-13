import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../test/vite"
import solid from "vite-plugin-solid"
import type { WebAction, WebTab } from "./bridge"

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
const runtime = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const subject = (await server.ssrLoadModule("/src/atlas/visual/WebChrome.tsx")) as typeof import("./WebChrome")
const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const TAB: WebTab = {
  id: "web_1",
  url: "https://arxiv.org/abs/2401.00001",
  title: "arXiv",
  loaded: true,
  signedIn: false,
  canGoBack: true,
  canGoForward: true,
}

function mount(initial: { tab?: WebTab; locked?: boolean; refuse?: string } = {}) {
  const [tab, setTab] = runtime.createSignal(initial.tab ?? TAB)
  const [locked, setLocked] = runtime.createSignal(initial.locked ?? false)
  const calls: unknown[][] = []
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        web.createComponent(subject.WebChrome, {
          get tab() {
            return tab()
          },
          get locked() {
            return locked()
          },
          web: async (action: WebAction, args: Record<string, unknown>) => {
            calls.push([action, args])
            if (initial.refuse) throw new Error(initial.refuse)
          },
        }),
      host,
    ),
  )
  const address = () => host.querySelector<HTMLInputElement>('input[aria-label="Address"]')!
  const named = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
  return { host, calls, address, named, setTab, setLocked }
}

const typeInto = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
}
const enter = (input: HTMLInputElement) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe("Website chrome", () => {
  test("the address bar is read-only while the agent drives and navigates on Enter under person control", async () => {
    const pane = mount({ locked: true })
    expect(pane.address().value).toBe(TAB.url)
    expect(pane.address().readOnly).toBe(true)
    expect(["Back", "Forward", "Reload"].map((label) => pane.named(label).disabled)).toEqual([true, true, true])
    enter(pane.address())
    pane.named("Reload").click()
    expect(pane.calls).toEqual([])

    pane.setLocked(false)
    expect(pane.address().readOnly).toBe(false)
    typeInto(pane.address(), "  doi.org/10.1000/182 ")
    enter(pane.address())
    expect(pane.calls).toEqual([["navigate", { tab: TAB.id, url: "doi.org/10.1000/182" }]])
    pane.named("Back").click()
    pane.named("Forward").click()
    pane.named("Reload").click()
    expect(pane.calls.slice(1)).toEqual([
      ["back", { tab: TAB.id }],
      ["forward", { tab: TAB.id }],
      ["reload", { tab: TAB.id }],
    ])

    // The page moved on: the bar follows it.
    pane.setTab({ ...TAB, url: "https://doi.org/10.1000/182" })
    expect(pane.address().value).toBe("https://doi.org/10.1000/182")
  })

  test("blank tabs show an empty editable address and never navigate on IME composition", () => {
    const pane = mount({ tab: { ...TAB, url: "about:blank", title: "" } })
    expect(pane.address().value).toBe("")
    typeInto(pane.address(), "银河")
    pane.address().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }))
    expect(pane.calls).toEqual([])
    enter(pane.address())
    expect(pane.calls).toEqual([["navigate", { tab: TAB.id, url: "银河" }]])
  })

  test("Escape leaves composition alone, restores an edited address, then lets the panel dismiss", () => {
    const pane = mount()
    const input = pane.address()
    const escape = (isComposing = false) => {
      const event = new KeyboardEvent("keydown", { key: "Escape", isComposing, bubbles: true, cancelable: true })
      input.dispatchEvent(event)
      return event.defaultPrevented
    }
    typeInto(input, "银河")
    expect(escape(true)).toBe(false)
    expect(input.value).toBe("银河")
    expect(escape()).toBe(true)
    expect(input.value).toBe(TAB.url)
    expect(escape()).toBe(false)
    expect(pane.calls).toEqual([])
  })

  test("a late refusal cannot attach to the next address draft", async () => {
    const pane = mount({ refuse: "This address is local" })
    typeInto(pane.address(), "localhost")
    enter(pane.address())
    typeInto(pane.address(), "galaxy spectra")
    await settle()
    expect(pane.address().value).toBe("galaxy spectra")
    expect(pane.host.querySelector('[role="alert"]')).toBeNull()
  })

  test("progress and recovery follow the active tab and retry only when the shell permits", () => {
    const pane = mount({ tab: { ...TAB, loading: true } })
    expect(pane.host.querySelector("[role=progressbar]")).not.toBeNull()
    expect(pane.named("Reload").disabled).toBe(true)
    const failure = { ...TAB, loadError: "Check your connection." }
    pane.setTab(failure)
    expect(pane.host.querySelector("[role=progressbar]")).toBeNull()
    expect(pane.host.textContent).toContain("Check your connection.")
    expect(pane.host.textContent).not.toContain("Try again")
    expect(pane.host.querySelector('[aria-label="Secure connection"]')).toBeNull()
    pane.setTab({ ...failure, canRetry: true })
    const retry = pane.host.querySelector<HTMLButtonElement>(".visual-pane__failure button")!
    pane.setLocked(true)
    expect(retry.disabled).toBe(true)
    pane.setLocked(false)
    retry.click()
    expect(pane.calls).toEqual([["retry", { tab: TAB.id }]])
    pane.setTab({ ...TAB, httpStatus: 404 })
    expect(pane.host.textContent).toContain("HTTP 404")
    expect(pane.host.textContent).not.toContain("Try again")
    pane.setTab(TAB)
    expect(pane.host.textContent).not.toContain("HTTP 404")
  })

  test("an address the shell refuses shows its reason under the bar", async () => {
    const pane = mount({
      refuse:
        "Error invoking remote method 'openscience:browser-web': Error: The browser never opens this address: it is a local address",
    })
    typeInto(pane.address(), "localhost:3000")
    enter(pane.address())
    await settle()
    expect(pane.host.querySelector('[role="alert"]')?.textContent).toBe(
      "The browser never opens this address: it is a local address",
    )
    // Editing the address clears it.
    typeInto(pane.address(), "arxiv.org")
    expect(pane.host.querySelector('[role="alert"]')).toBeNull()
  })

  test("the lock shows for https only", () => {
    const pane = mount()
    expect(pane.host.querySelector('[aria-label="Secure connection"]')).not.toBeNull()
    typeInto(pane.address(), "http://insecure.example/")
    expect(pane.host.querySelector('[aria-label="Secure connection"]')).toBeNull()
    pane.setTab({ ...TAB, url: "http://example.org/" })
    expect(pane.host.querySelector('[aria-label="Secure connection"]')).toBeNull()
  })

  test("the signed-in badge shows only when the state says signedIn", () => {
    const pane = mount()
    expect(pane.host.textContent).not.toContain("Signed in")
    pane.setTab({ ...TAB, signedIn: true })
    expect(pane.host.textContent).toContain("Signed in")
    pane.setTab({ ...TAB, signedIn: false })
    expect(pane.host.textContent).not.toContain("Signed in")
  })

  test("while the agent drives the bar shows the tab's address, not what the person had typed", () => {
    const pane = mount()
    typeInto(pane.address(), "half-typed")
    pane.setLocked(true)
    expect(pane.address().value).toBe(TAB.url)
    // The agent moved the page meanwhile; handed back, the bar starts from there.
    pane.setTab({ ...TAB, url: "https://arxiv.org/abs/2401.00002" })
    pane.setLocked(false)
    expect(pane.address().value).toBe("https://arxiv.org/abs/2401.00002")
  })

  test("back and forward follow the tab's history", () => {
    const pane = mount({ tab: { ...TAB, canGoBack: false, canGoForward: false } })
    expect([pane.named("Back").disabled, pane.named("Forward").disabled]).toEqual([true, true])
    pane.setTab({ ...TAB, canGoBack: true, canGoForward: false })
    expect([pane.named("Back").disabled, pane.named("Forward").disabled]).toEqual([false, true])
    pane.named("Forward").click()
    expect(pane.calls).toEqual([])
  })
})
