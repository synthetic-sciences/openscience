// Chromium's default zoom is shared with other pages at the same site. A
// person can never change that setting here: another conversation may be
// driving one of those pages right now.
const steps = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200]

function inspect(contents) {
  if (
    !contents ||
    contents.isDestroyed() ||
    typeof contents.setZoomMode !== "function" ||
    typeof contents.setZoomFactor !== "function"
  )
    return
  const mode = contents.getZoomMode?.()
  if (mode !== "default" && mode !== "isolated") return
  const factor = contents.getZoomFactor?.()
  if (Number.isFinite(factor) && factor > 0) return { mode, factor, percent: Math.round(factor * 100) }
}

export function createPageZoom() {
  // An unloaded or closed tab has no zoom state to restore. Rebuilt tabs
  // always report Chromium's current value, including origin preferences.
  const adjusted = new WeakSet()

  return {
    percent(contents) {
      try {
        return inspect(contents)?.percent
      } catch {
        // A renderer can disappear between a navigation and its state push.
      }
    },

    change(contents, direction) {
      if (!["in", "out", "reset"].includes(direction)) throw new Error("Choose zoom in, out or reset.")
      try {
        const current = inspect(contents)
        if (!current) throw new Error()
        const next =
          direction === "reset"
            ? 100
            : direction === "in"
              ? steps.find((step) => step > current.percent)
              : steps.findLast((step) => step < current.percent)
        if (!next || next / 100 === current.factor) return
        if (current.mode !== "isolated") contents.setZoomMode("isolated")
        if (contents.getZoomMode() !== "isolated") throw new Error()
        adjusted.add(contents)
        contents.setZoomFactor(next / 100)
      } catch {
        throw new Error("Page zoom is unavailable on this tab.")
      }
    },

    restore(contents) {
      if (!adjusted.has(contents) || contents.isDestroyed()) return
      try {
        // Keep the view isolated through navigation and hand-back. Switching
        // back to shared mode could transfer a zoom preference to another tab.
        if (contents.getZoomMode() !== "isolated") throw new Error()
        if (contents.getZoomFactor() !== 1) contents.setZoomFactor(1)
        if (contents.getZoomFactor() !== 1) throw new Error()
      } catch {
        throw new Error("Reset page zoom or close the zoomed tab before returning control.")
      }
    },
  }
}
