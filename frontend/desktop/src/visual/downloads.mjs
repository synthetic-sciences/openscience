// Pure rules for files a website hands over: the name a download is saved
// under, whether it is a PDF, and the caps on size and count. No "electron"
// import: the module is tested from bun.

export const DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024
export const DOWNLOAD_MAX_COUNT = 50
const NAME_MAX = 120

// Extensions a desktop would run or install on a double click: kept visible,
// but defused with a trailing ".download".
const EXECUTABLE = new Set(
  [
    "exe msi bat cmd com scr ps1 sh bash run bin appimage desktop deb rpm jar apk app dmg pkg command lnk",
    // Windows script hosts and shell formats that run or change the system on open.
    "vbs vbe js jse wsf wsh hta reg msix msixbundle appx appxbundle url cpl msc inf scf pif psm1 ps1xml",
  ]
    .join(" ")
    .split(" "),
)

// Characters Windows refuses in a file name, and the device names it reserves.
const WINDOWS_RESERVED_CHARS = /[<>:"|?*]/g
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?=\.|$)/i

// A file named without an extension takes one from its type, for these only.
const MIME_EXT = {
  "application/pdf": "pdf",
  "application/json": "json",
  "application/zip": "zip",
  "application/gzip": "gz",
  "application/x-bibtex": "bib",
  "application/x-research-info-systems": "ris",
  "text/csv": "csv",
  "text/plain": "txt",
  "text/html": "html",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
}

// C0 and C1 controls, and the directional and invisible marks that can make a
// name read differently from what it is (U+202A–202E overrides and
// embeddings, U+2066–2069 isolates, U+200E/F marks, U+061C, zero widths).
const HIDDEN = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁦-⁩﻿]/g

function mimeType(mime) {
  return String(mime ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase()
}

/**
 * The name a site's file is saved under: its last path segment only, no
 * leading dots, no control or directional characters, at most 120 characters
 * with the extension, `download` when nothing is left; an executable
 * extension gets `.download` appended.
 * @param {string} name @param {string} [mime]
 * @returns {{ base: string, ext: string }}
 */
export function safeDownloadName(name, mime) {
  const segment = String(name ?? "")
    .replace(HIDDEN, "")
    .split(/[/\\]/)
    .pop()
    .replace(WINDOWS_RESERVED_CHARS, "_")
  const clean = segment
    .trim()
    .replace(/^\.+/, "")
    .replace(/[.\s]+$/, "")
  const dot = clean.lastIndexOf(".")
  let base = dot > 0 ? clean.slice(0, dot) : clean
  let ext = dot > 0 ? clean.slice(dot + 1) : ""
  if (!ext) ext = MIME_EXT[mimeType(mime)] ?? ""
  if (EXECUTABLE.has(ext.toLowerCase())) ext = `${ext}.download`
  // An extension too long to keep with any name is part of the name.
  if (ext.length > NAME_MAX / 2) {
    base = `${base}.${ext}`
    ext = ""
  }
  const room = ext ? NAME_MAX - ext.length - 1 : NAME_MAX
  base = base.slice(0, room).replace(/[.\s]+$/, "")
  if (!base) base = "download"
  // A reserved device name opens the device on Windows, whatever its extension.
  base = base
    .replace(WINDOWS_DEVICE, "$1_")
    .slice(0, room)
    .replace(/[.\s]+$/, "")
  return { base, ext }
}

/** Whether a download is a PDF, by its type or its name. */
export function isPDF(name, mime) {
  return mimeType(mime) === "application/pdf" || /\.pdf$/i.test(String(name ?? "").trim())
}

/**
 * The caps on what websites hand over: at most `maxBytes` per file, and at most
 * `maxCount` of the agent's downloads per conversation (`person: true` skips
 * the count). `take` spends one from the count when it answers "ok"; `check`
 * answers the same without spending.
 */
export function createDownloadBudget({ maxBytes = DOWNLOAD_MAX_BYTES, maxCount = DOWNLOAD_MAX_COUNT } = {}) {
  /** sessionID -> downloads taken */
  const counts = new Map()

  function check(sessionID, bytes, opts = {}) {
    if (typeof bytes === "number" && bytes > maxBytes) return "size"
    if (!opts.person && (counts.get(sessionID) ?? 0) >= maxCount) return "count"
    return "ok"
  }

  return {
    maxBytes,
    check,
    /** @param {string} sessionID @param {number} [bytes] @param {{ person?: boolean }} [opts] */
    take(sessionID, bytes, opts = {}) {
      const answer = check(sessionID, bytes, opts)
      if (answer === "ok" && !opts.person) counts.set(sessionID, (counts.get(sessionID) ?? 0) + 1)
      return answer
    },
    forget(sessionID) {
      counts.delete(sessionID)
    },
  }
}
