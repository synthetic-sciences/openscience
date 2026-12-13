// User-selected links live only in the desktop profile. They never become
// prompt context, browser history, or an instruction to navigate on startup.
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { refusedURL } from "./web-policy.mjs"

const LIMIT = 20
const PREFIX = "saved-pages-"
const sensitive =
  /(?:^|[./_-])(auth|oauth2?|sso|saml|signin|sign-in|login|logout|account[s]?|activate|callback|confirm|verify|reset|password|token|session|invite|magic|authorize|redirect|recover|challenge)(?:[./_-]|$)/i

export function saveable(url) {
  if (typeof url !== "string" || url.length > 1024 || !URL.canParse(url) || refusedURL(url)) return false
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return false
  // Don't silently rewrite a signed link into a different address. Skip
  // encoded paths and opaque tokens, even when the apparent host is public.
  return (
    parsed.href === url &&
    !/[?#%@=;]/.test(url) &&
    !sensitive.test(parsed.hostname + parsed.pathname) &&
    !/[a-zA-Z0-9_-]{40,}/.test(parsed.pathname)
  )
}

export function savedPages(directory, encryption) {
  const memory = new Map()
  const unreadable = new Set()
  const file = (id) => path.join(directory, PREFIX + createHash("sha256").update(id).digest("hex"))
  function list(id) {
    if (memory.has(id)) return memory.get(id)
    const links = []
    if (encryption) {
      let fd
      try {
        fd = fs.openSync(file(id), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        const stat = fs.fstatSync(fd)
        if (!stat.isFile() || stat.size > 65536) throw new Error("Invalid saved pages")
        const data = JSON.parse(encryption.decryptString(fs.readFileSync(fd)))
        if (data.sessionID !== id || !Array.isArray(data.links)) throw new Error("Invalid saved pages")
        for (const url of data.links.slice(0, LIMIT)) if (saveable(url) && !links.includes(url)) links.push(url)
      } catch (error) {
        if (error.code !== "ENOENT") unreadable.add(id)
      } finally {
        if (fd !== undefined) fs.closeSync(fd)
      }
    }
    memory.set(id, links)
    return links
  }

  function forget(id) {
    fs.rmSync(file(id), { force: true })
    unreadable.delete(id)
    memory.delete(id)
  }

  function change(id, url, save) {
    const previous = list(id)
    if (unreadable.has(id)) throw new Error("Saved pages could not be unlocked. Check your system keyring.")
    if (!saveable(url)) throw new Error("Only regular HTTPS pages without sign-in details or parameters can be saved.")
    if (previous.includes(url) === save) return
    if (save && previous.length >= LIMIT) throw new Error("Remove a saved page first. Each conversation holds 20.")
    const links = save ? [url, ...previous] : previous.filter((entry) => entry !== url)
    if (encryption) {
      if (!links.length) return forget(id)
      const bytes = encryption.encryptString(JSON.stringify({ sessionID: id, links }))
      const tmp = file(id) + "." + randomUUID()
      try {
        fs.writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 })
        fs.renameSync(tmp, file(id))
      } finally {
        fs.rmSync(tmp, { force: true })
      }
    }
    memory.set(id, links)
  }
  return {
    list,
    change,
    forget,
    persistent: Boolean(encryption),
    locked: (id) => unreadable.has(id),
    clear() {
      memory.clear()
      unreadable.clear()
      for (const name of fs.readdirSync(directory)) {
        if (name.startsWith(PREFIX)) fs.rmSync(path.join(directory, name), { force: true })
      }
    },
  }
}
