// An opt-in trace of how the Browser pane's native views are placed:
// OPENSCIENCE_VISUAL_TRACE=<file> appends one JSON line per event (a pane
// report, a view's bounds, a view added to or taken out of a window, a page
// parked, a window resized), with a millisecond clock. Off (the default), every
// function here does nothing. For diagnosing what the screen shows during a
// drag of the pane's divider; never read back by the app.

import { appendFileSync } from "node:fs"

const file = process.env.OPENSCIENCE_VISUAL_TRACE || ""
export const tracing = Boolean(file)

const labels = new WeakMap()
const views = new WeakSet()
const windows = new WeakSet()

/** The name a traced view goes by in the trace ("view" for one never named). */
export function labelOf(view) {
  return (view && labels.get(view)) || "view"
}

/** One trace line: `event` and its fields, at `t` (ms since the shell started, sub-ms) and `at` (epoch ms). */
export function trace(event, fields = {}) {
  if (!file) return
  try {
    appendFileSync(
      file,
      JSON.stringify({ t: Number(performance.now().toFixed(1)), at: Date.now(), event, ...fields }) + "\n",
    )
  } catch {
    // A trace that cannot be written never breaks the pane.
  }
}

function wrap(target, name, log) {
  const original = target?.[name]
  if (typeof original !== "function") return
  target[name] = function (...args) {
    log(...args)
    return original.apply(this, args)
  }
}

/** Names `view` in the trace and logs its bounds, visibility and throttling as they are set. */
export function traceView(view, label) {
  if (!file || !view) return view
  labels.set(view, label)
  if (views.has(view)) return view
  views.add(view)
  wrap(view, "setBounds", (bounds) => trace("bounds", { view: labelOf(view), bounds }))
  wrap(view, "setVisible", (visible) => trace("visible", { view: labelOf(view), visible }))
  const contents = view.webContents
  wrap(contents, "setBackgroundThrottling", (allowed) => trace("throttling", { view: labelOf(view), allowed }))
  return view
}

/** Logs the views added to and taken out of `window`, and its size and visibility changes. */
export function traceWindow(window) {
  if (!file || !window || windows.has(window)) return
  windows.add(window)
  const content = window.contentView
  const order = () => (Array.isArray(content?.children) ? content.children.map(labelOf) : undefined)
  wrap(content, "addChildView", (view) =>
    trace("add", { window: window.id, view: labelOf(view), wasTop: content.children?.at?.(-1) === view }),
  )
  wrap(content, "removeChildView", (view) => trace("remove", { window: window.id, view: labelOf(view) }))
  for (const name of ["resize", "show", "hide", "minimize", "restore", "focus", "blur"])
    window.on?.(name, () =>
      trace(`window-${name}`, {
        window: window.id,
        ...(name === "resize" && !window.isDestroyed() ? { content: window.getContentBounds() } : {}),
        children: order(),
      }),
    )
}
