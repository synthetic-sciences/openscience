import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { createBrowserMenu } from "../../../../frontend/desktop/src/visual/browser-menu.mjs"

type Item = { type: "separator" } | { label: string; enabled: boolean; click(): void }
type Popup = { window: EventEmitter; x: number; y: number; callback(): void }

function window() {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getContentSize: () => [800, 600],
    webContents: { getZoomFactor: () => 1.5 },
  })
}

function fixture(showTimeout = 0) {
  const opened: (Popup & { items: Item[]; click(index: number): void })[] = []
  const closed: EventEmitter[] = []
  const menus: EventEmitter[] = []
  const show = createBrowserMenu(
    {
      buildFromTemplate(items: Item[]) {
        const events = new EventEmitter()
        menus.push(events)
        return {
          once: events.once.bind(events),
          popup(options: Popup) {
            opened.push({
              ...options,
              items,
              click(index) {
                const item = items[index]
                if ("click" in item) item.click()
              },
            })
          },
          closePopup(owner: EventEmitter) {
            closed.push(owner)
          },
        }
      },
    },
    showTimeout,
  )
  return { show, opened, closed, menus }
}

const find = { label: "Find in page", enabled: true }
const request = { x: 411.4, y: 24.9, groups: [[find], [], [{ label: "Zoom", enabled: false }, find]] }

test("browser menu uses workspace zoom and returns a flat index without counting separators", async () => {
  const menus = fixture()
  const owner = window()
  const result = menus.show(owner, request)
  const popup = menus.opened[0]
  expect(popup.window).toBe(owner)
  expect([popup.x, popup.y]).toEqual([617, 37])
  expect(popup.items).toEqual([
    { ...find, click: expect.any(Function) },
    { type: "separator" },
    { label: "Zoom", enabled: false, click: expect.any(Function) },
    { ...find, click: expect.any(Function) },
  ])
  popup.click(3)
  popup.callback()
  expect(await result).toBe(2)
  expect(owner.listenerCount("closed")).toBe(0)
})

test("a click during close wins over dismissal, but a disabled item or an outside click returns null", async () => {
  const menus = fixture()
  const owner = window()
  const selected = menus.show(owner, request)
  menus.opened[0].callback()
  menus.opened[0].click(0)
  expect(await selected).toBe(0)
  const disabled = menus.show(owner, request)
  menus.opened[1].click(2)
  menus.opened[1].callback()
  expect(await disabled).toBeNull()
  const dismissed = menus.show(owner, request)
  menus.opened[2].callback()
  expect(await dismissed).toBeNull()
  expect(menus.closed).toHaveLength(0)
})

test("replacement, explicit cancellation and window closure discard stale clicks only in the owning window", async () => {
  const menus = fixture()
  const owner = window()
  const other = window()
  const first = menus.show(owner, request)
  const separate = menus.show(other, request)
  const next = menus.show(owner, request)
  menus.opened[0].click(0)
  menus.opened[0].callback()
  expect(await first).toBeNull()
  expect(menus.closed).toHaveLength(1)
  expect(menus.closed[0]).toBe(owner)
  expect(await menus.show(owner, null)).toBeNull()
  menus.opened[2].click(3)
  expect(await next).toBeNull()
  expect(menus.closed).toHaveLength(2)
  expect(menus.closed[1]).toBe(owner)
  menus.opened[1].click(3)
  expect(await separate).toBe(2)
  const pending = menus.show(owner, request)
  owner.emit("closed")
  expect(await pending).toBeNull()
  expect(owner.listenerCount("closed")).toBe(0)
})

test("a missed native open retries once, while a visible menu can stay open indefinitely", async () => {
  const menus = fixture(20)
  const owner = window()
  const pending = menus.show(owner, request)
  expect(menus.opened).toHaveLength(1)
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(menus.opened).toHaveLength(2)
  menus.menus[0].emit("menu-will-show")
  await new Promise((resolve) => setTimeout(resolve, 40))
  menus.opened[1].click(0)
  expect(await pending).toBe(0)
  expect(menus.closed).toHaveLength(0)
})

test("cancelling or dismissing a menu prevents retry, and a silent window cannot leave the trigger stuck", async () => {
  const menus = fixture(15)
  const owner = window()
  const cancelled = menus.show(owner, request)
  await menus.show(owner, null)
  expect(await cancelled).toBeNull()
  const dismissed = menus.show(owner, request)
  menus.opened[1].callback()
  expect(await dismissed).toBeNull()
  expect(await menus.show(owner, request)).toBeNull()
  expect(menus.opened).toHaveLength(4)
  expect(menus.closed).toHaveLength(2)
})

test("browser menu bounds the anchor and never delegates roles, accelerators or submenus from IPC", async () => {
  const menus = fixture()
  const owner = window()
  const item = { label: "Back & forward", enabled: true, role: "quit", accelerator: "Ctrl+Q", submenu: [find] }
  const pending = menus.show(owner, { x: -1, y: 1e9, groups: [[item]] })
  const popup = menus.opened[0]
  expect([popup.x, popup.y]).toEqual([0, 599])
  expect(popup.items).toEqual([{ label: "Back && forward", enabled: true, click: expect.any(Function) }])
  popup.callback()
  expect(await pending).toBeNull()
})

test("invalid anchors, non-text labels and oversized menus never reach Electron", async () => {
  const menus = fixture()
  const owner = window()
  for (const input of [
    undefined,
    { ...request, x: NaN },
    { ...request, y: Infinity },
    { ...request, groups: [[], []] },
    { ...request, groups: [null] },
    { ...request, groups: [[{ ...find, enabled: 1 }]] },
    { ...request, groups: [[{ ...find, label: {} }]] },
    { ...request, groups: [[{ ...find, label: "One\nTwo" }]] },
    { ...request, groups: [[{ ...find, label: "a".repeat(129) }]] },
    { ...request, groups: Array(9).fill([find]) },
    { ...request, groups: [Array(17).fill(find), Array(16).fill(find)] },
  ])
    expect(await menus.show(owner, input)).toBeNull()
  expect(menus.opened).toHaveLength(0)
})
