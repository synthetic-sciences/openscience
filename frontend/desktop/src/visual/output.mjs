// What the visual engine writes: recordings and the pane's exports (always new
// files, beside the visual in its exports/ folder), figure files, and the
// offline copy of a visual. Every file is created exclusively (never over an
// existing one) in a folder checked by its descriptor, like files.mjs serves.
// No "electron" import: the recorder is passed in, so this is tested from bun.
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fdPath, regularName } from "./descriptor.mjs"
import { LIB_PREFIX, openWithin } from "./files.mjs"
import { webmLastTimestamp, withWebmDuration } from "./webm.mjs"

export const RECORD_MAX_S = 60
export const RECORD_GRACE_MS = 15_000
export const OFFLINE_LIMIT = 50 * 1024 * 1024
export const FIGURE_FORMATS = ["pdf", "svg", "png"]
/** A figure name as the backend's tool allows it, written exactly as given. */
export const FIGURE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
/** Page-made output (an SVG, a page's own raster) is refused above this many characters. */
export const OUTPUT_LIMIT = 50 * 1024 * 1024
const MAX_SUFFIX = 99
const PANE_RECORD_S = 10
const MB = 1024 * 1024

const within = (parent, child) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
const hidden = (relative) => relative.split(path.sep).some((segment) => segment.startsWith("."))

const code = (error) => (error && typeof error === "object" && "code" in error ? error.code : undefined)

/** Lowercase letters, digits and single dashes, at most 64 characters. */
function slug(text) {
  return String(text)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "")
}

/** An export's name: the visual's folder for an index.html, else the file's name. */
export function exportStem(file) {
  const name = path.basename(file).replace(/\.html?$/i, "")
  const base = /^index$/i.test(name) ? path.basename(path.dirname(file)) : name
  return slug(base) || "visual"
}

/** The figure's name, checked: it is written exactly as given, so it stays within `figures/<name>.*`. */
export function checkFigureName(name) {
  if (typeof name !== "string" || !FIGURE_NAME.test(name))
    throw new Error(
      "The figure name must be lowercase letters, digits and dashes (at most 64), starting with a letter or digit",
    )
  return name
}

/** @param {unknown[]} formats */
export function checkFormats(formats) {
  if (!Array.isArray(formats) || formats.length === 0) throw new Error("figure needs `formats`: pdf, svg or png")
  for (const format of formats) {
    if (String(format).toLowerCase().startsWith("tif"))
      throw new Error("TIFF is not produced: write a PNG and convert it in Python if a journal needs TIFF")
    if (!FIGURE_FORMATS.includes(format)) throw new Error(`Unknown figure format ${format}: use pdf, svg or png`)
  }
  return [...new Set(formats)]
}

/** The files a figure writes: `figures/<name>.<ext>` and `figures/<name>.state.json`, the name as given. */
export function figureTargets(projectDir, name, formats) {
  checkFigureName(name)
  const dir = path.join(projectDir, "figures")
  return [...checkFormats(formats).map((ext) => path.join(dir, `${name}.${ext}`)), path.join(dir, `${name}.state.json`)]
}

async function checkedDir(dirFd, expected, what) {
  const actual = await fdPath(dirFd).catch(() => undefined)
  if (actual !== expected) throw new Error(`The ${what} is a link or lies outside the project; nothing was written`)
}

/** Opens a folder without following a link, and checks it is the one named. */
async function openDir(dir, what) {
  // Node cannot open a Windows directory like a file. Check the canonical
  // parent here, then verify each created file handle before any write.
  if (process.platform === "win32") {
    if (!/^[a-z]:\\/i.test(dir) || !(await fs.lstat(dir)).isDirectory() || (await fs.realpath(dir)) !== dir)
      throw new Error(`The ${what} is a link or lies outside the project; nothing was written`)
    return
  }
  let handle
  try {
    handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (error) {
    if (code(error) === "ELOOP" || code(error) === "ENOTDIR")
      throw new Error(`The ${what} is a link or lies outside the project; nothing was written`)
    throw new Error(`The ${what} does not exist: ${dir}`)
  }
  try {
    await checkedDir(handle, dir, what)
  } finally {
    await handle.close().catch(() => {})
  }
}

const NAME_PARTS = (parts) => {
  for (const part of parts) {
    if (
      typeof part !== "string" ||
      !part ||
      (process.platform === "win32" && !regularName(part)) ||
      part.startsWith(".") ||
      /[/\\\0]/.test(part)
    )
      throw new Error(`Not a file name: ${part}`)
  }
}

/**
 * The output folder `dir` under `root`, its last segment made when missing:
 * its real path, checked by its descriptor (no link, not outside, not hidden).
 *
 * Node has no openat() or RESOLVE_BENEATH, so a parent swapped for a link
 * between the check and the mkdir (or a file's open) can make an empty folder
 * or file appear outside the project for a moment. The descriptor checks after
 * each creation catch it: such a file is removed through its own descriptor
 * path (see removeOwn) and such a folder, still empty, is removed too.
 */
export async function outputDir(dir, root) {
  const relative = path.relative(path.resolve(root), path.resolve(dir))
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("The output folder lies outside the project; nothing was written")
  if (hidden(relative)) throw new Error("The output folder is in or under a hidden (dot) folder; nothing was written")
  let realRoot
  try {
    realRoot = await fs.realpath(root)
  } catch {
    throw new Error("The project folder does not exist")
  }
  const target = path.join(realRoot, relative)
  if (process.platform === "win32") NAME_PARTS(relative.split(path.sep))
  const what = `${path.basename(target)} folder`
  // The parent first, so the folder is never made through a link out of the project.
  await openDir(path.dirname(target), `folder of ${path.basename(target)}`)
  let made = false
  await fs.mkdir(target).then(
    () => (made = true),
    (error) => {
      if (code(error) !== "EEXIST") throw new Error(`Could not make the ${what}: ${error.message}`)
    },
  )
  try {
    await openDir(target, what)
  } catch (error) {
    if (made)
      await fs
        .realpath(target)
        .then(
          (real) => fs.rmdir(real),
          () => undefined,
        )
        .catch(() => undefined)
    throw error
  }
  return { target, what }
}

const CREATE = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

/**
 * Creates `<stem>.<ext>` for every ext, exclusively, in the checked folder
 * `target` (named `dir`); rejects with code EEXIST when one exists, having
 * created nothing that stays.
 * @returns {Promise<{ ext: string, path: string, handle: import("node:fs/promises").FileHandle }[]>}
 */
async function createSet(target, dir, what, stem, exts) {
  /** @type {{ ext: string, path: string, handle: import("node:fs/promises").FileHandle }[]} */
  const files = []
  try {
    for (const ext of exts) {
      if (process.platform === "win32") NAME_PARTS([stem, ext])
      const file = path.join(target, `${stem}.${ext}`)
      files.push({ ext, path: path.join(dir, `${stem}.${ext}`), handle: await fs.open(file, CREATE, 0o644) })
    }
  } catch (error) {
    await discard(files)
    throw error
  }
  // The folder could have been swapped for a link meanwhile: each file must be where it was asked for.
  for (const file of files) {
    const actual = await fdPath(file.handle).catch(() => undefined)
    if (actual !== path.join(target, path.basename(file.path))) {
      await discard(files)
      throw new Error(`The ${what} is a link or lies outside the project; nothing was written`)
    }
  }
  return files
}

/**
 * Creates `<base>.<ext>` for every ext in `dir` (a folder under `root`, its last
 * segment made when missing), all with the same stem: `<base>`, else
 * `<base>-2` … `<base>-99`, whichever is free for all of them. Exclusive
 * creates: an existing file is never written. A folder reached through a link,
 * outside the root or hidden is refused, by the real path of its descriptor.
 * @param {string} dir @param {string} base @param {string[]} exts @param {string} [root]
 * @returns {Promise<{ stem: string, files: { ext: string, path: string, handle: import("node:fs/promises").FileHandle }[] }>}
 */
export async function newFiles(dir, base, exts, root = path.dirname(dir)) {
  NAME_PARTS([base, ...exts])
  const { target, what } = await outputDir(dir, root)
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const stem = n === 1 ? base : `${base}-${n}`
    try {
      return { stem, files: await createSet(target, dir, what, stem, exts) }
    } catch (error) {
      if (code(error) !== "EEXIST") throw error
    }
  }
  throw new Error(`${base} already has 99 numbered copies in ${dir}; nothing was written`)
}

/**
 * Closes a file this module created and removes it by the path its own
 * descriptor resolves to, never by name: the folder may have been swapped for
 * a link since, and the name would then point at someone else's file.
 *
 * Without unlinkat() on a descriptor, the path is read and then unlinked: a
 * swap between the two can leave our empty or partial file in place (residue,
 * like outputDir's), or remove whatever was renamed onto that exact path in
 * that instant. The window is a few microseconds and needs the swap to land
 * a file at the very path our descriptor names.
 */
async function removeOwn(handle) {
  const actual = await fdPath(handle).catch(() => undefined)
  await handle.close().catch(() => {})
  if (actual && !actual.endsWith(" (deleted)")) await fs.unlink(actual).catch(() => {})
}

/** Closes and removes files this module created (never anything else). */
async function discard(files) {
  for (const file of files) await removeOwn(file.handle)
}

/**
 * Creates `<base>.<ext>` in `dir`, or `<base>-2.<ext>` … when it exists; see newFiles.
 * @returns {Promise<import("node:fs/promises").FileHandle & { path: string }>}
 */
export async function newFile(dir, base, ext, root = path.dirname(dir)) {
  const { files } = await newFiles(dir, base, [ext], root)
  return Object.assign(files[0].handle, { path: files[0].path })
}

export { webmDuration, webmLastTimestamp, withWebmDuration } from "./webm.mjs"

/** Width and height from a PNG's header, or undefined when it is not a PNG. */
export function pngSize(buf) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (buf.length < 24 || signature.some((byte, i) => buf[i] !== byte) || buf.toString("latin1", 12, 16) !== "IHDR")
    return undefined
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

// ---------------------------------------------------------------- offline copy

const TYPES = {
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".wasm": "application/wasm",
  ".pdb": "chemical/x-pdb",
  ".cif": "chemical/x-cif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
}

/**
 * Runs first in the offline copy: fetch and XMLHttpRequest of a file that was
 * beside the visual are answered from the copy inlined in the page. Its source
 * is embedded, so it must be self-contained.
 * @param {any} window @param {Record<string, { type: string, data: string }>} files
 */
export function installOfflineShim(window, files) {
  const base = () => new URL(".", window.location.href).href
  const find = (input) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url
    if (typeof raw !== "string") return undefined
    let href
    try {
      href = new URL(raw, window.location.href).href
    } catch {
      return undefined
    }
    const dir = base()
    if (!href.startsWith(dir)) return undefined
    let key
    try {
      key = decodeURIComponent(href.slice(dir.length).split(/[?#]/)[0])
    } catch {
      return undefined
    }
    return Object.prototype.hasOwnProperty.call(files, key) ? files[key] : undefined
  }
  const bytes = (data) => {
    const text = atob(data)
    const out = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
    return out
  }
  const fetch = window.fetch
  window.fetch = function (input, init) {
    const file = find(input)
    if (file)
      return Promise.resolve(new Response(bytes(file.data), { status: 200, headers: { "content-type": file.type } }))
    return fetch.call(this, input, init)
  }
  const XHR = window.XMLHttpRequest
  if (XHR && XHR.prototype && XHR.prototype.open) {
    const open = XHR.prototype.open
    XHR.prototype.open = function (method, url, ...rest) {
      const file = find(url)
      return open.call(this, method, file ? `data:${file.type};base64,${file.data}` : url, ...rest)
    }
  }
}

/** JSON or code inside a <script> or <style> element: no closing tag can end it early. */
const scriptSafe = (text) => text.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--")
const styleSafe = (text) => text.replace(/<\/(style)/gi, "<\\/$1")

/** A relative URL of the page, as a path under its folder, or undefined. */
function localPath(url) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/") || url.startsWith("#")) return undefined
  const clean = url.split(/[?#]/)[0]
  let decoded
  try {
    decoded = decodeURIComponent(clean)
  } catch {
    return undefined
  }
  const normal = path.posix.normalize(decoded)
  if (normal.startsWith("..") || normal === ".") return undefined
  return normal
}

const libPath = (url) => (url.startsWith(LIB_PREFIX) ? url.slice(LIB_PREFIX.length).split(/[?#]/)[0] : undefined)

/**
 * A file under `base`, read through its own open handle and never more than
 * `max` bytes: its size is the handle's, so a file swapped or grown after a
 * check cannot make the copy larger. Undefined when it is larger than `max`.
 */
async function readWithin(base, relative, max = Infinity) {
  const handle = await openWithin(base, relative)
  try {
    const { size } = await handle.stat()
    if (size > max) return undefined
    const buffer = Buffer.alloc(size)
    let at = 0
    while (at < size) {
      const { bytesRead } = await handle.read(buffer, at, size - at, at)
      if (!bytesRead) break
      at += bytesRead
    }
    return buffer.subarray(0, at)
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Every regular file under `dir`, but no hidden or linked entry and not the visual's own exports. */
async function walk(dir, relative = "") {
  /** @type {string[]} */
  const out = []
  for (const entry of await fs.readdir(path.join(dir, relative), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue
    const child = relative ? `${relative}/${entry.name}` : entry.name
    if (!relative && entry.name === "exports") continue
    if (entry.isDirectory()) out.push(...(await walk(dir, child)))
    else if (entry.isFile()) out.push(child)
  }
  return out
}

/**
 * One self-contained HTML file for the visual `file`: the vendored libraries it
 * loads from /_openscience/lib/ and its own scripts and styles inlined, and every
 * file beside it inlined into a shim that answers fetch and XMLHttpRequest.
 * Refused above `limit` bytes.
 * @param {{ file: string, libDir: string, limit?: number }} options
 */
export async function collectOffline({ file, libDir, limit = OFFLINE_LIMIT }) {
  const dir = await fs.realpath(path.dirname(file))
  const page = path.basename(file)
  const tooLarge = () =>
    new Error(
      `The offline copy would be larger than ${Math.round(limit / MB)} MB; remove large files beside the visual`,
    )
  let total = 0
  const add = (bytes) => {
    total += bytes
    if (total > limit) throw tooLarge()
  }
  const left = () => limit - total
  const pageBytes = await readWithin(dir, page, left())
  if (!pageBytes) throw tooLarge()
  const original = pageBytes.toString("utf8")
  add(pageBytes.length)

  /** @type {Map<string, string>} */
  const libs = new Map()
  const lib = async (relative) => {
    if (!libs.has(relative)) {
      let bytes
      try {
        const real = await fs.realpath(libDir)
        bytes = await readWithin(real, relative, left())
      } catch {
        throw new Error(
          `The offline copy needs the library ${LIB_PREFIX}${relative}, which is not installed in this app`,
        )
      }
      if (!bytes) throw tooLarge()
      add(bytes.length)
      libs.set(relative, bytes.toString("utf8"))
    }
    return libs.get(relative)
  }
  /** @type {Record<string, { type: string, data: string }>} */
  const files = {}
  const texts = new Map()
  for (const relative of await walk(dir)) {
    if (relative === page) continue
    // Inlined as base64: 4 characters for every 3 bytes.
    const bytes = await readWithin(dir, relative, Math.floor(Math.max(0, left()) / 4) * 3)
    if (!bytes) throw tooLarge()
    add(Math.ceil(bytes.length / 3) * 4)
    const type = TYPES[path.extname(relative).toLowerCase()] ?? "application/octet-stream"
    files[relative] = { type, data: bytes.toString("base64") }
    texts.set(relative, bytes)
  }
  const local = (url) => {
    const relative = localPath(url)
    return relative === undefined ? undefined : texts.get(relative)?.toString("utf8")
  }

  // One pass over the page as written, so code already inlined is never scanned for tags.
  const tags = /<script\b([^>]*?)\bsrc\s*=\s*(["'])([^"']*)\2([^>]*)>\s*<\/script\s*>|<link\b[^>]*>/gi
  const head = /<head\b[^>]*>/i.exec(original)
  const headEnd = head ? head.index + head[0].length : 0
  const shim = `<script>(${installOfflineShim})(window, ${scriptSafe(JSON.stringify(files))})</script>`
  /** @type {string[]} */
  const parts = []
  let at = 0
  let shimmed = false
  const emit = (end) => {
    if (!shimmed && headEnd <= end) {
      if (headEnd >= at) {
        parts.push(original.slice(at, headEnd))
        at = headEnd
      }
      parts.push(shim)
      shimmed = true
    }
    parts.push(original.slice(at, end))
    at = end
  }
  for (const match of original.matchAll(tags)) {
    emit(match.index)
    const tag = match[0]
    let replacement = tag
    if (match[3] !== undefined) {
      const url = match[3]
      const relative = libPath(url)
      const code = relative !== undefined ? await lib(relative) : local(url)
      if (code !== undefined) replacement = `<script${match[1]}${match[4]}>${scriptSafe(code)}</script>`
    } else {
      const href = /\bhref\s*=\s*(["'])([^"']*)\1/i.exec(tag)?.[2]
      if (href && /\brel\s*=\s*(["'])?stylesheet\1?/i.test(tag)) {
        const relative = libPath(href)
        const css = relative !== undefined ? await lib(relative) : local(href)
        if (css !== undefined) replacement = `<style>${styleSafe(css)}</style>`
      }
    }
    parts.push(replacement)
    at = match.index + tag.length
  }
  emit(original.length)
  const html = parts.join("")
  if (Buffer.byteLength(html) > limit) throw tooLarge()
  return html
}

// ---------------------------------------------------------------- record and pane exports

const projectRelative = (directory, file) => path.relative(directory, file).split(path.sep).join("/")

/**
 * Films the conversation's page for `seconds` into `<visual folder>/exports/`.
 * @param {any} page the executor's page driver (see cdp.mjs) @param {number} seconds
 * `framesMs` is the last frame's timestamp: a page that stopped painting (its
 * window out of sight, say) leaves a file that plays its last frame after it.
 * @returns {Promise<{ path: string, seconds: number, size: number, framesMs?: number }>}
 */
async function film(page, seconds) {
  if (!page.recorder) throw new Error("Recording is not available in this app")
  if (typeof seconds !== "number" || !(seconds > 0) || seconds > RECORD_MAX_S)
    throw new Error(`record needs \`duration\` in seconds, more than 0 and at most ${RECORD_MAX_S}`)
  const file = page.file()
  page.ctx.deadline(seconds * 1000 + RECORD_GRACE_MS)
  return page.rendering(async (view) => {
    const handle = await newFile(path.join(path.dirname(file), "exports"), exportStem(file), "webm", page.directory)
    const controller = new AbortController()
    let size = 0
    let written = Promise.resolve()
    let kept = false
    try {
      const sink = (chunk) => {
        size += chunk.length
        written = written.then(() => handle.write(chunk).then(() => undefined))
        return written
      }
      const { elapsedMs } = await page.ctx.race(
        page.recorder.record(view, { durationMs: Math.round(seconds * 1000), signal: controller.signal }, sink),
      )
      await written
      // Players need the Duration Chromium leaves out.
      const recorded = await readAll(handle, size)
      const fixed = withWebmDuration(recorded, elapsedMs)
      if (fixed !== recorded) {
        await handle.write(fixed, 0, fixed.length, 0)
        size = fixed.length
      }
      // Stopped meanwhile (a take-over, or out of time): what the caller is told matches the disk.
      if (page.ctx.stopped) throw new Error("cancelled")
      // Read before the file is kept: a truncated recording the parser cannot
      // walk reports no frame time rather than failing a command whose file stays.
      const framesMs = (() => {
        try {
          return webmLastTimestamp(recorded)
        } catch {
          return undefined
        }
      })()
      kept = true
      return {
        path: handle.path,
        seconds: Math.round(elapsedMs / 100) / 10,
        size,
        framesMs,
      }
    } finally {
      if (!kept) controller.abort()
      await written.catch(() => {})
      if (kept) await handle.close().catch(() => {})
      else await removeOwn(handle)
    }
  })
}

async function readAll(handle, size) {
  const buffer = Buffer.alloc(size)
  let at = 0
  while (at < size) {
    const { bytesRead } = await handle.read(buffer, at, size - at, at)
    if (!bytesRead) break
    at += bytesRead
  }
  return buffer.subarray(0, at)
}

/**
 * The agent's `record`: the path (project-relative), the duration and the size
 * in bytes. The duration is what the frames cover: when they stop more than 10%
 * short of the time filmed, the agent is told so, not the time filmed.
 */
export async function recordVisual(page, command) {
  await page.open()
  const { path: written, seconds, size, framesMs } = await film(page, command.args.duration)
  const result = { path: projectRelative(page.directory, written), duration: seconds, size }
  if (framesMs !== undefined && framesMs < seconds * 1000 * 0.9) {
    const covered = Math.round(framesMs / 100) / 10
    return {
      result: {
        ...result,
        duration: covered,
        note: `The page's frames stopped at ${covered} s of the ${seconds} s filmed: after that the video holds its last frame. The page stopped painting meanwhile (its window out of sight, or nothing on it moved).`,
      },
    }
  }
  return { result }
}

/**
 * The SVG serialised from the page's figure, run in the isolated world: the svg
 * the page names with data-visual-figure, else the largest visible top-level
 * svg of at least 64 x 64 CSS px. Off-page helpers (Plotly's text measurer),
 * hidden svgs and toolbar icons are never taken for the figure.
 */
export const SVG_EXPRESSION = `(() => {
  const named = document.querySelector("svg[data-visual-figure]")
  const width = Math.max(window.innerWidth, (document.documentElement && document.documentElement.scrollWidth) || 0)
  const height = Math.max(window.innerHeight, (document.documentElement && document.documentElement.scrollHeight) || 0)
  const visible = (s) => {
    if (s.parentElement && s.parentElement.closest && s.parentElement.closest("svg")) return false
    const r = s.getBoundingClientRect()
    const x = r.x + (window.scrollX || 0)
    const y = r.y + (window.scrollY || 0)
    if (!(r.width >= 64 && r.height >= 64 && x + r.width > 0 && y + r.height > 0 && x < width && y < height)) return false
    const style = window.getComputedStyle(s)
    return style.display !== "none" && style.visibility !== "hidden"
  }
  const shown = Array.from(document.querySelectorAll("svg")).filter(visible)
  const area = (s) => { const r = s.getBoundingClientRect(); return r.width * r.height }
  const main = named || (shown.length ? shown.reduce((a, b) => (area(b) > area(a) ? b : a)) : null)
  if (!main) return null
  const text = new window.XMLSerializer().serializeToString(main)
  return text.length > ${OUTPUT_LIMIT} ? { tooLarge: text.length } : text
})()`
export const NO_SVG = "This visual has no SVG element to export"

/** What SVG_EXPRESSION returned, as SVG text; throws the reason there is none. */
export function svgText(value) {
  if (typeof value === "string" && value.length <= OUTPUT_LIMIT) return value
  if ((value && typeof value === "object" && "tooLarge" in value) || typeof value === "string")
    throw new Error(`The SVG is larger than ${OUTPUT_LIMIT / MB} MB`)
  throw new Error(NO_SVG)
}

/** The pane's Export menu: png, svg, webm or offline, written beside the visual; the absolute path. */
export async function exportVisual(page, command) {
  const kind = command.args.kind
  if (!["png", "svg", "webm", "offline"].includes(kind)) throw new Error(`Unknown export: ${kind}`)
  await page.open()
  const file = page.file()
  const dir = path.join(path.dirname(file), "exports")
  const stem = exportStem(file)
  const save = async (ext, data) => {
    if (page.ctx.stopped) throw new Error("cancelled")
    const handle = await newFile(dir, stem, ext, page.directory)
    try {
      await handle.writeFile(data)
      if (page.ctx.stopped) throw new Error("cancelled")
    } catch (error) {
      await removeOwn(handle)
      throw error
    }
    await handle.close()
    return { result: { path: handle.path } }
  }
  if (kind === "png") {
    const { data } = await page.rendering(() => page.call("Page.captureScreenshot", { format: "png" }))
    return save("png", Buffer.from(data, "base64"))
  }
  if (kind === "svg") {
    return save("svg", svgText(await page.rendering(() => page.isolated(SVG_EXPRESSION))))
  }
  if (kind === "webm") {
    const seconds = command.args.duration ?? PANE_RECORD_S
    return { result: { path: (await film(page, seconds)).path } }
  }
  return save("html", await collectOffline({ file, libDir: page.libDir }))
}

/** Refuses a figure name that already has a file in `figures/` (any extension): figures are never overwritten or renumbered. */
async function figureFree(figuresDir, name) {
  const taken = (await fs.readdir(figuresDir).catch(() => [])).filter((entry) => entry.startsWith(`${name}.`)).sort()
  if (taken.length) throw new Error(`figures/${taken[0]} already exists; choose another name for the figure`)
}

/** Before rendering: the name is valid and free. */
export async function checkFigureFree(directory, name) {
  checkFigureName(name)
  await figureFree(path.join(directory, "figures"), name)
}

/**
 * Writes a figure's files, `figures/<name>.<ext>` and `figures/<name>.state.json`,
 * the name exactly as given; refused, writing nothing, when the name is taken.
 * Removed again, as cancelled, when `stopped()` says the command ended meanwhile.
 * @param {string} directory the project folder @param {string} name
 * @param {{ ext: string, data: Buffer | string }[]} outputs @param {object} state the state file's content
 * @param {{ stopped?: () => boolean }} [options]
 */
export async function writeFigure(directory, name, outputs, state, { stopped = () => false } = {}) {
  const dir = path.join(directory, "figures")
  figureTargets(
    directory,
    name,
    outputs.map((o) => o.ext),
  )
  const exts = [...outputs.map((o) => o.ext), "state.json"]
  const { target, what } = await outputDir(dir, directory)
  await figureFree(target, name)
  let files
  try {
    files = await createSet(target, dir, what, name, exts)
  } catch (error) {
    if (code(error) === "EEXIST") await figureFree(target, name)
    throw error
  }
  try {
    for (const [i, output] of outputs.entries()) await files[i].handle.writeFile(output.data)
    await files.at(-1).handle.writeFile(JSON.stringify(state, null, 2) + "\n")
    if (stopped()) throw new Error("cancelled")
  } catch (error) {
    await discard(files)
    throw error
  }
  for (const file of files) await file.handle.close()
  return { paths: files.map((f) => projectRelative(directory, f.path)) }
}
