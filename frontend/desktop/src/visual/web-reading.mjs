import { readExpression } from "./web-page.mjs"
import { chooseRegion, copyRegion } from "./web-region.mjs"

const MAX_TEXT = 100_000
const MAX_SELECTION = 16_000

// Runs inside the isolated world. Don't return even a title when the scan
// failed, a password field was hidden, or a frame could conceal a form.
function article(page, reader, limit) {
  const signIn = page.signIn
  if (signIn?.password !== false || signIn.otp !== false || signIn.incomplete) return
  const sensitive =
    /\b(sign[ -]?in|log[ -]?in|register|sign[ -]?up|authenticat\w*|verification|password|passkey|credentials?|one[ -]?time code|two[ -]?factor|checkout|payment|billing)\b/i
  if (sensitive.test(page.title)) return
  const tracker = window[Symbol.for("openscience.web")]
  const roots = [document]
  let budget = 100_000
  for (const root of roots) {
    if (root.querySelector("iframe,frame,webview,embed,object,portal,textarea,[contenteditable],[role=textbox]")) return
    for (const node of root.querySelectorAll("*")) {
      if (--budget < 0) return
      if (node.shadowRoot) roots.push(node.shadowRoot)
      if (node.localName === "input") {
        const search = node.type === "text" && /^(q|query|search)$/i.test(node.name)
        if (
          tracker.tracked(node) ||
          (!search && !/^(button|submit|reset|checkbox|radio|hidden|search)$/i.test(node.type))
        )
          return
        if (/(password|one-time-code|username|cc-)/i.test(node.getAttribute("autocomplete") ?? "")) return
      }
      if (node.localName === "form" && sensitive.test(node.getAttribute("action") ?? "")) return
      if (node.matches("h1,dialog,[role=dialog]") && sensitive.test(node.textContent)) return
    }
  }
  return {
    title: page.title,
    ...(reader ? { text: page.text.slice(0, limit), truncated: page.text.length > limit } : {}),
  }
}

export const readingExpression = (reader) => {
  const read = readExpression({ text: reader ? MAX_TEXT + 1 : 0, fields: 0, links: 0 })
  return "(" + article + ")(" + read + ", " + Boolean(reader) + ", " + MAX_TEXT + ")"
}

const pending = new WeakSet()

// Only the native website context menu invokes this. A result is local to
// the originating window, and no screenshot bytes ever reach the workspace.
export function readingActions({ contents, window, tab, url, text, world, valid, bounds, send }) {
  const action = (label, kind) => ({
    label,
    enabled: kind !== "compare" || text.length <= MAX_SELECTION,
    async click() {
      if (!valid() || pending.has(window) || (kind === "compare" && (!text || text.length > MAX_SELECTION))) return
      pending.add(window)
      let changed = false
      const cancel = () => {
        changed = true
      }
      const current = () => !changed && valid()
      const notify = (text) => current() && send({ kind: "notice", tab, url, text })
      const scan = async () => {
        const code = readingExpression(kind === "reader")
        const timeout = AbortSignal.timeout(5000)
        return Promise.race([
          contents.executeJavaScriptInIsolatedWorld(world, [{ code }], false),
          new Promise((resolve) => timeout.addEventListener("abort", () => resolve(null), { once: true })),
        ])
      }
      contents.on("did-start-navigation", cancel)
      try {
        const data = await scan()
        if (!current()) return
        if (typeof data?.title !== "string")
          return notify("Reading tools are limited to public pages without forms or embedded content.")
        if (kind !== "region") {
          const passage = kind === "reader" ? data.text : text
          if (!passage) return notify("No readable text on this page.")
          window.webContents.focus()
          send({ kind, tab, url, text: passage, title: data.title, truncated: data.truncated })
          return
        }
        const box = bounds()
        if (!box) return
        const same = () => current() && ["x", "y", "width", "height"].every((key) => bounds()?.[key] === box[key])
        const rect = await chooseRegion(window, box, world, same)
        if (!rect || !same()) return
        const result = await copyRegion(
          contents,
          rect,
          box,
          async () => same() && typeof (await scan())?.title === "string" && same(),
        )
        if (result) return notify("Screenshot copied to clipboard.")
        notify("The page changed. No screenshot copied.")
      } catch {
        notify("Reading tools are unavailable on this page.")
      } finally {
        contents.removeListener("did-start-navigation", cancel)
        pending.delete(window)
      }
    },
  })
  return [
    action("Reader view", "reader"),
    ...(text ? [action("Compare selection", "compare")] : []),
    action("Copy screenshot region…", "region"),
  ]
}
