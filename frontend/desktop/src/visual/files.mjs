// Serves agent-written pages to the isolated visual session. This is the
// security boundary: every open is checked against the real path of the
// descriptor, so symlinks (static or swapped mid-flight) cannot leave a root.
// No "electron" import: the module is tested from bun.
import { randomBytes } from "node:crypto"
import { constants, realpathSync, statSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { fdPath, regularName } from "./descriptor.mjs"

export const VISUAL_SCHEME = "openscience-visual"
export const VISUAL_CSP = "default-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; connect-src 'self'"
export const LIB_PREFIX = "/_openscience/lib/"
/** Only the page's own origin: no host is looked up or connected to for it. */
export const CONNECTION_ALLOWLIST = "(response-origin)"

/**
 * Where a bundled folder can be opened with plain file descriptors. Inside a
 * packaged app the code sits in app.asar, which only Electron's patched fs can
 * read; the folder is unpacked beside it (asarUnpack), so point there.
 * @param {string} dir
 */
export function unpackedPath(dir) {
  return dir.replace(/([\\/])app\.asar(?=[\\/])/, "$1app.asar.unpacked")
}

export class VisualFileRefused extends Error {
  constructor(reason) {
    super(reason)
    this.name = "VisualFileRefused"
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".pdb": "chemical/x-pdb",
  ".cif": "chemical/x-cif",
  ".bcif": "application/octet-stream",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
}

function within(parent, child) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
}

export function createRoots() {
  const byId = new Map()
  return {
    register(dir) {
      const real = realpathSync(dir)
      if (!statSync(real).isDirectory()) throw new Error("A visual root must be a folder")
      for (const [id, existing] of byId) if (existing === real) return id
      const id = randomBytes(16).toString("hex")
      byId.set(id, real)
      return id
    },
    resolve: (id) => byId.get(id),
    revoke(id) {
      byId.delete(id)
    },
    revokeUnder(projectDir) {
      let base = projectDir
      try {
        base = realpathSync(projectDir)
      } catch {}
      for (const [id, real] of byId) if (within(base, real) || within(projectDir, real)) byId.delete(id)
    },
  }
}

function real(p) {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

export function assertVisualRoot(dir, home) {
  const resolved = real(dir)
  const isRoot = path.parse(resolved).root === resolved
  if (isRoot || resolved === real(home)) {
    throw new Error("A visual cannot be opened from the home folder or a filesystem root")
  }
}

export async function openWithin(rootReal, relative) {
  if (process.platform === "win32" && !/^[a-z]:\\/i.test(rootReal)) throw new VisualFileRefused("local drives only")
  const segments = relative.split("/")
  for (const seg of segments) {
    if (
      (process.platform === "win32" && !regularName(seg)) ||
      seg === "" ||
      seg.startsWith(".") ||
      seg.includes("\\") ||
      seg.includes("\0")
    ) {
      throw new VisualFileRefused("refused path")
    }
  }
  let handle
  try {
    // O_NONBLOCK | O_NOCTTY: a FIFO or device must not block the open (it would
    // pin a libuv thread); isFile() below then refuses it. Node has no openat2
    // RESOLVE_BENEATH, so a parent-folder symlink is followed by this open before
    // the containment check; only O_NONBLOCK keeps that open from blocking.
    handle = await fs.open(
      path.join(rootReal, ...segments),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
    )
  } catch {
    throw new VisualFileRefused("cannot open")
  }
  try {
    const actual = await fdPath(handle)
    if (!within(rootReal, actual) || actual === rootReal) throw new VisualFileRefused("outside root")
    if (
      path
        .relative(rootReal, actual)
        .split(path.sep)
        .some((seg) => seg.startsWith("."))
    ) {
      throw new VisualFileRefused("hidden")
    }
    if (!(await handle.stat()).isFile()) throw new VisualFileRefused("not a file")
    return handle
  } catch (err) {
    await handle.close().catch(() => {})
    throw err instanceof VisualFileRefused ? err : new VisualFileRefused("cannot verify")
  }
}

export function visualURL(rootId, relative) {
  return `${VISUAL_SCHEME}://${rootId}/${relative.split("/").map(encodeURIComponent).join("/")}`
}

function headers(extra) {
  return {
    "content-security-policy": VISUAL_CSP,
    "x-content-type-options": "nosniff",
    // Asks Blink not to prefetch DNS for the page (anchors). It does not stop <link rel=dns-prefetch>.
    "x-dns-prefetch-control": "off",
    // What does: Chromium's Connection Allowlists (on by default since 152) make the
    // network service refuse every host lookup for the page and its subframes
    // (srcdoc, sandboxed, about:blank, its own files), so a <link rel=dns-prefetch>,
    // static or added by script, never reaches the resolver past the dead proxy.
    // Its own files are its origin's. Smoke [4] proves it under strace.
    "connection-allowlist": CONNECTION_ALLOWLIST,
    ...extra,
  }
}

const refuse = () => new Response(null, { status: 404, headers: headers() })

// Parsed by hand: the URL parser would fold "../" away and hide the attempt.
function parse(url) {
  const prefix = VISUAL_SCHEME + "://"
  if (!url.startsWith(prefix)) return
  let rest = url.slice(prefix.length)
  rest = rest.split(/[?#]/, 1)[0]
  const slash = rest.indexOf("/")
  if (slash < 0) return
  const id = rest.slice(0, slash)
  const raw = rest.slice(slash)
  let segments
  try {
    segments = raw
      .slice(1)
      .split("/")
      .map((s) => decodeURIComponent(s))
  } catch {
    return
  }
  if (segments.some((s) => s.includes("/") || s.includes("\\") || s.includes("\0"))) return
  return { id, raw, segments }
}

export async function serve(roots, libDir, url) {
  const parsed = parse(url)
  if (!parsed) return refuse()
  const root = roots.resolve(parsed.id)
  if (!root) return refuse()
  let base = root
  let segments = parsed.segments
  if (parsed.raw.startsWith(LIB_PREFIX)) {
    try {
      base = await fs.realpath(libDir)
    } catch {
      return refuse()
    }
    segments = parsed.segments.slice(LIB_PREFIX.split("/").length - 2)
  }
  let handle
  try {
    handle = await openWithin(base, segments.join("/"))
    const { size } = await handle.stat()
    const type = MIME[path.extname(segments.at(-1)).toLowerCase()] ?? "application/octet-stream"
    // The stream owns the handle from here and closes it on end, error or cancel.
    const body = Readable.toWeb(handle.createReadStream({ autoClose: true }))
    return new Response(body, {
      status: 200,
      headers: headers({ "content-type": type, "content-length": String(size) }),
    })
  } catch {
    await handle?.close().catch(() => {})
    return refuse()
  }
}
