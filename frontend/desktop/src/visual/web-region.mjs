// This runs on a transparent, app-owned surface. No pointer events,
// selection geometry or confirmation controls belong to the website.
function pickRegion() {
  const style = document.createElement("style")
  style.textContent = [
    "body { margin: 0; user-select: none; overflow: hidden; color: white; font: 13px system-ui; }",
    "main { position: fixed; inset: 0; cursor: crosshair; touch-action:none; }",
    "div { position: fixed; pointer-events:none; outline: 2px solid white; box-shadow: 0 0 0 9999px #0006; }",
    "footer { display: flex; gap: 8px; align-items: center; position: fixed; max-width: calc(100% - 32px);",
    "bottom: 12px; left: 50%; transform: translateX(-50%); background: #1c1c1ef5; border-radius: 12px;",
    "box-shadow: 0 2px 10px #0003; padding: 6px 8px 6px 12px; width: max-content; }",
    "button { cursor:pointer; padding:6px 10px; border:0; color:inherit; font:inherit; border-radius:7px; background:#ffffff26; }",
    "button:last-child { color:#222; background:white; } button:disabled { opacity:.5 }",
    "button:focus-visible { outline:2px solid #8ecbff; }",
  ].join("\n")
  document.head.append(style)
  const element = (tag, parent, text = "") => {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
  }
  const surface = element("main", document.body)
  const frame = element("div", surface)
  const bar = element("footer", document.body)
  const hint = element("span", bar)
  hint.setAttribute("role", "status")
  const cancel = element("button", bar, "Cancel")
  const copy = element("button", bar, "Copy")
  const clamp = (value, max) => Math.max(0, Math.min(Math.round(value), max))
  let box
  const draw = (x, y, width, height) => {
    box = { x, y, width, height }
    frame.style.cssText = "left:" + x + "px; top:" + y + "px; width:" + width + "px; height:" + height + "px"
    copy.disabled = width < 8 || height < 8
    hint.textContent = copy.disabled
      ? "Drag or press an arrow to select"
      : width + " × " + height + " · Arrows move, Shift resizes"
    bar.style.bottom = y + height > innerHeight - bar.offsetHeight - 20 && y > bar.offsetHeight + 20 ? "auto" : "12px"
    bar.style.top = bar.style.bottom === "auto" ? "12px" : "auto"
  }
  draw(0, 0, 0, 0)
  let start
  surface.onpointerdown = (event) => {
    if (!event.isTrusted || event.button !== 0 || !event.isPrimary) return
    start = { x: clamp(event.clientX, innerWidth), y: clamp(event.clientY, innerHeight) }
    surface.setPointerCapture(event.pointerId)
    bar.style.visibility = "hidden"
    draw(start.x, start.y, 0, 0)
  }
  surface.onpointermove = (event) => {
    if (!start || !event.isPrimary) return
    const x = clamp(event.clientX, innerWidth)
    const y = clamp(event.clientY, innerHeight)
    draw(Math.min(x, start.x), Math.min(y, start.y), Math.abs(x - start.x), Math.abs(y - start.y))
  }
  surface.onlostpointercapture = () => {
    start = undefined
    bar.style.visibility = ""
  }
  return new Promise((resolve) => {
    cancel.onclick = () => resolve(null)
    copy.onclick = (event) => {
      if (event.isTrusted && !copy.disabled) resolve(box)
    }
    window.onkeydown = (event) => {
      if (event.key === "Escape") return resolve(null)
      if (start || !event.isTrusted) return
      if (event.key === "Enter" && event.target === document.body && !copy.disabled) return resolve(box)
      if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key)) return
      event.preventDefault()
      const dx = event.key === "ArrowLeft" ? -4 : event.key === "ArrowRight" ? 4 : 0
      const dy = event.key === "ArrowUp" ? -4 : event.key === "ArrowDown" ? 4 : 0
      if (copy.disabled)
        return draw(
          Math.floor(innerWidth / 4),
          Math.floor(innerHeight / 4),
          Math.floor(innerWidth / 2),
          Math.floor(innerHeight / 2),
        )
      const { x, y, width, height } = box
      if (event.shiftKey)
        draw(x, y, Math.max(8, clamp(width + dx, innerWidth - x)), Math.max(8, clamp(height + dy, innerHeight - y)))
      else draw(clamp(x + dx, innerWidth - width), clamp(y + dy, innerHeight - height), width, height)
    }
  })
}

export async function chooseRegion(window, bounds, world, current) {
  const { WebContentsView } = await import("electron")
  if (!current()) return
  const overlay = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  })
  const ui = overlay.webContents
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const closed = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(null)))
  const deadline = setTimeout(cancel, 90_000)
  const watch = setInterval(() => {
    if (!current()) cancel()
  }, 100)
  window.on("blur", cancel)
  ui.on("destroyed", cancel)
  try {
    overlay.setBackgroundColor("#00000000")
    ui.setWindowOpenHandler(() => ({ action: "deny" }))
    ui.on("will-navigate", (event) => event.preventDefault())
    await Promise.race([ui.loadURL("about:blank"), closed])
    if (!current() || controller.signal.aborted) return
    overlay.setBounds(bounds)
    window.contentView.addChildView(overlay)
    ui.focus()
    return await Promise.race([
      ui.executeJavaScriptInIsolatedWorld(world, [{ code: "(" + pickRegion + ")()" }], false),
      closed,
    ])
  } finally {
    clearTimeout(deadline)
    clearInterval(watch)
    window.removeListener("blur", cancel)
    if (!window.isDestroyed()) window.contentView.removeChildView(overlay)
    if (!ui.isDestroyed()) ui.close()
  }
}

async function writePng(image) {
  const { clipboard, ClipboardItem } = await import("electron")
  const png = new Blob([image.toPNG()], { type: "image/png" })
  await clipboard.write([new ClipboardItem({ "image/png": png })])
}

export async function copyRegion(contents, rect, bounds, permitted, write = writePng) {
  const { x, y, width, height } = rect
  if (
    ![x, y, width, height, bounds.width, bounds.height].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    width < 8 ||
    height < 8 ||
    width * height > 16_000_000 ||
    x + width > bounds.width ||
    y + height > bounds.height ||
    !(await permitted())
  )
    return false
  // Never capture the full viewport and then crop it. A navigation after
  // confirmation also invalidates the image before it reaches the clipboard.
  const image = await contents.capturePage({ x, y, width, height })
  if (image.isEmpty() || !(await permitted())) return false
  await write(image)
  return true
}
