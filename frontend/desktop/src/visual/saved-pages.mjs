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

// Keep even twenty multilingual excerpts inside the encrypted file size limit.
export function validExcerpt(text) {
  return typeof text === "string" && text.length > 0 && text.length <= 400 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text)
}

export function savedPages(directory, encryption) {
  // Keep old conversation files readable. Other scopes have separate filenames
  // and verify their scope again inside the encrypted envelope.
  function collection(scope, valid) {
    const memory = new Map()
    const unreadable = new Set()
    const file = (id) => path.join(directory, PREFIX + scope + createHash("sha256").update(id).digest("hex"))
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
          if ((data.scope ?? "") !== scope || data.sessionID !== id || !Array.isArray(data.links))
            throw new Error("Invalid saved pages")
          for (const item of data.links.slice(0, LIMIT)) {
            if (valid(item) && !links.some((other) => (other.url ?? other) === (item.url ?? item))) links.push(item)
          }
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

    function write(id, links) {
      list(id)
      if (unreadable.has(id)) throw new Error("Saved pages could not be unlocked. Check your system keyring.")
      if (links.length > LIMIT || !links.every(valid)) throw new Error("Invalid saved pages")
      if (encryption) {
        if (!links.length) return forget(id)
        const bytes = encryption.encryptString(JSON.stringify({ scope, sessionID: id, links }))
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
      write,
      forget,
      locked: (id) => unreadable.has(id),
      reset() {
        memory.clear()
        unreadable.clear()
      },
    }
  }

  const chat = collection("", saveable)
  const tabs = collection("tabs-", saveable)
  const project = collection(
    "project-",
    (entry) =>
      saveable(entry?.url) &&
      typeof entry.group === "string" &&
      entry.group.length <= 36 &&
      !/[\p{Cc}\p{Cf}]/u.test(entry.group) &&
      (entry.excerpt === undefined
        ? Object.keys(entry).length === 2
        : validExcerpt(entry.excerpt) && Object.keys(entry).length === 3),
  )

  function change(id, url, save) {
    const previous = chat.list(id)
    if (!saveable(url)) throw new Error("Only regular HTTPS pages without sign-in details or parameters can be saved.")
    if (previous.includes(url) === save) return
    if (save && previous.length >= LIMIT) throw new Error("Remove a saved page first. Each conversation holds 20.")
    chat.write(id, save ? [url, ...previous] : previous.filter((entry) => entry !== url))
  }

  return {
    list: chat.list,
    change,
    tabs,
    project,
    forget(id) {
      chat.forget(id)
      tabs.forget(id)
    },
    persistent: Boolean(encryption),
    locked: chat.locked,
    clear() {
      for (const store of [chat, tabs, project]) store.reset()
      for (const name of fs.readdirSync(directory)) {
        if (name.startsWith(PREFIX)) fs.rmSync(path.join(directory, name), { force: true })
      }
    },
  }
}
