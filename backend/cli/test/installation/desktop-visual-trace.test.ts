import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"

const MODULE = path.resolve(import.meta.dir, "../../../../frontend/desktop/src/visual/trace.mjs")

test("the visual trace is off without OPENSCIENCE_VISUAL_TRACE: views and windows are left as they are", async () => {
  delete process.env.OPENSCIENCE_VISUAL_TRACE
  const trace = await import(`${MODULE}?off`)
  const view = { setBounds() {} }
  const setBounds = view.setBounds
  expect(trace.tracing).toBe(false)
  trace.traceView(view, "page")
  expect(view.setBounds).toBe(setBounds)
})

test("with OPENSCIENCE_VISUAL_TRACE each report, bounds and child change is one timed JSON line", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "os-visual-trace-"))
  const file = path.join(dir, "trace.jsonl")
  process.env.OPENSCIENCE_VISUAL_TRACE = file
  try {
    const trace = await import(`${MODULE}?on`)
    const bounds: unknown[] = []
    const page = { setBounds: (b: unknown) => bounds.push(b), webContents: { setBackgroundThrottling() {} } }
    trace.traceView(page, "web w1")
    const window = Object.assign(new EventEmitter(), {
      id: 7,
      children: [] as unknown[],
      contentView: {
        children: [] as unknown[],
        addChildView(view: unknown) {
          this.children = [...this.children.filter((child) => child !== view), view]
        },
        removeChildView(view: unknown) {
          this.children = this.children.filter((child) => child !== view)
        },
      },
      isDestroyed: () => false,
      getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    })
    trace.traceWindow(window)
    trace.trace("report", { value: { visible: true } })
    window.contentView.addChildView(page)
    page.setBounds({ x: 1, y: 2, width: 3, height: 4 })
    window.contentView.addChildView(page)
    window.contentView.removeChildView(page)
    window.emit("resize")
    expect(bounds).toEqual([{ x: 1, y: 2, width: 3, height: 4 }])
    const lines = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(lines.map((line) => line.event)).toEqual(["report", "add", "bounds", "add", "remove", "window-resize"])
    expect(lines[1]).toMatchObject({ view: "web w1", window: 7, wasTop: false })
    expect(lines[3]).toMatchObject({ view: "web w1", wasTop: true })
    expect(lines[5].content).toEqual({ x: 0, y: 0, width: 800, height: 600 })
    for (const line of lines) expect(typeof line.t).toBe("number")
  } finally {
    delete process.env.OPENSCIENCE_VISUAL_TRACE
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
