import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { JSX } from "solid-js"
import type { DialogHandle } from "./dialog.fixture"
import { createTestServer as createServer } from "../../../workspace/test/vite"
import solid from "vite-plugin-solid"

class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const originalCustomEvent = globalThis.CustomEvent
Object.assign(globalThis, {
  ResizeObserver: globalThis.ResizeObserver ?? Observer,
  CustomEvent: window.CustomEvent,
})

const vite = await createServer({
  root: fileURLToPath(new URL("../../../workspace", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true, watch: null },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, external: ["fuzzysort"], resolve: { conditions: ["browser", "production"] } },
})
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const fixture = (await vite.ssrLoadModule(
  fileURLToPath(new URL("./dialog.fixture.tsx", import.meta.url)),
)) as typeof import("./dialog.fixture")

const cleanups: Array<() => void> = []
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await settle(20)
  expect(check()).toBe(true)
}

afterAll(async () => {
  await vite.close()
  globalThis.CustomEvent = originalCustomEvent
})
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

const panels = () =>
  [...document.querySelectorAll<HTMLElement>("[data-dialog-panel]")].map((el) => el.dataset.dialogPanel)

describe("dialog stacking", () => {
  test("unmounting with an open dialog restores the page and releases its accessibility observer", async () => {
    const outside = document.createElement("button")
    document.body.append(outside)
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))
    dialog.show(fixture.accessible("preview", Promise.resolve(true)))
    await until(() => outside.hasAttribute("aria-hidden"))
    expect(outside.hasAttribute("aria-hidden")).toBe(true)

    cleanups.pop()!()
    await until(() => !outside.hasAttribute("aria-hidden") && document.querySelector('[role="dialog"]') === null)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(outside.hasAttribute("aria-hidden")).toBe(false)

    const next = document.createElement("button")
    document.body.append(next)
    await settle()
    expect(next.hasAttribute("aria-hidden")).toBe(false)
  })

  test("a stacked dialog that loads asynchronously stays accessible and restores its parent", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))
    dialog.show(fixture.accessible("settings", Promise.resolve(true)))
    await until(() => document.querySelector('[role="dialog"][aria-label="settings"]') !== null)
    const settings = document.querySelector<HTMLElement>('[role="dialog"][aria-label="settings"]')!
    expect(settings.closest('[aria-hidden="true"]')).toBeNull()

    const ready = Promise.withResolvers<boolean>()
    dialog.show(fixture.accessible("picker", ready.promise), { stack: true })
    await settle(20)
    ready.resolve(true)
    await until(
      () =>
        document.querySelector('[role="dialog"][aria-label="picker"]') !== null &&
        settings.closest('[aria-hidden="true"]') !== null,
    )
    const picker = document.querySelector<HTMLElement>('[role="dialog"][aria-label="picker"]')!
    expect(picker).not.toBeNull()
    expect(picker.closest('[aria-hidden="true"]')).toBeNull()
    expect(settings.closest('[aria-hidden="true"]')).not.toBeNull()

    dialog.close()
    await until(() => settings.isConnected && settings.closest('[aria-hidden="true"]') === null)
    expect(settings.isConnected).toBe(true)
    expect(settings.closest('[aria-hidden="true"]')).toBeNull()
  })

  test("a stacked dialog returns to the one underneath when it closes", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))

    dialog.show(fixture.panel("settings"))
    await settle()
    expect(panels()).toEqual(["settings"])

    let closed = 0
    dialog.show(fixture.panel("confirm"), { onClose: () => closed++, stack: true })
    await settle()
    expect(panels()).toEqual(["settings", "confirm"])

    dialog.close()
    await settle(150)
    expect(closed).toBe(1)
    expect(panels()).toEqual(["settings"])
    expect(dialog.active).toBeDefined()

    dialog.close()
    await settle(150)
    expect(panels()).toEqual([])
    expect(dialog.active).toBeUndefined()
  })

  test("reopening a stacked form during its exit keeps the original parent mounted", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))
    dialog.show(fixture.panel("settings"))
    const settings = dialog.active
    let closed = 0
    dialog.show(fixture.panel("first form"), { stack: true, onClose: () => closed++ })
    await settle()
    dialog.close()
    dialog.show(fixture.panel("second form"), { stack: true })
    await settle(150)
    expect(closed).toBe(1)
    expect(panels()).toEqual(["settings", "second form"])
    dialog.close()
    await settle(150)
    expect(dialog.active).toBe(settings)
    expect(panels()).toEqual(["settings"])
  })

  test("a close callback can replace its form without locking the replacement", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))
    dialog.show(fixture.panel("settings"))
    dialog.show(fixture.panel("first"), {
      stack: true,
      onClose: () => dialog.show(fixture.panel("next"), { stack: true }),
    })
    dialog.close()
    await settle()
    expect(panels()).toEqual(["settings", "next"])
    dialog.close()
    await settle(150)
    expect(panels()).toEqual(["settings"])
  })

  test("an unstacked dialog still replaces everything that was open", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))

    dialog.show(fixture.panel("settings"))
    dialog.show(fixture.panel("confirm"), { stack: true })
    await settle()
    expect(panels()).toEqual(["settings", "confirm"])

    dialog.show(fixture.panel("palette"))
    await settle()
    expect(panels()).toEqual(["palette"])
  })

  test("stacking on nothing opens an ordinary dialog", async () => {
    let dialog!: DialogHandle
    mount(fixture.createDialogFixture((handle) => (dialog = handle)))

    dialog.show(fixture.panel("confirm"), { stack: true })
    await settle()
    expect(panels()).toEqual(["confirm"])
    dialog.close()
    await settle(150)
    expect(panels()).toEqual([])
  })
})
