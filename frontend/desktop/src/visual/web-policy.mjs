// Pure rules for website tabs: which partition they live in, which URLs are
// refused outright, which addresses count as local, how a URL reduces to the
// site the backend's lists name, and the request policy the web session runs
// every request through. No "electron" import: the module is tested from bun.

import fs from "node:fs"
import path from "node:path"
import { partitionName } from "./web-profiles.mjs"

// The OSCrypt backends that encrypt cookies with a real keyring. Without one
// (basic_text, unknown) cookies would sit on disk in the clear, so the
// partition stays in memory and sign-ins end with the app.
const KEYRINGS = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"])

export function webPartition(backend, platform = process.platform, profile = "default") {
  const persistent =
    platform === "linux"
      ? KEYRINGS.has(backend)
      : (platform === "darwin" || platform === "win32") && backend === "native"
  const name = partitionName(profile)
  return persistent && profile !== "temporary"
    ? { partition: "persist:" + name, persistent: true }
    : { partition: name, persistent: false }
}

// The sidecar's command sandbox hides only folders that exist when it starts,
// so the web partition's folder, the download folder, the folder of upload
// snapshots and the folder of the sign-ins record are made, private, before
// the sidecar is spawned. Snapshots an earlier run left are removed. The record
// once sat beside them as web-signins.json, which no folder mask covered; a
// leftover is removed. A symbolic link at any of these names is removed, not
// followed: chmod and the writes that follow would otherwise land wherever it
// points. Anything else that is not a folder is refused, left as it is.
// Returns where the record lives.
export function prepareWebProfile(userData) {
  const existing = (file) => {
    try {
      return fs.lstatSync(file)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return undefined
      throw error
    }
  }
  for (const name of ["Partitions", "web-downloads", "web-uploads", "web-state"]) {
    const dir = path.join(userData, name)
    const stat = existing(dir)
    if (stat?.isSymbolicLink()) fs.unlinkSync(dir)
    else if (stat && !stat.isDirectory()) throw new Error(`${dir} is not a folder; the browser will not use it`)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  const uploads = path.join(userData, "web-uploads")
  for (const entry of fs.readdirSync(uploads)) fs.rmSync(path.join(uploads, entry), { recursive: true, force: true })
  const old = path.join(userData, "web-signins.json")
  const stat = existing(old)
  if (stat && !stat.isDirectory()) fs.unlinkSync(old)
  return { signIns: path.join(userData, "web-state", "signins.json") }
}

// --- Addresses ---------------------------------------------------------------

function ipv4(text) {
  const parts = text.split(".")
  if (parts.length !== 4) return
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return
    value = value * 256 + Number(part)
  }
  return value
}

// Eight 16-bit groups, or undefined. Accepts "::" compression and a dotted
// IPv4 tail; a zone ("%eth0") is ignored.
function ipv6(text) {
  const address = text.split("%")[0]
  if (!address.includes(":")) return
  const tail = address.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  let head = address
  let extra = []
  if (tail) {
    const v4 = ipv4(tail[2])
    if (v4 === undefined) return
    head = tail[1].endsWith("::") ? tail[1] : tail[1].slice(0, -1)
    extra = [Math.floor(v4 / 65536), v4 % 65536]
  }
  const halves = head.split("::")
  if (halves.length > 2) return
  const groups = (half) => (half === "" ? [] : half.split(":"))
  const left = groups(halves[0])
  const right = halves.length === 2 ? groups(halves[1]) : []
  const missing = 8 - extra.length - left.length - right.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return
  const out = []
  for (const group of [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right]) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return
    out.push(parseInt(group, 16))
  }
  return [...out, ...extra]
}

// The same non-public ranges as the backend's Network.addressPublic.
const V4_RANGES = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
].map(([network, prefix]) => [ipv4(network), 2 ** (32 - prefix)])

function privateV4(value) {
  return V4_RANGES.some(([base, size]) => value >= base && value < base + size)
}

/** Whether an address is anything but a public unicast one. Garbage is private. */
export function privateAddress(ip) {
  const text = String(ip).replace(/^\[|\]$/g, "")
  const v4 = ipv4(text)
  if (v4 !== undefined) return privateV4(v4)
  const g = ipv6(text)
  if (!g) return true
  const zeros = (n) => g.slice(0, n).every((x) => x === 0)
  // ::ffff:a.b.c.d is IPv4 itself.
  if (zeros(5) && g[5] === 0xffff) return privateV4(g[6] * 65536 + g[7])
  // ::/96: unspecified, loopback and the deprecated IPv4-compatible forms.
  if (zeros(6)) return true
  // Forms that carry an IPv4 address are judged by it: NAT64 64:ff9b::/96 and
  // 6to4 2002::/16. The local-use NAT64 prefix 64:ff9b:1::/48 and Teredo
  // 2001::/32 (whose client address is obscured) are never public.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return privateV4(g[6] * 65536 + g[7])
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true
  if (g[0] === 0x2002) return privateV4(g[1] * 65536 + g[2])
  if (g[0] === 0x2001 && g[1] === 0) return true
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 documentation
  return false
}

function ipLiteral(host) {
  const text = host.replace(/^\[|\]$/g, "")
  return ipv4(text) !== undefined || ipv6(text) !== undefined
}

// --- URLs --------------------------------------------------------------------

const REFUSED_SCHEMES = new Set([
  "file:",
  "openscience-visual:",
  "devtools:",
  "chrome:",
  "chrome-extension:",
  "view-source:",
])
const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"])
const DEFAULT_PORTS = { "http:": "80", "https:": "443", "ws:": "80", "wss:": "443" }

function parse(url) {
  try {
    return new URL(url)
  } catch {
    return
  }
}

function hostname(parsed) {
  const name = parsed.hostname
  return name.endsWith(".") ? name.slice(0, -1) : name
}

function endpoint(parsed) {
  return `${hostname(parsed)}:${parsed.port || DEFAULT_PORTS[parsed.protocol] || ""}`
}

/** Why a website tab may never load this URL, or undefined when it may try. */
export function refusedURL(url, sidecar) {
  const parsed = parse(url)
  if (!parsed) return "not a URL"
  const scheme = parsed.protocol
  if (REFUSED_SCHEMES.has(scheme)) return `the ${scheme} scheme is local`
  if (scheme === "blob:" || scheme === "data:") return
  if (scheme === "about:") return parsed.pathname === "blank" ? undefined : "only about:blank is allowed"
  if (!NETWORK_SCHEMES.has(scheme)) return `the ${scheme} scheme is not allowed`
  const name = hostname(parsed)
  if (!name || name.endsWith(".")) return "not a valid host"
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local")) return "a local name"
  if (ipLiteral(name) && privateAddress(name)) return "a local or private address"
  const app = sidecar ? parse(sidecar) : undefined
  if (app && NETWORK_SCHEMES.has(app.protocol) && endpoint(app) === endpoint(parsed)) return "the app's own server"
}

// The host a request connects to, for URLs that have one.
function networkHost(url) {
  const parsed = parse(url)
  if (!parsed || !NETWORK_SCHEMES.has(parsed.protocol)) return
  return hostname(parsed).replace(/^\[|\]$/g, "")
}

// --- Sites (mirrors backend/cli/src/browser/sites.ts) ------------------------

function siteURL(url) {
  const parsed = parse(url)
  if (!parsed) throw new Error(`Not a URL: ${url}`)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Not an http(s) URL: ${url}`)
  const name = hostname(parsed)
  if (!name || name.endsWith(".")) throw new Error(`Not a valid host: ${url}`)
  parsed.hostname = name
  return parsed
}

// Lower case, punycode, one trailing dot dropped.
function siteHost(value) {
  const name = parse(`http://${value}`)?.hostname ?? String(value).toLowerCase()
  return name.endsWith(".") ? name.slice(0, -1) : name
}

// Public suffixes under which anyone can register, as the backend's
// Sites.SUFFIXES (a test checks the two lists agree).
export const SUFFIXES = [
  "edu",
  "gov",
  "ac.uk",
  "co.uk",
  "org.uk",
  "gov.uk",
  "edu.au",
  "com.au",
  "ac.jp",
  "co.jp",
  "edu.cn",
  "com.cn",
  "ac.cn",
  "ac.in",
  "co.in",
  "ac.nz",
  "co.nz",
  "ac.kr",
  "co.kr",
  "edu.sg",
  "com.sg",
  "ac.za",
  "co.za",
  "edu.br",
  "com.br",
]
const SECOND_LEVEL = new Set(["ac", "edu", "gov", "co", "com", "org", "net"])

function publicSuffix(name) {
  if (SUFFIXES.includes(name)) return true
  const labels = name.split(".")
  return labels.length === 2 && SECOND_LEVEL.has(labels[0]) && /^[a-z]{2}$/.test(labels[1])
}

/**
 * The registrable site of a host (its eTLD+1), as the backend's
 * Sites.registrable: login.example.co.uk and www.example.co.uk are both
 * example.co.uk. An IP literal or a single label is itself.
 */
export function registrableDomain(value) {
  const name = siteHost(value)
  if (ipLiteral(name)) return name
  const labels = name.split(".")
  for (let n = 2; n <= labels.length; n++) {
    const candidate = labels.slice(-n).join(".")
    if (!publicSuffix(candidate)) return candidate
  }
  return name
}

/** The canonical `scheme://host[:port]` of an http(s) URL, as Sites.origin. Throws otherwise. */
export function siteOf(url) {
  return siteURL(url).origin
}

/** Whether a URL is approved, blocked or unknown to the backend's lists, as Sites.matches. */
export function siteState(url, lists) {
  let parsed
  try {
    parsed = siteURL(url)
  } catch {
    return "unknown"
  }
  const name = parsed.hostname
  if (lists.blocked.some((entry) => siteHost(entry) === name)) return "blocked"
  if (lists.origins.includes(parsed.origin)) return "approved"
  const approved = lists.domains.some((domain) => {
    const grant = parse(domain)
    if (!grant || grant.protocol !== parsed.protocol || grant.port !== parsed.port) return false
    const base = siteHost(grant.hostname)
    return name === base || name.endsWith(`.${base}`)
  })
  return approved ? "approved" : "unknown"
}

// --- HTTPS upgrades --------------------------------------------------------------

/** How long an upgrade not yet committed or failed is remembered (longer than a hold at the gate). */
export const UPGRADE_PENDING_MS = 10 * 60_000
/**
 * How long an upgraded navigation may wait for its https response (headers or
 * a redirect), from when it leaves the gate, before it falls back to http:
 * Chrome's HTTPS-Upgrades fallback delay.
 */
export const UPGRADE_STALL_MS = 3_000
/** How long a tab keeps a host on http after its https failed (Chrome's fallback allowlist also expires). */
export const INSECURE_MS = 15 * 60_000
/**
 * Chromium's net::ERR_ABORTED (a load stopped or replaced) and
 * net::ERR_BLOCKED_BY_CLIENT (a request this session cancelled: the gate
 * refused it): neither is a failure of https, so neither falls back to http.
 */
const NOT_HTTPS_FAILURES = new Set([-3, -20])

/**
 * Chrome's HTTPS-Upgrades for the web session: a top-level http navigation on
 * the default port to a named host goes to https instead, before anything is
 * checked or sent (approvals are kept per origin, and the https origin is the
 * site the person approved). When https fails (a connection or certificate
 * error, or the same navigation redirected back to its http address) the
 * host falls back to http for that tab for a while, and its http origin is
 * asked about as its own site, marked insecure.
 *
 * A loop is followed within one navigation, as Chrome follows the redirect
 * chain: Electron's request id stays the same across redirects. Another
 * navigation to the same address (a retry, a second Enter, one started while
 * the upgraded request is held at the gate) is never taken for a loop, and a
 * page can mark a host insecure only for its own tab.
 */
/**
 * @param {{ now?: () => number, pendingMs?: number, insecureMs?: number, stallMs?: number,
 *   setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (timer: any) => void }} [options]
 */
export function createUpgrades({
  now = Date.now,
  pendingMs = UPGRADE_PENDING_MS,
  insecureMs = INSECURE_MS,
  stallMs = UPGRADE_STALL_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  /**
   * request id (or, without one, the https URL) -> { http, https, tab, method,
   * at, timer?, stalled? }: upgrades not yet done.
   */
  const pending = new Map()
  /** Told of an upgrade with no response in stallMs: its tab stops the load, whose failure then falls back. */
  const stallers = new Set()
  const stalled = (tab, url) => {
    for (const fn of stallers) fn(tab, url)
  }
  const end = (key) => {
    const entry = pending.get(key)
    if (entry?.timer !== undefined) clearTimer(entry.timer)
    pending.delete(key)
  }
  /** "tab host" -> until when that tab keeps the host on http. */
  const insecureUntil = new Map()

  const hostOfURL = (url) => {
    try {
      return new URL(url).hostname
    } catch {
      return undefined
    }
  }
  const markKey = (tab, host) => `${tab ?? ""} ${host}`
  const prune = (t) => {
    for (const [key, entry] of pending) if (t - entry.at >= pendingMs) end(key)
    for (const [key, until] of insecureUntil) if (t >= until) insecureUntil.delete(key)
  }
  const isInsecure = (tab, host) => {
    const until = insecureUntil.get(markKey(tab, host))
    return until !== undefined && now() < until
  }
  const mark = (tab, host) => insecureUntil.set(markKey(tab, host), now() + insecureMs)
  // The newest pending upgrade to `url` (of `tab`, when known).
  const find = (url, tab) => {
    let found
    for (const [key, entry] of pending)
      if (entry.https === url && (tab === undefined || entry.tab === undefined || entry.tab === tab))
        found = [key, entry]
    return found
  }

  return {
    /** The https address a navigation goes to instead, or undefined. */
    upgrade(details) {
      if (details.resourceType !== "mainFrame") return undefined
      // A new main-frame request of a tab supersedes its earlier navigations:
      // their upgrades are over (a superseded one ends with no event to say
      // so), and a stale timer never stops this one.
      if (details.id !== undefined && details.webContentsId !== undefined)
        for (const [key, entry] of pending) if (entry.tab === details.webContentsId && key !== details.id) end(key)
      let parsed
      try {
        parsed = new URL(details.url)
      } catch {
        return undefined
      }
      if (parsed.protocol !== "http:" || parsed.port !== "") return undefined
      const host = parsed.hostname
      const tab = details.webContentsId
      if (!host || ipLiteral(siteHost(host))) return undefined
      const t = now()
      prune(t)
      if (isInsecure(tab, host)) return undefined
      parsed.protocol = "https:"
      const to = parsed.href
      const key = details.id ?? to
      // The same navigation back at its http address: the https site sent it back.
      if (pending.get(key)?.https === to) {
        end(key)
        mark(tab, host)
        return undefined
      }
      pending.set(key, {
        http: details.url,
        https: to,
        tab,
        method: String(details.method ?? "GET").toUpperCase(),
        at: t,
      })
      return to
    },
    /**
     * A main-frame load committed in `tab`: every upgrade of that tab is done
     * (one that redirected landed elsewhere, and a later failure of its first
     * address is not an upgrade's).
     */
    committed(url, tab) {
      for (const [key, entry] of pending)
        if (tab !== undefined ? entry.tab === tab || entry.https === url : entry.https === url) end(key)
    },
    /**
     * The upgraded https request passed every check (and the gate, however
     * long it was held there) and goes out now: it has stallMs to answer.
     */
    sent(details) {
      const entry = pending.get(details.id ?? details.url)
      if (!entry || entry.https !== details.url || entry.timer !== undefined || entry.answered) return
      entry.timer = setTimer(() => {
        entry.timer = undefined
        if (pending.get(details.id ?? details.url) !== entry || entry.answered) return
        entry.stalled = true
        stalled(entry.tab, entry.https)
      }, stallMs)
    },
    /** A response began for request `details.id` (its headers, or a redirect): it is never dropped to http. */
    responded(details) {
      const entry = pending.get(details.id)
      if (!entry) return
      entry.answered = true
      if (entry.timer !== undefined) clearTimer(entry.timer)
      entry.timer = undefined
    },
    /** @param {(tab: number | undefined, url: string) => void} fn @returns {() => void} its removal */
    onStall(fn) {
      stallers.add(fn)
      return () => stallers.delete(fn)
    },
    /** The tab closed, or the person took it over: its upgrades wait for nothing more. */
    drop(tab) {
      for (const [key, entry] of pending) if (entry.tab === tab) end(key)
    },
    /** The agent opens an address in `tab`: a host the tab fell back to http for tries https again. */
    forget(url, tab) {
      const host = hostOfURL(url)
      if (host) insecureUntil.delete(markKey(tab, host))
    },
    /**
     * A main-frame load of `tab` failed: when it was an upgrade (and not merely
     * stopped), its host is http in that tab for a while and the http address
     * is returned, to load instead. A form post is not loaded again as a GET
     * (its body would be lost): sending it again is asked about as http.
     */
    failed(url, code, tab) {
      const hit = find(url, tab)
      if (!hit) return undefined
      const [key, entry] = hit
      end(key)
      // Stopped for want of an answer (sent, stalled): a failure of https all the same.
      if (NOT_HTTPS_FAILURES.has(code) && !entry.stalled) return undefined
      const host = hostOfURL(entry.http)
      if (host) mark(tab ?? entry.tab, host)
      return entry.method === "GET" ? entry.http : undefined
    },
    /** Whether an http address is on a host that fell back to http in `tab`. */
    insecure(url, tab) {
      try {
        const parsed = new URL(url)
        return parsed.protocol === "http:" && isInsecure(tab, parsed.hostname)
      } catch {
        return false
      }
    },
  }
}

// --- The request policy ------------------------------------------------------

export const RESOLVE_CACHE_MS = 60_000
const CANCEL = Object.freeze({ cancel: true })
const PASS = Object.freeze({ cancel: false })

// Every request of the web session passes through the returned function:
// refused URLs are cancelled; a request to a host is cancelled unless every
// address the host resolves to is public; a frame (main or sub) then goes to
// the gate, which may hold it; other sub-resources pass. Any failure cancels.
// `upgrades` (createUpgrades()): top-level http goes to https first.
/** @param {{ sidecar: () => string | undefined, resolve: (host: string) => Promise<string[]>, gate: { request(details: any): Promise<{ cancel: boolean }> }, upgrades?: ReturnType<typeof createUpgrades>, now?: () => number, cacheMs?: number }} options */
export function createRequestPolicy({
  sidecar,
  resolve,
  gate,
  upgrades = undefined,
  now = Date.now,
  cacheMs = RESOLVE_CACHE_MS,
}) {
  // host -> { at, pending }: one lookup per host per cacheMs, shared by concurrent requests.
  const cache = new Map()

  function addresses(host) {
    const t = now()
    const hit = cache.get(host)
    if (hit && t - hit.at < cacheMs) return hit.pending
    for (const [key, entry] of cache) if (t - entry.at >= cacheMs) cache.delete(key)
    const pending = Promise.resolve().then(() => resolve(host))
    const entry = { at: t, pending }
    cache.set(host, entry)
    // A failed lookup is not remembered: the next request tries again.
    pending.catch(() => {
      if (cache.get(host) === entry) cache.delete(host)
    })
    return pending
  }

  return async function check(details) {
    try {
      if (refusedURL(details.url, sidecar())) return CANCEL
      // To https first: nothing is sent for the http address, and the https
      // request comes back through this check (resolution, gate) as itself.
      const upgraded = upgrades?.upgrade(details)
      if (upgraded) return { cancel: false, redirectURL: upgraded }
      const host = networkHost(details.url)
      if (host !== undefined && !ipLiteral(host)) {
        const found = await addresses(host)
        if (!Array.isArray(found) || found.length === 0 || found.some(privateAddress)) return CANCEL
      }
      if (details.resourceType === "mainFrame" || details.resourceType === "subFrame") {
        // A host that fell back to http: the gate's question says the connection is insecure.
        const insecure = upgrades?.insecure(details.url, details.webContentsId)
        const answer = await gate.request(insecure ? { ...details, insecure: true } : details)
        if (answer?.cancel !== false) return CANCEL
        // An upgraded navigation's own time starts now, not while the gate held it.
        if (details.resourceType === "mainFrame") upgrades?.sent?.(details)
        return PASS
      }
      return PASS
    } catch {
      return CANCEL
    }
  }
}
