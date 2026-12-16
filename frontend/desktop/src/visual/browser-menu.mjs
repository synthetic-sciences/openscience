// Only labels and enabled states cross the bridge. Electron roles, shortcuts
// and commands are never taken from the renderer.
function template(groups, select) {
  if (!Array.isArray(groups) || groups.length > 8) return
  const items = []
  let index = 0
  for (const group of groups) {
    if (!Array.isArray(group) || group.length + index > 32) return
    if (!group.length) continue
    if (items.length) items.push({ type: "separator" })
    for (const item of group) {
      if (typeof item?.label !== "string" || item.label.length > 128 || typeof item.enabled !== "boolean") return
      const label = item.label.trim()
      if (!label || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label)) return
      const position = index++
      items.push({
        label: label.replaceAll("&", "&&"),
        enabled: item.enabled,
        click() {
          if (item.enabled) select(position)
        },
      })
    }
  }
  return items
}

/** A native popup over the website leaves its WebContentsView attached at the same bounds. */
export function createBrowserMenu(Menu, showTimeout = process.platform === "darwin" ? 500 : 0) {
  const active = new WeakMap()
  return async function browserMenu(owner, request) {
    if (request === null) {
      active.get(owner)?.()
      return null
    }
    if (!Number.isFinite(request?.x) || !Number.isFinite(request?.y) || owner.isDestroyed()) return null
    const result = Promise.withResolvers()
    const items = template(request.groups, result.resolve)
    if (!items?.length) return null

    const menu = Menu.buildFromTemplate(items)
    const closed = () => result.resolve(null)
    const dismiss = () => {
      closed()
      if (!owner.isDestroyed()) menu.closePopup(owner)
    }
    active.get(owner)?.()
    active.set(owner, dismiss)
    owner.once("closed", closed)
    try {
      const zoom = owner.webContents.getZoomFactor()
      const [width, height] = owner.getContentSize()
      const position = (value, size) => Math.max(0, Math.min(size - 1, Math.round(value * zoom)))
      const shown = Promise.withResolvers()
      if (showTimeout) menu.once("menu-will-show", () => shown.resolve(true))
      const options = {
        window: owner,
        x: position(request.x, width),
        y: position(request.y, height),
        // The close notification can precede an item's click. Let that
        // command win before treating a close as Escape or an outside click.
        callback: () => setImmediate(closed),
      }
      // AppKit can drop a popup during a preceding dismissal animation
      // without emitting either event. Open immediately, retry only a missing
      // acknowledgement, and never reopen after a selection or dismissal.
      for (let attempt = 0; attempt < 2; attempt++) {
        menu.popup(options)
        if (!showTimeout) break
        let timer
        const received = await Promise.race([
          shown.promise,
          result.promise.then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), showTimeout)
          }),
        ])
        clearTimeout(timer)
        if (received) break
        if (attempt === 1 || owner.isDestroyed()) {
          dismiss()
          break
        }
      }
      return await result.promise
    } finally {
      owner.removeListener("closed", closed)
      if (active.get(owner) === dismiss) active.delete(owner)
    }
  }
}
