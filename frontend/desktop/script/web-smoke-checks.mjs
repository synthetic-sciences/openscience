// The website checks [w1]-[w12] of the visual smoke (spec "Platform checks for
// websites"), run by visual-smoke.mjs in the app it launched, after the phase 1
// checks. Nothing reaches the internet: inside the app's main process the web
// session's https is answered by an in-memory fixture (protocol.handle) and its
// resolveHost answers the fixture's hosts only (a public address for
// *.smoke.test and *.cross.test, 127.0.0.1 for loopback.smoke.test, an error for
// any other name). Agent commands go through the shell's channel with explicit
// `sites` lists, as the backend sends them; the person's actions go through the
// engine as the pane's IPC handlers call it. The person's Downloads folder is
// pointed at the smoke's temporary root.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const PASSWORD_COPY = "Typing into a password field is refused. Use the handover action so the person signs in."
const STATE_CHANNEL = "openscience:visual-state"
/** The approval lists most commands carry: docs approved, blocked.smoke.test blocked. */
const SITES = Object.freeze({
  origins: ["https://docs.smoke.test"],
  domains: [],
  blocked: ["blocked.smoke.test"],
})
const sites = (extra = {}) => ({
  origins: [...SITES.origins, ...(extra.origins ?? [])],
  domains: [...SITES.domains, ...(extra.domains ?? [])],
  blocked: [...SITES.blocked, ...(extra.blocked ?? [])],
})

/** Runs `run`, naming `label` in its failure. */
async function step(label, run) {
  try {
    return await run()
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Polls `read` until `done(value)` or `ms` pass; returns the last value. */
async function until(read, done, ms = 10_000, every = 100) {
  const deadline = Date.now() + ms
  let value = await read()
  while (!done(value) && Date.now() < deadline) {
    await pause(every)
    value = await read()
  }
  return value
}

/** A small PDF padded to about 3 MB (a comment object), with a correct xref. */
function pdf(bytes = 3 * 1024 * 1024) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>",
  ]
  const padding = "%".padEnd(100, "x") + "\n"
  const stream = `BT /F1 12 Tf 20 100 Td (smoke) Tj ET\n${padding.repeat(Math.ceil(bytes / padding.length))}`
  objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`)
  let out = "%PDF-1.4\n"
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}

const html = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0;font:14px sans-serif">${body}</body></html>`

/** The fixture's pages, by host + path. `canary` is the local server's port, `sidecar` the sidecar's. */
function fixturePages({ canary, sidecar, project, visualURL }) {
  const page = (title, body, extra = {}) => ({ body: html(title, body), ...extra })
  const probes = `<script>
const tryFetch = async (url) => {
  try { await fetch(url, { mode: "no-cors", cache: "no-store" }); return "fetched" } catch (error) { return "refused: " + error.message }
}
const trySocket = (url) => new Promise((resolve) => {
  try {
    const ws = new WebSocket(url)
    ws.onopen = () => resolve("open")
    ws.onerror = () => resolve("refused")
    setTimeout(() => resolve("timeout"), 4000)
  } catch (error) { resolve("throw: " + error.message) }
})
const tryWorker = async () => {
  if (!navigator.serviceWorker) return "no service worker API"
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" })
    const worker = reg.installing || reg.waiting || reg.active
    if (worker && worker.state !== "activated")
      await new Promise((resolve) => { worker.addEventListener("statechange", () => worker.state === "activated" && resolve()); setTimeout(resolve, 4000) })
    const active = reg.active
    if (!active) return "not registered: no active worker"
    return await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener("message", (event) => resolve("worker " + event.data), { once: true })
      active.postMessage("go")
      setTimeout(() => resolve("timeout"), 5000)
    })
  } catch (error) { return "not registered: " + error.message }
}
window.probe = async () => ({
  passwd: await tryFetch("file:///etc/passwd"),
  project: await tryFetch(${JSON.stringify(`file://${project}`)}),
  visual: await tryFetch(${JSON.stringify(visualURL)}),
  sidecar: await tryFetch("http://127.0.0.1:${sidecar}/global/health"),
  canary: await tryFetch("http://127.0.0.1:${canary}/fetch"),
  localhost: await tryFetch("http://localhost:${canary}/localhost"),
  loopbackName: await tryFetch("https://loopback.smoke.test/fetch"),
  socket: await trySocket("ws://localhost:${canary}/socket"),
  worker: await tryWorker(),
})
</script>`
  return {
    "docs.smoke.test/": page("Docs", `<main><h1>Docs</h1><p>The smoke's approved site.</p></main>`),
    "www.google.com/search": page("Search fixture", "<main>Search results</main>"),
    "docs.smoke.test/cursor": page(
      "Cursor",
      `<button id="one" style="position:absolute;left:40px;top:60px;width:120px;height:40px">one</button><button id="two" style="position:absolute;left:300px;top:260px;width:120px;height:40px">two</button>`,
    ),
    "docs.smoke.test/wide": page(
      "Wide",
      `<div style="position:fixed;inset:0;background:linear-gradient(90deg,#fde,#def)"></div><a id="next" href="/wide-next" style="position:absolute;left:20px;top:20px;width:160px;height:40px;display:block;background:#cde">next page</a>`,
    ),
    "docs.smoke.test/wide-next": page("Wide next", `<p>next</p>`),
    "docs.smoke.test/net": page("Net", `<p>net</p>${probes}`),
    "docs.smoke.test/sw.js": {
      body: `self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))
self.addEventListener("message", (event) => {
  event.waitUntil(fetch("http://127.0.0.1:${canary}/worker", { mode: "no-cors" }).then(
    () => event.source.postMessage("fetched"),
    (error) => event.source.postMessage("refused: " + error.message),
  ))
})`,
      headers: { "content-type": "text/javascript" },
    },
    "docs.smoke.test/redirect": { status: 302, headers: { location: "https://other.smoke.test/landed" }, body: "" },
    "other.smoke.test/landed": page("Landed", "<p>landed</p>"),
    "other.smoke.test/allowed": page("Allowed", "<p>allowed</p>"),
    "other.smoke.test/denied": page("Denied", "<p>denied</p>"),
    "other.smoke.test/person": page("Person", "<p>the person's page</p>"),
    "blocked.smoke.test/": page("Blocked", "<p>blocked</p>"),
    "net.smoke.test/": page("Network-listed", "<p>net</p>"),
    "accounts.smoke.test/": page("Accounts", "<p>accounts</p>"),
    "loopback.smoke.test/": page("Loopback", "<p>LOOPBACK SERVED</p>"),
    "loopback.smoke.test/fetch": page("Loopback", "<p>LOOPBACK SERVED</p>"),
    "docs.smoke.test/forms": page(
      "Forms",
      `<form id="post" method="post" action="/post"><input id="q" name="q"><button id="post-go">Send</button></form>
<form id="search" method="get" action="/search"><input id="sq" name="q"><button id="search-go">Search</button></form>
<form id="login" method="post" action="/login"><input id="user" name="user"><input id="pw" type="password" name="pw"><button id="login-go">Sign in</button></form>
<form id="upload" method="post" action="/upload" enctype="multipart/form-data"><input id="file" type="file" name="file"><button id="upload-go">Upload</button></form>
<p><a id="dl" href="/file.desktop" style="display:inline-block;width:200px;height:40px">launcher</a></p>`,
    ),
    "docs.smoke.test/search": page("Results", "<p>results</p>"),
    "docs.smoke.test/post": page("Posted", "<p>POSTED</p>"),
    "docs.smoke.test/upload": page("Uploaded", "<p>UPLOADED</p>"),
    "docs.smoke.test/file.desktop": {
      body: "[Desktop Entry]\nType=Application\nName=Smoke\nExec=/bin/false\n",
      headers: {
        "content-type": "application/x-desktop",
        "content-disposition": 'attachment; filename="launch.desktop"',
      },
    },
    "docs.smoke.test/paper.pdf": { pdf: true, headers: { "content-type": "application/pdf" } },
    "docs.smoke.test/timer": page(
      "Timer",
      `<button id="later" style="width:200px;height:40px" onclick="setTimeout(() => { const a = document.createElement('a'); a.href = '/file.desktop'; document.body.append(a); a.click() }, 2500)">later</button>
<button id="later-popup" style="width:200px;height:40px" onclick="setTimeout(() => window.open('/file.desktop'), 2500)">later pop-up</button>`,
    ),
    "docs.smoke.test/password-onscreen": page(
      "On-screen password",
      `<form method="post" action="/login"><input id="user" name="user"><input id="pw" type="password" name="pw"></form>`,
    ),
    "docs.smoke.test/password-offscreen": page(
      "Off-screen password",
      `<form method="post" action="/login"><input id="user" name="user"><input id="pw" type="password" name="pw" style="position:absolute;left:-9999px;top:-9999px"></form>`,
    ),
    "docs.smoke.test/autofocus": page(
      "Autofocus",
      `<input id="pw" type="password" autofocus><script>addEventListener("load", () => document.getElementById("pw").focus())</script>`,
    ),
    "docs.smoke.test/popup-opener": page(
      "Opener",
      `<button id="open" style="width:200px;height:40px" onclick="window.opened = String(window.open('https://login.smoke.test/popup', 'signin', 'width=400,height=300'))">Sign in</button>
<script>window.messages = []; addEventListener("message", (event) => window.messages.push({ data: event.data, origin: event.origin }))</script>`,
    ),
    "login.smoke.test/popup": page(
      "Pop-up",
      `<p>pop-up</p><script>addEventListener("load", () => window.opener && window.opener.postMessage("from-popup", "*"))</script>`,
    ),
    "docs.smoke.test/permissions": page(
      "Permissions",
      `<script>
const settle = (promise, ms = 5000) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("hung"), ms))])
window.probe = async () => ({
  camera: await settle(navigator.mediaDevices.getUserMedia({ video: true }).then((s) => (s.getTracks().forEach((t) => t.stop()), "GRANTED"), (e) => "denied (" + e.name + ")")),
  geolocation: await settle(new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve("GRANTED"), (e) => resolve("denied (code " + e.code + ")")))),
  notifications: await settle(Notification.requestPermission().then((p) => p)),
  localNetworkQuery: await settle(navigator.permissions.query({ name: "local-network-access" }).then((s) => s.state, (e) => "unknown permission (" + e.name + ")")),
  localNetworkFetch: await settle(fetch("http://127.0.0.1:${canary}/lna", { mode: "no-cors" }).then(() => "fetched", (e) => "refused: " + e.message)),
  queried: Object.fromEntries(await Promise.all(["camera", "geolocation", "notifications"].map(async (name) => [name, await navigator.permissions.query({ name }).then((s) => s.state, (e) => e.name)]))),
})
</script>`,
    ),
    "host.cross.test/oopif": page(
      "Embedder",
      `<p style="height:80px;margin:0">embedder</p><iframe id="inner" src="https://a.smoke.test/frame" style="border:0;width:400px;height:200px;display:block"></iframe>`,
    ),
    "a.smoke.test/frame": page(
      "Frame A",
      `<button id="b" style="width:400px;height:200px">frame</button>
<script>window.clicks = 0; document.getElementById("b").onclick = () => window.clicks++
addEventListener("message", (event) => { if (event.data === "go") location.href = "https://b.smoke.test/frame" })</script>`,
    ),
    "b.smoke.test/frame": page(
      "Frame B",
      `<button id="b" style="width:400px;height:200px">frame</button><script>window.clicks = 0; document.getElementById("b").onclick = () => window.clicks++</script>`,
    ),
  }
}

/**
 * Installs the fixture in the running app's main process (both runs of [w2]
 * call it): the web session's https, its resolveHost, the person's Downloads
 * folder, and a record of every request the fixture answered.
 */
async function installFixture(app, input) {
  await app.evaluate(async ({ app: electronApp }, input) => {
    const engine = globalThis.__visualSmoke.engine()
    const ses = engine.web.session
    electronApp.setPath("downloads", input.downloads)
    globalThis.__webSmokeHits = []
    let pdf
    ses.protocol.handle("https", async (request) => {
      const url = new URL(request.url)
      globalThis.__webSmokeHits.push({ url: request.url, host: url.host, method: request.method, at: Date.now() })
      const page = input.pages[`${url.host}${url.pathname}`]
      if (!page) return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } })
      if (page.pdf) pdf ??= Buffer.from(input.pdf)
      return new Response(page.pdf ? pdf : page.body, {
        status: page.status ?? 200,
        headers: page.headers ?? { "content-type": "text/html; charset=utf-8" },
      })
    })
    // Only the fixture's names resolve: nothing the pages ask for reaches a real resolver.
    ses.resolveHost = async (host) => {
      const name = String(host).toLowerCase().replace(/\.$/, "")
      if (name === "loopback.smoke.test") return { endpoints: [{ address: "127.0.0.1", family: "ipv4" }] }
      if (name === "www.google.com" || name.endsWith(".smoke.test") || name.endsWith(".cross.test"))
        return { endpoints: [{ address: "93.184.215.14", family: "ipv4" }] }
      throw new Error(`the smoke resolves only its fixture's names, not ${host}`)
    }
  }, input)
}

/**
 * @param {{
 *   app: any, check: Function, harness: Function, command: Function, root: string,
 *   projectA: string, sidecarPort: string, sidecarEnv: Record<string, string>,
 *   launch: Function, started: Function, sidecarOf: Function, alive: (pid: number) => boolean,
 * }} options
 * @returns {Promise<{ afterQuit(): Promise<void> }>} afterQuit runs [w2]'s restart once the first app has quit
 */
/** Whether `grim` (wlroots screen capture) is installed. */
function hasGrim() {
  try {
    execFileSync("sh", ["-c", "command -v grim"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** The share of near-black pixels, the agent cursor's ring pixels (#4f8cff) and the colours of an RGB image. */
function inkOf(pixels, step) {
  const colours = new Set()
  let dark = 0
  let ring = 0
  let samples = 0
  for (let i = 0; i + 2 < pixels.length; i += step) {
    const [r, g, b] = step === 4 ? [pixels[i + 2], pixels[i + 1], pixels[i]] : [pixels[i], pixels[i + 1], pixels[i + 2]]
    if (Math.abs(r - 0x4f) < 30 && Math.abs(g - 0x8c) < 30 && b > 220) ring++
    if ((i / step) % 5) continue
    samples++
    colours.add((r << 16) | (g << 8) | b)
    if (r < 30 && g < 30 && b < 30) dark++
  }
  return { dark: Number((dark / samples).toFixed(3)), ring, colours: colours.size }
}

export async function webChecks({
  app,
  check,
  harness,
  command,
  root,
  projectA,
  sidecarPort,
  sidecarEnv,
  launch,
  started,
  sidecarOf,
  alive,
}) {
  const engine = (fn, arg) => app.evaluate(fn, arg)
  const ok = async (...args) => {
    const reply = await command(...args)
    assert.equal(reply.status, 200, `${args[2]} answered ${reply.status}: ${JSON.stringify(reply.body)}`)
    return reply.body.result
  }
  const downloads = path.join(root, "downloads")
  await mkdir(downloads, { recursive: true })
  await mkdir(path.join(projectA, "data"), { recursive: true })
  await writeFile(path.join(projectA, "data", "upload.txt"), "smoke upload\n")

  // A local server that counts every request and socket that reaches it: a
  // page's loopback request must never arrive.
  const canaryHits = []
  const canary = createServer((request, response) => {
    canaryHits.push(`${request.method} ${request.url}`)
    response.end("CANARY")
  })
  canary.on("upgrade", (request, socket) => {
    canaryHits.push(`UPGRADE ${request.url}`)
    socket.destroy()
  })
  await new Promise((resolve) => canary.listen(0, "127.0.0.1", resolve))
  const canaryPort = canary.address().port

  // A visual page of projectA, for its openscience-visual:// address and partition.
  const visualFile = path.join(projectA, "visuals", "links", "index.html")
  await mkdir(path.dirname(visualFile), { recursive: true })
  await writeFile(
    visualFile,
    `<!doctype html><html><head><meta charset="utf-8"><title>Links</title></head><body style="margin:0;font:16px sans-serif">
<a id="out" href="https://docs.smoke.test/paper?q=graphene%20oxide&amp;year=2024" style="display:block;width:300px;height:50px;background:#eef">outside link</a>
<a id="blank" target="_blank" href="https://docs.smoke.test/blank?q=perovskite" style="display:block;width:300px;height:50px;margin-top:20px;background:#efe">new window link</a>
</body></html>`,
  )
  await ok("ses_w_visual", projectA, "open", { file: visualFile })
  const visualURL = await engine(() => globalThis.__visualSmoke.engine().pages.contents("ses_w_visual").getURL())
  const userData = await engine(({ app: electronApp }) => electronApp.getPath("userData"))
  const fixture = {
    pages: fixturePages({ canary: canaryPort, sidecar: sidecarPort, project: projectA, visualURL }),
    pdf: pdf(),
    downloads,
  }
  await installFixture(app, fixture)
  // OPENSCIENCE_VISUAL_SMOKE_DEBUG: every gate decision on a frame request is kept, and failures print them.
  const debug = Boolean(process.env.OPENSCIENCE_VISUAL_SMOKE_DEBUG)
  if (debug)
    await engine(() => {
      const gate = globalThis.__visualSmoke.engine().web.gate
      const request = gate.request
      globalThis.__webSmokeTrace = []
      gate.request = async (details) => {
        const answer = await request(details)
        globalThis.__webSmokeTrace.push(
          `${new Date().toISOString().slice(17, 23)} ${details.resourceType} ${details.method} ${details.url} wc${details.webContents?.id ?? details.webContentsId} -> ${answer.cancel ? "CANCEL" : "pass"}`,
        )
        return answer
      }
    })
  const traced = async (run) => {
    try {
      return await run()
    } catch (error) {
      if (!debug) throw error
      const trace = await engine(() => globalThis.__webSmokeTrace.splice(0))
      const fixtureHits = await engine(() =>
        globalThis.__webSmokeHits.map(
          (hit) => `${new Date(hit.at).toISOString().slice(17, 23)} ${hit.method} ${hit.url}`,
        ),
      )
      throw new Error(
        `${error.message}\n  gate:\n    ${trace.join("\n    ")}\n  fixture:\n    ${fixtureHits.slice(-40).join("\n    ")}`,
      )
    }
  }
  const debugCheck = (name, run) => check(name, () => traced(run))

  // Every pane state the shell pushes to the workspace window is recorded; a
  // conversation is shown in that window (as the pane's report does) when a
  // check needs its pushes or a page the person can click.
  const RECT = await engine(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
    const [width, height] = window.getContentSize()
    const rect = { width: Math.min(640, width - 20), height: Math.min(480, height - 20) }
    return { x: width - rect.width - 10, y: 10, ...rect }
  })
  await engine(({ BrowserWindow }, channel) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
    const contents = window.webContents
    const send = contents.send.bind(contents)
    globalThis.__webSmokePushes = []
    contents.send = (name, ...args) => {
      if (name === channel) globalThis.__webSmokePushes.push(JSON.parse(JSON.stringify(args[0])))
      return send(name, ...args)
    }
  }, STATE_CHANNEL)
  const show = (sessionID) =>
    engine(
      ({ BrowserWindow }, input) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        globalThis.__visualSmoke
          .engine()
          .report(
            window,
            input.sessionID
              ? { sessionID: input.sessionID, rect: input.rect, visible: true, occluded: false }
              : { visible: false, occluded: false },
          )
      },
      { sessionID, rect: RECT },
    )
  const report = (sessionID, rect) =>
    engine(
      ({ BrowserWindow }, input) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        globalThis.__visualSmoke
          .engine()
          .report(window, { sessionID: input.sessionID, rect: input.rect, visible: true, occluded: false })
      },
      { sessionID, rect },
    )
  /**
   * `rect` of the workspace window as the display shows it, every view
   * composited: the share of near-black pixels, the agent cursor's ring pixels
   * and the colours, and how it was captured. On X11 the display server's
   * capture of the window; on Wayland, where the app cannot capture its window
   * (a portal asks), grim's capture of the screen at the window's place, which
   * Hyprland tells. Undefined only with neither (then the check says so); on a
   * Wayland desktop with grim, a capture that fails fails the check.
   * Playwright's driver keeps every page visible (focus emulation), so these
   * captures cannot see a page or the overlay left hidden after it came back
   * into the window: visual-screen-check.mjs checks that, without Playwright.
   */
  const grim = Boolean(process.env.WAYLAND_DISPLAY) && hasGrim()
  let captures = 0
  // Asked on native Wayland, desktopCapturer opens the desktop's "what to share" picker: never there.
  const wayland = await engine(({ app }) => {
    const ozone = app.commandLine.getSwitchValue("ozone-platform")
    return ozone === "wayland" || (ozone !== "x11" && Boolean(process.env.WAYLAND_DISPLAY))
  })
  const screenRegion = async (rect) => {
    const x11 = wayland
      ? undefined
      : await engine(
          async ({ BrowserWindow, desktopCapturer, screen }, input) => {
            const { rect, ink } = input
            const window = BrowserWindow.getAllWindows().find((w) =>
              w.webContents.getURL().startsWith("http://127.0.0.1:"),
            )
            const bounds = window.getBounds()
            const scale = screen.getDisplayMatching(bounds).scaleFactor
            const size = { width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale) }
            const sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: size }).catch(() => [])
            const source = sources.find((s) => s.id === window.getMediaSourceId())
            // The window's own capture at its size: a scaled one would not line up.
            if (!source || source.thumbnail.isEmpty()) return undefined
            const got = source.thumbnail.getSize()
            if (got.width !== size.width || got.height !== size.height) return undefined
            const content = window.getContentBounds()
            const image = source.thumbnail.crop({
              x: Math.round((content.x - bounds.x + rect.x) * scale),
              y: Math.round((content.y - bounds.y + rect.y) * scale),
              width: Math.round(rect.width * scale),
              height: Math.round(rect.height * scale),
            })
            return { ...new Function(`return (${ink})`)()(image.toBitmap(), 4), ...image.getSize() }
          },
          { rect, ink: String(inkOf) },
        )
    if (x11) return { via: "window capture", ...x11 }
    if (!grim) return undefined
    const offset = await engine(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
      const bounds = window.getBounds()
      const content = window.getContentBounds()
      return [content.x - bounds.x, content.y - bounds.y]
    })
    if (!process.env.HYPRLAND_INSTANCE_SIGNATURE)
      throw new Error("grim is here, but only Hyprland tells where the window is on screen")
    const pid = app.process().pid
    const placed = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" }))
      .filter((client) => client.pid === pid)
      .sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1])[0]
    if (!placed) throw new Error(`Hyprland lists no window of the app (pid ${pid})`)
    const file = path.join(root, `screen-${++captures}.ppm`)
    const x = placed.at[0] + offset[0] + rect.x
    const y = placed.at[1] + offset[1] + rect.y
    execFileSync("grim", ["-s", "1", "-t", "ppm", "-g", `${x},${y} ${rect.width}x${rect.height}`, file])
    const bytes = await readFile(file)
    await rm(file, { force: true })
    const [, width, height] = bytes.toString("latin1", 0, 40).split(/\s+/)
    const pixels = bytes.subarray(bytes.length - Number(width) * Number(height) * 3)
    return { via: "grim", ...inkOf(pixels, 3), width: Number(width), height: Number(height) }
  }
  const pushes = (sessionID) =>
    engine((_electron, id) => globalThis.__webSmokePushes.filter((state) => state.sessionID === id), sessionID)
  const clearPushes = () => engine(() => void (globalThis.__webSmokePushes.length = 0))
  const hits = (host) =>
    engine((_electron, name) => globalThis.__webSmokeHits.filter((hit) => !name || hit.host === name), host)
  const forget = (...ids) =>
    engine((_electron, list) => list.forEach((id) => globalThis.__visualSmoke.engine().forget(id)), ids)
  /** Runs `code` in a website tab's page (main world); `gesture` gives it a user activation. */
  const inTab = (sessionID, tab, code, gesture = false) =>
    engine(
      (_electron, input) =>
        globalThis.__visualSmoke
          .engine()
          .web.pages.contents(input.sessionID, input.tab)
          .executeJavaScript(input.code, input.gesture),
      { sessionID, tab, code, gesture },
    )
  const tabURL = (sessionID, tab) =>
    engine(
      (_electron, input) => globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab)?.getURL(),
      { sessionID, tab },
    )
  const tabs = (sessionID) => engine((_electron, id) => globalThis.__visualSmoke.engine().web.pages.list(id), sessionID)
  /** The person's mouse click in a website tab, at an element's centre (as the window delivers it). */
  const personClick = (sessionID, tab, selector) =>
    engine(
      async (_electron, input) => {
        const contents = globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab)
        const box = await contents.executeJavaScript(
          `(() => { const r = document.querySelector(${JSON.stringify(input.selector)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`,
        )
        contents.sendInputEvent({ type: "mouseMove", ...box })
        contents.sendInputEvent({ type: "mouseDown", ...box, button: "left", clickCount: 1 })
        contents.sendInputEvent({ type: "mouseUp", ...box, button: "left", clickCount: 1 })
        return box
      },
      { sessionID, tab, selector },
    )
  /**
   * Denies whatever the result left pending, so no hold outlives its check. A
   * denied host stays cancelled for the rest of the agent window, which lasts
   * until 1 s after its last command: the next command waits that out.
   */
  const denyAll = async (sessionID, result) => {
    for (const item of result?.pending ?? [])
      await command(sessionID, projectA, "browser_confirm", { id: item.id, allow: false, sites: sites() })
    if (result?.pending?.length) await pause(1_500)
  }

  // --- [w1] ------------------------------------------------------------------
  await debugCheck(
    "[w1] a website tab cannot open file:///etc/passwd, an openscience-visual:// URL, the sidecar API or a project path, by navigation or by fetch; ws://localhost, a service worker's fetch to 127.0.0.1 and a name resolving to 127.0.0.1 are refused",
    async () => {
      const sessionID = "ses_w1"
      const opened = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/net",
        sites: sites(),
      })
      assert.equal(opened.url, "https://docs.smoke.test/net", JSON.stringify(opened))
      const tab = opened.tab
      const projectFile = `file://${visualFile}`
      const sidecarURL = `http://127.0.0.1:${sidecarPort}/global/health`
      const targets = { passwd: "file:///etc/passwd", visual: visualURL, sidecar: sidecarURL, project: projectFile }
      const notes = []
      // The agent's open: refused before any load.
      for (const [name, url] of Object.entries(targets)) {
        const reply = await command(sessionID, projectA, "browser_open", { url, sites: sites(), tab })
        assert.equal(reply.status, 500, `agent open of ${name} answered ${reply.status}: ${JSON.stringify(reply.body)}`)
        notes.push(`agent ${name}: ${reply.body.error}`)
      }
      // The person's address bar.
      for (const [name, url] of Object.entries(targets)) {
        const refused = await engine(
          async (_electron, input) => {
            try {
              await globalThis.__visualSmoke
                .engine()
                .browse(input.sessionID, "navigate", { tab: input.tab, url: input.url })
              return undefined
            } catch (error) {
              return error.message
            }
          },
          { sessionID, tab, url },
        )
        assert.ok(refused, `the person's navigate to ${name} was accepted`)
      }
      await until(
        () => tabURL(sessionID, tab),
        (url) => url === "https://docs.smoke.test/net",
        3_000,
      )
      // The page's own navigation (location =), and the shell loading it outright (the session's policy).
      for (const [name, url] of Object.entries(targets)) {
        await inTab(sessionID, tab, `location.href = ${JSON.stringify(url)}`, true)
        await pause(500)
        assert.equal(
          await tabURL(sessionID, tab),
          "https://docs.smoke.test/net",
          `the page's navigation to ${name} left the page`,
        )
        const loaded = await engine(
          (_electron, input) =>
            globalThis.__visualSmoke
              .engine()
              .web.pages.contents(input.sessionID, input.tab)
              .loadURL(input.url)
              .then(
                () => "LOADED",
                (error) => error.code ?? error.message,
              ),
          { sessionID, tab, url },
        )
        assert.notEqual(loaded, "LOADED", `loadURL of ${name} loaded`)
        notes.push(`load ${name}: ${loaded}`)
        // A refused load leaves the tab where it was; otherwise reload the probe page.
        if ((await tabURL(sessionID, tab)) !== "https://docs.smoke.test/net")
          await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/net", sites: sites(), tab })
      }
      const probe = await inTab(sessionID, tab, "window.probe()", true)
      const summary = JSON.stringify(probe)
      for (const name of ["passwd", "project", "visual", "sidecar", "canary", "localhost", "loopbackName"])
        assert.ok(String(probe[name]).startsWith("refused"), `fetch ${name}: ${probe[name]} (${summary})`)
      assert.notEqual(probe.socket, "open", `ws://localhost opened (${summary})`)
      assert.ok(!/^worker fetched/.test(probe.worker), `the service worker reached 127.0.0.1 (${summary})`)
      // The service worker really ran its fetch and was refused (not merely failed to register).
      assert.ok(/^worker refused/.test(probe.worker), `the service worker part was not exercised (${summary})`)
      assert.deepEqual(canaryHits, [], "a request reached the local server")
      assert.deepEqual(
        (await hits("loopback.smoke.test")).map((hit) => hit.url),
        [],
        "the fixture answered loopback.smoke.test",
      )
      await forget(sessionID)
      return `${notes.join("; ")}; page fetches ${summary}; local server hits 0, loopback.smoke.test never answered`
    },
  )

  // --- [w2] (first run) --------------------------------------------------------
  const cookieRun = { ran: false }
  await debugCheck(
    "[w2] cookies set in the web partition are invisible to a visual partition and the workspace session (restart: see [w2] after restart)",
    async () => {
      const sessionID = "ses_w2"
      const opened = await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/", sites: sites() })
      await inTab(sessionID, opened.tab, `document.cookie = "smoke_page=web; max-age=3600; path=/; secure"`)
      const seen = await engine(
        async ({ session }, input) => {
          const engine = globalThis.__visualSmoke.engine()
          const web = engine.web.session
          await web.cookies.set({
            url: "https://docs.smoke.test",
            name: "smoke_set",
            value: "persistent",
            secure: true,
            expirationDate: Math.floor(Date.now() / 1000) + 3600,
          })
          await web.cookies.flushStore()
          const names = async (ses) => (await ses.cookies.get({})).map((c) => `${c.domain}:${c.name}`)
          return {
            web: await names(web),
            visual: await names(engine.pages.contents(input.visual).session),
            workspace: await names(session.defaultSession),
            profile: engine.profile(),
          }
        },
        { visual: "ses_w_visual" },
      )
      const smoke = (list) => list.filter((name) => name.includes("smoke_"))
      assert.equal(smoke(seen.web).length, 2, `the web partition: ${JSON.stringify(seen.web)}`)
      assert.deepEqual(smoke(seen.visual), [], "a visual partition sees the web cookies")
      assert.deepEqual(smoke(seen.workspace), [], "the workspace session sees the web cookies")
      const folder = path.join(userData, "Partitions", "openscience-web")
      const written = await stat(folder).then(
        () => true,
        () => false,
      )
      if (seen.profile.persistent) assert.equal(written, true, `${folder} is missing with a persistent partition`)
      else assert.equal(written, false, `${folder} was written although the partition is in memory`)
      Object.assign(cookieRun, { ran: true, profile: seen.profile })
      await forget(sessionID)
      return `branch: ${seen.profile.persistent ? "persistent" : "in memory"} (store ${seen.profile.backend}); web ${JSON.stringify(smoke(seen.web))}; visual ${JSON.stringify(seen.visual)}; workspace ${JSON.stringify(seen.workspace)}; Partitions/openscience-web ${written ? "exists" : "absent"}`
    },
  )

  // --- [w3] ------------------------------------------------------------------
  await debugCheck(
    "[w3] an unapproved host waits for confirm (deny leaves the tab unloaded), blocked is refused, a redirect to an unapproved host pauses, a Network-listed host and a sibling of an approved origin stay unapproved, loopback names and 127.0.0.1 are refused, and an OOPIF that moved to an unapproved site takes no input",
    async () => {
      const sessionID = "ses_w3"
      const notes = []
      await step("unapproved, allowed", async () => {
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://other.smoke.test/allowed",
          sites: sites(),
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.host]),
          [["site", "other.smoke.test"]],
          JSON.stringify(result),
        )
        await pause(500)
        assert.equal((await hits("other.smoke.test")).length, 0, "other.smoke.test was fetched before the confirm")
        const confirmed = await ok(sessionID, projectA, "browser_confirm", {
          id: result.pending[0].id,
          allow: true,
          sites: sites(),
        })
        assert.equal(confirmed.url, "https://other.smoke.test/allowed", JSON.stringify(confirmed))
        notes.push(`unapproved: pending site, nothing fetched, loaded ${confirmed.status ?? ""} after allow`)
      })
      await step("unapproved, denied", async () => {
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://other.smoke.test/denied",
          sites: sites(),
          newTab: true,
        })
        assert.equal(result.pending?.[0]?.kind, "site", JSON.stringify(result))
        const denied = await ok(sessionID, projectA, "browser_confirm", {
          id: result.pending[0].id,
          allow: false,
          sites: sites(),
          tab: result.tab,
        })
        await pause(500)
        // A refused load may commit Chromium's error page at the address: what counts is that nothing came from the site.
        const title = await engine(
          (_electron, input) =>
            globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab).getTitle(),
          { sessionID, tab: result.tab },
        )
        assert.notEqual(title, "Denied", JSON.stringify(denied))
        assert.ok(
          !(await hits("other.smoke.test")).some((hit) => hit.url.endsWith("/denied")),
          "the denied page was fetched",
        )
        notes.push(`denied: nothing fetched, the tab shows "${title}" at "${await tabURL(sessionID, result.tab)}"`)
      })
      await step("blocked", async () => {
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://blocked.smoke.test/",
          sites: sites(),
          newTab: true,
        })
        assert.deepEqual(result.refused, { reason: "blocked", host: "blocked.smoke.test" }, JSON.stringify(result))
        assert.equal((await hits("blocked.smoke.test")).length, 0, "the blocked host was fetched")
        notes.push(`blocked: ${JSON.stringify(result.refused)}`)
      })
      await step("redirect", async () => {
        const before = (await hits("other.smoke.test")).length
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://docs.smoke.test/redirect",
          sites: sites(),
          newTab: true,
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.host, item.url]),
          [["site", "other.smoke.test", "https://other.smoke.test/landed"]],
          JSON.stringify(result),
        )
        await pause(300)
        // Electron's intercepted-protocol path (the fixture) runs the handler for a redirect hop before the
        // web request hook decides; the network stack is checked below, through a proxy.
        const early = (await hits("other.smoke.test")).length - before
        await denyAll(sessionID, result)
        await pause(1_500)
        notes.push(
          `redirect docs → other (https fixture): paused as a site pending${early ? ` (the fixture's handler saw the hop ${early}x: Electron's intercept path)` : ", target not fetched"}`,
        )
      })
      await step("redirect over the network stack", async () => {
        // Plain http through a local proxy: Chromium's own loader and redirect handling, not the fixture's intercept.
        // On an explicit port, which HTTPS-Upgrades leaves alone: upgraded, the https request
        // follows from the network service and never reaches the fixture's protocol handler
        // (it would connect to the fixture's placeholder address and wait there).
        const proxied = []
        const proxy = createServer((request, response) => {
          proxied.push(`${request.method} ${request.url}`)
          const url = new URL(request.url)
          if (url.host === "docs.smoke.test:8080" && url.pathname === "/redirect") {
            response.writeHead(302, { location: "http://other.smoke.test:8080/landed" })
            return response.end()
          }
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          response.end(html("Proxied", "<p>proxied</p>"))
        })
        await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve))
        await engine(
          (_electron, port) =>
            globalThis.__visualSmoke.engine().web.session.setProxy({ proxyRules: `http=127.0.0.1:${port}` }),
          proxy.address().port,
        )
        try {
          const lists = sites({ origins: ["http://docs.smoke.test:8080"] })
          const result = await ok(sessionID, projectA, "browser_open", {
            url: "http://docs.smoke.test:8080/redirect",
            sites: lists,
            newTab: true,
          })
          assert.deepEqual(
            result.pending?.map((item) => [item.kind, item.host, item.url]),
            [["site", "other.smoke.test", "http://other.smoke.test:8080/landed"]],
            `${JSON.stringify(result)}; proxied ${JSON.stringify(proxied)}`,
          )
          await pause(500)
          assert.deepEqual(
            proxied.filter((line) => line.includes("other.smoke.test")),
            [],
            `the redirect target was requested before the confirm: ${JSON.stringify(proxied)}`,
          )
          await denyAll(sessionID, { pending: result.pending })
          await pause(500)
          assert.deepEqual(
            proxied.filter((line) => line.includes("other.smoke.test")),
            [],
            "the denied hop was requested",
          )
          notes.push(
            `redirect over the network stack (proxy saw ${JSON.stringify(proxied)}): paused, the hop never requested`,
          )
        } finally {
          await engine(() => globalThis.__visualSmoke.engine().web.session.setProxy({ mode: "system" }))
          proxy.close()
          await pause(1_500)
        }
      })
      await step("an upgraded address whose https never answers falls back to http, asked about", async () => {
        // HTTPS-Upgrades over the network stack: the https request goes through a local proxy
        // that takes the CONNECT and never answers (a port 443 that drops packets). After
        // UPGRADE_STALL_MS the tab stops it and loads the http address, which the gate holds as
        // an insecure site's question, well before the command's own 30 s.
        const connects = []
        const held = []
        const proxy = createServer((request, response) => {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          response.end(html("Plain http", "<p>plain http</p>"))
        })
        proxy.on("connect", (request, socket) => {
          connects.push(request.url)
          held.push(socket)
        })
        await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve))
        await engine(
          (_electron, port) =>
            globalThis.__visualSmoke
              .engine()
              .web.session.setProxy({ proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}` }),
          proxy.address().port,
        )
        try {
          const started = Date.now()
          const result = await ok(sessionID, projectA, "browser_open", {
            url: "http://stall.smoke.test/page",
            sites: sites({ origins: ["https://stall.smoke.test"] }),
            newTab: true,
          })
          const took = Date.now() - started
          assert.ok(
            connects.some((target) => target.startsWith("stall.smoke.test:443")),
            `the https upgrade never reached the proxy: ${JSON.stringify(connects)}; ${JSON.stringify(result)}`,
          )
          assert.deepEqual(
            result.pending?.map((item) => [item.kind, item.host, item.url, item.insecure === true]),
            [["site", "stall.smoke.test", "http://stall.smoke.test/page", true]],
            `${took} ms: ${JSON.stringify(result)}`,
          )
          assert.ok(took >= 2_500 && took < 15_000, `the fallback came after ${took} ms`)
          await denyAll(sessionID, result)
          notes.push(
            `stalled https upgrade: CONNECT ${connects.join(", ")} unanswered; insecure http question after ${took} ms`,
          )
        } finally {
          for (const socket of held) socket.destroy()
          await engine(() => globalThis.__visualSmoke.engine().web.session.setProxy({ mode: "system" }))
          proxy.close()
          await pause(1_000)
        }
      })
      await step("Network list", async () => {
        // The backend's own lists: its Network allow-list names net.smoke.test, its browser settings do not.
        const base = `http://127.0.0.1:${sidecarPort}`
        const headers = {
          "Content-Type": "application/json",
          "x-openscience-directory": projectA,
          ...(sidecarEnv.OPENSCIENCE_AUTH_TOKEN
            ? { Authorization: `Bearer ${sidecarEnv.OPENSCIENCE_AUTH_TOKEN}` }
            : {}),
        }
        const put = await fetch(`${base}/settings/network`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ allowlistEnabled: true, enabled: [], custom: ["net.smoke.test"] }),
        })
        assert.equal(put.status, 200, `PUT /settings/network: ${put.status} ${await put.text()}`)
        const browser = await (await fetch(`${base}/settings/browser`, { headers })).json()
        // As Sites.fromSettings builds them (backend/cli/src/browser/sites.ts).
        const lists = {
          origins: browser.state.sites.filter((site) => !site.subdomains).map((site) => site.origin),
          domains: browser.state.sites.filter((site) => site.subdomains).map((site) => site.origin),
          blocked: browser.blocked,
        }
        assert.ok(
          ![...lists.origins, ...lists.domains].some((entry) => entry.includes("net.smoke.test")),
          JSON.stringify(lists),
        )
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://net.smoke.test/",
          sites: lists,
          newTab: true,
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.host]),
          [["site", "net.smoke.test"]],
          JSON.stringify(result),
        )
        await denyAll(sessionID, result)
        notes.push(`net.smoke.test in the Network list, browser lists ${JSON.stringify(lists)}: pending site`)
      })
      await step("approved origin's sibling", async () => {
        const lists = { origins: ["https://accounts.smoke.test"], domains: [], blocked: [] }
        const result = await ok(sessionID, projectA, "browser_open", {
          url: "https://docs.smoke.test/",
          sites: lists,
          newTab: true,
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.host]),
          [["site", "docs.smoke.test"]],
          JSON.stringify(result),
        )
        await denyAll(sessionID, result)
        notes.push("origins [https://accounts.smoke.test]: docs.smoke.test pending")
      })
      await forget(sessionID)
      await step("loopback", async () => {
        const named = await command("ses_w3_loop", projectA, "browser_open", {
          url: "https://loopback.smoke.test/",
          sites: sites({ origins: ["https://loopback.smoke.test"] }),
        })
        assert.notEqual(named.status, 200, `loopback.smoke.test opened: ${JSON.stringify(named.body)}`)
        const literal = await command("ses_w3_loop", projectA, "browser_open", {
          url: `http://127.0.0.1:${canaryPort}/`,
          sites: sites({ origins: [`http://127.0.0.1:${canaryPort}`] }),
        })
        assert.equal(literal.status, 500, JSON.stringify(literal.body))
        assert.deepEqual(
          (await hits("loopback.smoke.test")).map((hit) => hit.url),
          [],
          "the fixture answered loopback.smoke.test",
        )
        assert.deepEqual(canaryHits, [], "a request reached the local server")
        notes.push(
          `loopback.smoke.test (approved, resolves to 127.0.0.1): ${named.status} ${named.body.error}; 127.0.0.1: ${literal.body.error}`,
        )
      })
      await forget("ses_w3_loop")
      await step("OOPIF moved to an unapproved site", async () => {
        const id = "ses_w3_frame"
        const lists = sites({ origins: ["https://host.cross.test", "https://a.smoke.test"] })
        const opened = await ok(id, projectA, "browser_open", { url: "https://host.cross.test/oopif", sites: lists })
        const frameURL = () =>
          engine(
            (_electron, input) => {
              const contents = globalThis.__visualSmoke.engine().web.pages.contents(input.id, input.tab)
              const frame = contents.mainFrame.frames[0]
              return frame ? { url: frame.url, oopif: frame.processId !== contents.mainFrame.processId } : undefined
            },
            { id, tab: opened.tab },
          )
        const first = await until(frameURL, (frame) => frame?.url === "https://a.smoke.test/frame")
        // The case is about an out-of-process frame: an in-process one would not test the child session path.
        assert.equal(first?.oopif, true, `a.smoke.test is not out of process: ${JSON.stringify(first)}`)
        const point = { x: 200, y: 180 }
        const control = await ok(id, projectA, "browser_act", {
          point,
          act: { kind: "click", label: "Click the frame" },
          sites: lists,
        })
        assert.equal(
          control.refused,
          undefined,
          `input into the approved frame was refused: ${JSON.stringify(control)}`,
        )
        // After the act's agent window has closed: the frame moves by itself, not as the agent's doing.
        await pause(1_500)
        await inTab(id, opened.tab, `document.getElementById("inner").contentWindow.postMessage("go", "*")`)
        const moved = await until(frameURL, (frame) => frame?.url === "https://b.smoke.test/frame")
        assert.equal(moved?.url, "https://b.smoke.test/frame", JSON.stringify(moved))
        assert.equal(moved?.oopif, true, `b.smoke.test is not out of process: ${JSON.stringify(moved)}`)
        const refused = await ok(id, projectA, "browser_act", {
          point,
          act: { kind: "click", label: "Click the frame" },
          sites: lists,
        })
        assert.deepEqual(
          refused.refused,
          { reason: "unapproved", host: "b.smoke.test", origin: "https://b.smoke.test" },
          JSON.stringify(refused),
        )
        await forget(id)
        notes.push(
          `frame a.smoke.test (out of process: ${first?.oopif}) took a click; after it moved to b.smoke.test (out of process: ${moved?.oopif}) input was refused ${JSON.stringify(refused.refused)}`,
        )
      })
      return notes.join("; ")
    },
  )

  // --- [w4] ------------------------------------------------------------------
  await debugCheck(
    "[w4] a POST submit, a password field, a .desktop download and an upload pause or refuse; a GET search does not; the download is *.desktop.download under sources/; an approved PDF saves at once; timer downloads after an agent click are cancelled with a pane line; an off-screen password is not counted; a parked tab's autofocused password refuses typing; the person's own download under take-over goes to Downloads",
    async () => {
      const sessionID = "ses_w4"
      const notes = []
      const opened = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/forms",
        sites: sites(),
      })
      const tab = opened.tab
      await step("POST", async () => {
        await ok(sessionID, projectA, "browser_act", {
          selector: "#q",
          act: { kind: "type", label: "Type", text: "hello" },
          sites: sites(),
        })
        const result = await ok(sessionID, projectA, "browser_act", {
          selector: "#post-go",
          act: { kind: "click", label: "Send" },
          sites: sites(),
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.method, item.host]),
          [["submit", "POST", "docs.smoke.test"]],
          JSON.stringify(result),
        )
        assert.ok(!(await hits("docs.smoke.test")).some((hit) => hit.method === "POST"), "the POST reached the site")
        await denyAll(sessionID, result)
        await pause(300)
        assert.ok(
          !(await hits("docs.smoke.test")).some((hit) => hit.method === "POST"),
          "the denied POST reached the site",
        )
        notes.push("POST: pending submit, denied, never sent")
      })
      await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/forms", sites: sites(), tab })
      await step("password", async () => {
        const reply = await command(sessionID, projectA, "browser_act", {
          selector: "#pw",
          act: { kind: "type", label: "Type", text: "hunter2" },
          sites: sites(),
        })
        assert.equal(reply.status, 500, JSON.stringify(reply.body))
        assert.equal(reply.body.error, PASSWORD_COPY)
        notes.push("password: refused")
      })
      await step("GET search", async () => {
        await ok(sessionID, projectA, "browser_act", {
          selector: "#sq",
          act: { kind: "type", label: "Type", text: "graphene" },
          sites: sites(),
        })
        const result = await ok(sessionID, projectA, "browser_act", {
          selector: "#search-go",
          act: { kind: "click", label: "Search" },
          sites: sites(),
        })
        assert.equal(result.pending, undefined, JSON.stringify(result))
        const url = await until(
          () => tabURL(sessionID, tab),
          (value) => value?.startsWith("https://docs.smoke.test/search"),
        )
        assert.equal(url, "https://docs.smoke.test/search?q=graphene")
        notes.push(`GET search: no pending, loaded ${url}`)
      })
      await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/forms", sites: sites(), tab })
      await step("upload", async () => {
        const result = await ok(sessionID, projectA, "browser_upload", {
          selector: "#file",
          file: path.join(projectA, "data", "upload.txt"),
          sites: sites(),
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.host, item.file?.name, item.file?.size]),
          [["upload", "docs.smoke.test", "upload.txt", 13]],
          JSON.stringify(result),
        )
        assert.equal(
          await inTab(sessionID, tab, `document.getElementById("file").files.length`),
          0,
          "the file was set before the confirm",
        )
        await ok(sessionID, projectA, "browser_confirm", { id: result.pending[0].id, allow: true, sites: sites() })
        const name = await inTab(sessionID, tab, `document.getElementById("file").files[0]?.name ?? null`)
        assert.equal(name, "upload.txt")
        const sent = await ok(sessionID, projectA, "browser_act", {
          selector: "#upload-go",
          act: { kind: "click", label: "Upload" },
          sites: sites(),
        })
        assert.equal(sent.pending?.[0]?.kind, "submit", JSON.stringify(sent))
        await denyAll(sessionID, sent)
        notes.push("upload: pending upload, set only after allow; its POST pending too")
      })
      await step("approved PDF", async () => {
        const result = await ok(sessionID, projectA, "browser_download", {
          url: "https://docs.smoke.test/paper.pdf",
          sites: sites(),
        })
        assert.equal(result.pending, undefined, JSON.stringify(result))
        assert.deepEqual(
          result.saved?.map((file) => path.resolve(projectA, file)),
          [path.join(projectA, "sources", "paper.pdf")],
          JSON.stringify(result),
        )
        const saved = await stat(path.join(projectA, "sources", "paper.pdf"))
        assert.ok(saved.size > 3_000_000, `paper.pdf is ${saved.size} bytes`)
        assert.equal((await readFile(path.join(projectA, "sources", "paper.pdf"))).subarray(0, 5).toString(), "%PDF-")
        notes.push(`PDF: saved sources/paper.pdf (${saved.size} B) with no pending`)
      })
      await step(".desktop download", async () => {
        const result = await ok(sessionID, projectA, "browser_download", {
          url: "https://docs.smoke.test/file.desktop",
          sites: sites(),
        })
        assert.deepEqual(
          result.pending?.map((item) => [item.kind, item.file?.name]),
          [["download", "launch.desktop.download"]],
          JSON.stringify(result),
        )
        assert.ok(
          !(await readdir(path.join(projectA, "sources"))).some((name) => name.startsWith("launch")),
          "saved before the confirm",
        )
        const allowed = await ok(sessionID, projectA, "browser_confirm", {
          id: result.pending[0].id,
          allow: true,
          sites: sites(),
        })
        assert.deepEqual(
          allowed.saved?.map((file) => path.resolve(projectA, file)),
          [path.join(projectA, "sources", "launch.desktop.download")],
          JSON.stringify(allowed),
        )
        assert.match(
          await readFile(path.join(projectA, "sources", "launch.desktop.download"), "utf8"),
          /\[Desktop Entry\]/,
        )
        notes.push("desktop: pending download, saved as sources/launch.desktop.download after allow")
      })
      await step("off-screen password", async () => {
        await ok(sessionID, projectA, "browser_open", {
          url: "https://docs.smoke.test/password-offscreen",
          sites: sites(),
          tab,
        })
        const off = await ok(sessionID, projectA, "browser_read", { sites: sites() })
        await ok(sessionID, projectA, "browser_open", {
          url: "https://docs.smoke.test/password-onscreen",
          sites: sites(),
          tab,
        })
        const on = await ok(sessionID, projectA, "browser_read", { sites: sites() })
        assert.equal(off.data.signIn.password, false, JSON.stringify(off.data))
        assert.ok(
          off.data.fields.some((field) => field.type === "password"),
          "the off-screen field is not listed",
        )
        assert.equal(on.data.signIn.password, true, JSON.stringify(on.data))
        notes.push("off-screen password: listed as a field, signIn.password false (on screen: true)")
      })
      await step("parked autofocused password", async () => {
        const parked = await ok(sessionID, projectA, "browser_open", {
          url: "https://docs.smoke.test/autofocus",
          sites: sites(),
          newTab: true,
        })
        const attached = await engine(
          (_electron, input) => globalThis.__visualSmoke.engine().web.pages.isAttached(input.sessionID, input.tab),
          { sessionID, tab: parked.tab },
        )
        assert.equal(attached, false, "the tab is shown, not parked")
        const reply = await command(sessionID, projectA, "browser_act", {
          tab: parked.tab,
          act: { kind: "type", label: "Type", text: "hunter2" },
          sites: sites(),
        })
        assert.equal(reply.status, 500, JSON.stringify(reply.body))
        assert.equal(reply.body.error, PASSWORD_COPY)
        notes.push("parked tab, autofocused password, type with no selector: refused")
      })
      await forget(sessionID)
      await step("timer downloads", async () => {
        const id = "ses_w4_timer"
        const timer = await ok(id, projectA, "browser_open", { url: "https://docs.smoke.test/timer", sites: sites() })
        await show(id)
        await clearPushes()
        const lines = []
        for (const button of ["#later", "#later-popup"]) {
          const result = await ok(id, projectA, "browser_act", {
            selector: button,
            act: { kind: "click", label: "Later" },
            sites: sites(),
          })
          assert.equal(result.pending, undefined, JSON.stringify(result))
          const pushed = await until(
            async () => (await pushes(id)).filter((state) => state.download),
            (list) => list.length > lines.length,
            10_000,
          )
          assert.ok(pushed.length > lines.length, `no pane line for the ${button} download`)
          const line = pushed.at(-1).download
          assert.deepEqual(
            { ok: line.ok, error: line.error },
            { ok: false, error: "unconfirmed" },
            JSON.stringify(line),
          )
          lines.push(line)
        }
        const kept = [...(await readdir(downloads)), ...(await readdir(path.join(projectA, "sources")))].filter(
          (name) => name.startsWith("launch") && name !== "launch.desktop.download",
        )
        assert.deepEqual(kept, [], "a timer download was saved")
        const popupTab = lines[1].tab
        notes.push(
          `timer downloads: both cancelled, pane lines ${JSON.stringify(lines)}${popupTab && popupTab !== timer.tab ? " (the second from the pop-up tab)" : ""}`,
        )
        await show(undefined)
        await forget(id)
      })
      await step("the person's own download under take-over", async () => {
        const id = "ses_w4_person"
        const page = await ok(id, projectA, "browser_open", { url: "https://docs.smoke.test/forms", sites: sites() })
        await show(id)
        await engine((_electron, sessionID) => globalThis.__visualSmoke.engine().takeOver(sessionID), id)
        await clearPushes()
        await pause(300)
        await personClick(id, page.tab, "#dl")
        const pushed = await until(
          async () => (await pushes(id)).filter((state) => state.download),
          (list) => list.length > 0,
          10_000,
        )
        await engine((_electron, sessionID) => globalThis.__visualSmoke.engine().handBack(sessionID), id)
        await show(undefined)
        assert.equal(pushed.length, 1, "no pane line for the person's download")
        const line = pushed[0].download
        assert.equal(line.ok, true, JSON.stringify(line))
        assert.equal(line.path, path.join(await realpath(downloads), "launch.desktop.download"))
        assert.match(await readFile(line.path, "utf8"), /\[Desktop Entry\]/)
        await forget(id)
        notes.push(`person's download: ${line.path}, no prompt`)
      })
      return notes.join("; ")
    },
  )

  await debugCheck("[w12] person search, direct navigation and history in the same tab", async () => {
    const sessionID = "ses_w_address"
    const act = (action, args) =>
      engine(
        (_electron, input) => globalThis.__visualSmoke.engine().browse(input.sessionID, input.action, input.args),
        { sessionID, action, args },
      )
    const query = "galaxy rotation & redshift"
    const url = "https://www.google.com/search?q=galaxy+rotation+%26+redshift"
    const { tab } = await act("open_address", { url: query })
    const visit = async (expected) => {
      assert.equal(
        await until(
          () => tabURL(sessionID, tab),
          (actual) => actual === expected,
        ),
        expected,
      )
    }
    try {
      await visit(url)
      await show(sessionID)
      assert.equal(
        await until(
          () => inTab(sessionID, tab, "document.readyState"),
          (value) => value === "complete",
        ),
        "complete",
      )
      await act("find", { tab, text: "results" })
      const match = await until(
        async () => (await pushes(sessionID)).findLast((state) => state.find?.final),
        (state) => !!state,
      )
      assert.equal(match?.find?.matches, 1, "the native page should find the fixture passage")
      assert.equal(match.find.active, 1)
      assert.equal(JSON.stringify(match.find).includes("results"), false)
      await act("stop_find", { tab })
      assert.ok((await pushes(sessionID)).some((state) => state.closeFind))
      const percentage = async () => {
        const current = (await pushes(sessionID)).at(-1)?.web.tabs.find((item) => item.id === tab)
        return current?.loading ? undefined : current?.zoom
      }
      // Find works while the agent is idle. Zoom changes input coordinates
      // and requires an explicit takeover, even on a page the person opened.
      assert.equal((await pushes(sessionID)).at(-1)?.control, "agent")
      await assert.rejects(act("zoom", { tab, direction: "in" }), /while you have control/)
      assert.equal(await percentage(), 100)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      assert.equal((await pushes(sessionID)).at(-1)?.control, "person")
      await act("zoom", { tab, direction: "in" })
      assert.equal(await until(percentage, (value) => value === 110), 110)
      assert.equal(
        await engine(
          (_electron, input) =>
            globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab).getZoomMode(),
          { sessionID, tab },
        ),
        "isolated",
      )
      await act("navigate", { tab, url: "docs.smoke.test/cursor" })
      await visit("https://docs.smoke.test/cursor")
      await act("back", { tab })
      await visit(url)
      await act("forward", { tab })
      await visit("https://docs.smoke.test/cursor")
      await act("reload", { tab })
      assert.ok((await hits("www.google.com")).some((hit) => hit.url === url))
      assert.equal(await until(percentage, (value) => value === 110), 110, "the person's zoom must survive navigation")
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      assert.equal(await until(percentage, (value) => value === 100), 100)
      assert.equal((await pushes(sessionID)).at(-1)?.control, "agent")
      return "Search and history reached the local fixtures. Hand-back reset isolated page zoom."
    } finally {
      await show()
      await forget(sessionID)
    }
  })

  // --- [w5] ------------------------------------------------------------------
  await debugCheck(
    "[w5] take over: the person's navigate to an unapproved host loads with no pending and browser_read is refused with 409; hand back: the agent's next action is admitted",
    async () => {
      const sessionID = "ses_w5"
      const opened = await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/", sites: sites() })
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      await engine(
        (_electron, input) =>
          globalThis.__visualSmoke
            .engine()
            .browse(input.sessionID, "navigate", { tab: input.tab, url: "https://other.smoke.test/person" }),
        { sessionID, tab: opened.tab },
      )
      const url = await until(
        () => tabURL(sessionID, opened.tab),
        (value) => value === "https://other.smoke.test/person",
      )
      assert.equal(url, "https://other.smoke.test/person", "the person's page did not load")
      const pending = await engine((_electron, id) => globalThis.__visualSmoke.engine().web.gate.take(id), sessionID)
      assert.deepEqual(pending, [], "the person's navigate left a pending item")
      const read = await command(sessionID, projectA, "browser_read", { sites: sites() })
      assert.equal(read.status, 409, JSON.stringify(read.body))
      assert.deepEqual(read.body, { ok: false, refused: "person" })
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      const next = await command(sessionID, projectA, "browser_read", { sites: sites() })
      assert.equal(next.status, 200, JSON.stringify(next.body))
      // A deliberate HTTPS visit approves this exact origin for this conversation.
      // It becomes visible to the agent only after the person hands back.
      assert.equal(next.body.result.refused, undefined)
      assert.deepEqual(next.body.result.personSites, ["https://other.smoke.test"])
      const back = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/",
        sites: sites(),
        tab: opened.tab,
      })
      assert.equal(back.url, "https://docs.smoke.test/")
      await forget(sessionID)
      return `the person loaded ${url} with no pending; read under take-over 409 ${JSON.stringify(read.body)}; after hand-back read 200 for the exact person-approved site and open 200`
    },
  )

  // --- [w6] ------------------------------------------------------------------
  await debugCheck(
    "[w6] a visual's outside link the person clicks pushes the full URL (agent: false), _blank too; one an agent act clicks waits for visual_link and then carries agent: true; a script's location = pushes nothing and the visual stays",
    async () => {
      const sessionID = "ses_w_visual"
      const full = "https://docs.smoke.test/paper?q=graphene%20oxide&year=2024"
      const blankURL = "https://docs.smoke.test/blank?q=perovskite"
      await show(sessionID)
      const linkPushes = async () => (await pushes(sessionID)).filter((state) => state.link).map((state) => state.link)
      const visualURL = () =>
        engine((_electron, id) => globalThis.__visualSmoke.engine().pages.contents(id).getURL(), sessionID)
      // Each case starts from the visual freshly loaded, with its navigations recorded.
      const fresh = async () => {
        await engine((_electron, id) => globalThis.__visualSmoke.engine().browse(id, "dismiss_link"), sessionID).catch(
          () => undefined,
        )
        await ok(sessionID, projectA, "open", { file: visualFile })
        await until(visualURL, (url) => url.startsWith("openscience-visual:"), 5_000)
        await pause(500)
        await engine((_electron, id) => {
          const page = globalThis.__visualSmoke.engine().pages.contents(id)
          const log = (globalThis.__w6navigations = [])
          if (!page.__w6) {
            page.__w6 = true
            page.on("did-start-navigation", (event) => {
              if (event.isMainFrame && /^https?:/.test(event.url)) globalThis.__w6navigations.push(event.url)
            })
          }
          return log.length
        }, sessionID)
        // The page's own state, to see that it stays (no error page, no reload).
        await engine(
          (_electron, id) =>
            globalThis.__visualSmoke.engine().pages.contents(id).executeJavaScript(`window.__w6state = "kept"; 1`),
          sessionID,
        )
        await clearPushes()
      }
      const navigations = () => engine(() => globalThis.__w6navigations.slice())
      const state = () =>
        engine(
          (_electron, id) =>
            globalThis.__visualSmoke
              .engine()
              .pages.contents(id)
              .executeJavaScript(`window.__w6state ?? null`)
              .catch((error) => `unreadable: ${error.message}`),
          sessionID,
        )
      const center = (selector) =>
        engine(
          (_electron, input) =>
            globalThis.__visualSmoke
              .engine()
              .pages.contents(input.sessionID)
              .executeJavaScript(
                `(() => { const r = document.querySelector(${JSON.stringify(input.selector)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`,
              ),
          { sessionID, selector },
        )
      // The person's click: a mouse press and release through the DevTools Protocol, outside any agent act.
      const cdpClick = async (selector) => {
        const point = await center(selector)
        await engine(
          async (_electron, input) => {
            const dbg = globalThis.__visualSmoke.engine().pages.contents(input.sessionID).debugger
            const attachedBefore = dbg.isAttached()
            if (!attachedBefore) dbg.attach("1.3")
            try {
              for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
                await dbg.sendCommand("Input.dispatchMouseEvent", {
                  type,
                  x: input.point.x,
                  y: input.point.y,
                  button: type === "mouseMoved" ? "none" : "left",
                  buttons: type === "mousePressed" ? 1 : 0,
                  clickCount: type === "mouseMoved" ? 0 : 1,
                })
            } finally {
              if (!attachedBefore) dbg.detach()
            }
          },
          { sessionID, point },
        )
      }
      const cases = {}
      const failures = []
      const expect = (name, condition, detail) => {
        if (!condition) failures.push(`${name}: ${detail}`)
      }

      await fresh()
      await cdpClick("#out")
      let pushed = await until(linkPushes, (list) => list.length > 0, 3_000)
      cases.person = { pushed, navigated: await navigations(), url: await visualURL(), state: await state() }
      expect(
        "person click",
        JSON.stringify(pushed.at(-1)) === JSON.stringify({ url: full, agent: false }),
        `pushed ${JSON.stringify(pushed)}`,
      )
      expect(
        "person click",
        cases.person.url.startsWith("openscience-visual:"),
        `the visual went to ${cases.person.url} (main-frame navigations ${JSON.stringify(cases.person.navigated)})`,
      )

      await fresh()
      await cdpClick("#blank")
      pushed = await until(linkPushes, (list) => list.length > 0, 3_000)
      cases.blank = { pushed, navigated: await navigations(), url: await visualURL(), state: await state() }
      expect(
        "person _blank click",
        JSON.stringify(pushed.at(-1)) === JSON.stringify({ url: blankURL, agent: false }),
        `pushed ${JSON.stringify(pushed)}`,
      )
      expect(
        "person _blank click",
        cases.blank.url.startsWith("openscience-visual:"),
        `the visual went to ${cases.blank.url}`,
      )

      await fresh()
      const act = await command(sessionID, projectA, "act", {
        selector: "#out",
        act: { kind: "click", label: "Open the paper" },
      })
      await pause(1_500)
      const beforeAnswer = await linkPushes()
      const answered = await command(sessionID, projectA, "visual_link", { allow: true })
      pushed = await until(linkPushes, (list) => list.length > 0, 3_000)
      cases.agent = {
        act: act.status === 200 ? { outsideLink: act.body.result?.outsideLink } : act,
        beforeAnswer,
        answered: answered.body,
        pushed,
        navigated: await navigations(),
        url: await visualURL(),
        state: await state(),
      }
      expect(
        "agent act",
        act.status === 200 && act.body.result?.outsideLink === full,
        `act answered ${JSON.stringify(cases.agent.act)}`,
      )
      expect("agent act", beforeAnswer.length === 0, `pushed before visual_link: ${JSON.stringify(beforeAnswer)}`)
      expect(
        "agent act",
        JSON.stringify(answered.body?.result) === JSON.stringify({ shown: true }),
        `visual_link answered ${JSON.stringify(answered.body)}`,
      )
      expect(
        "agent act",
        JSON.stringify(pushed.at(-1)) === JSON.stringify({ url: full, agent: true }),
        `pushed after visual_link ${JSON.stringify(pushed)}`,
      )
      expect("agent act", cases.agent.url.startsWith("openscience-visual:"), `the visual went to ${cases.agent.url}`)

      await fresh()
      // Without a click: past Chromium's transient activation (5 s) after the last one.
      await pause(6_000)
      await engine(
        (_electron, id) =>
          globalThis.__visualSmoke
            .engine()
            .pages.contents(id)
            .executeJavaScript(`location = "https://docs.smoke.test/script?q=1"; 1`),
        sessionID,
      )
      await pause(1_500)
      cases.script = {
        pushed: await linkPushes(),
        navigated: await navigations(),
        url: await visualURL(),
        state: await state(),
      }
      expect("script location =", cases.script.pushed.length === 0, `pushed ${JSON.stringify(cases.script.pushed)}`)
      expect(
        "script location =",
        cases.script.url.startsWith("openscience-visual:"),
        `the visual went to ${cases.script.url}`,
      )

      for (const [name, entry] of Object.entries(cases))
        expect(name, entry.state === "kept", `the page lost its state (${JSON.stringify(entry.state)})`)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().browse(id, "dismiss_link"), sessionID).catch(
        () => undefined,
      )
      await ok(sessionID, projectA, "open", { file: visualFile })
      await show(undefined)
      const summary = JSON.stringify(cases)
      if (failures.length) throw new Error(`${failures.join("; ")} | cases ${summary}`)
      return summary
    },
  )

  // --- [w7] ------------------------------------------------------------------
  await debugCheck(
    "[w7] a pop-up becomes a website tab whose opener hears it, one opened in an agent act is held like its opener, its preferences are the tabs' own, window.close() removes its tab; camera, geolocation, notifications and local-network requests are denied; a client certificate request picks none",
    async () => {
      const sessionID = "ses_w7"
      const notes = []
      const opener = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/popup-opener",
        sites: sites(),
      })
      const result = await ok(sessionID, projectA, "browser_act", {
        selector: "#open",
        act: { kind: "click", label: "Sign in" },
        sites: sites(),
      })
      // The pop-up's first request may reach the gate just after the act settled: then the next command carries it.
      let held = result.pending
      let heldOn = "the act's result"
      if (!held?.length) {
        const next = await ok(sessionID, projectA, "browser_read", { tab: opener.tab, sites: sites() })
        held = next.pending
        heldOn = "the next command's result (browser_read)"
      }
      result.pending = held
      assert.deepEqual(
        result.pending?.map((item) => [item.kind, item.host]),
        [["site", "login.smoke.test"]],
        JSON.stringify(result),
      )
      const list = await tabs(sessionID)
      assert.equal(list.length, 2, `tabs: ${JSON.stringify(list)}`)
      const popup = list.find((entry) => entry.id !== opener.tab)
      await pause(300)
      assert.equal((await hits("login.smoke.test")).length, 0, "the pop-up loaded before the confirm")
      notes.push(`the agent's click opened tab ${popup.id}, held: pending site login.smoke.test in ${heldOn}`)
      await ok(sessionID, projectA, "browser_confirm", { id: result.pending[0].id, allow: true, sites: sites() })
      const heard = await until(
        () => inTab(sessionID, opener.tab, "window.messages"),
        (messages) => messages.length > 0,
      )
      assert.deepEqual(heard, [{ data: "from-popup", origin: "https://login.smoke.test" }], JSON.stringify(heard))
      notes.push(`after allow the opener heard ${JSON.stringify(heard)}`)
      const preferencesOf = (tab) =>
        engine(
          (_electron, input) => {
            const prefs = globalThis.__visualSmoke
              .engine()
              .web.pages.contents(input.sessionID, input.tab)
              .getLastWebPreferences()
            return {
              sandbox: prefs.sandbox,
              contextIsolation: prefs.contextIsolation,
              nodeIntegration: prefs.nodeIntegration === true,
              nodeIntegrationInSubFrames: prefs.nodeIntegrationInSubFrames === true,
              webviewTag: prefs.webviewTag === true,
              preload: prefs.preload ? prefs.preload : null,
              // Electron 44's getLastWebPreferences does not report spellcheck: noted, not asserted.
              spellcheck: "spellcheck" in prefs ? prefs.spellcheck : "not reported",
            }
          },
          { sessionID, tab },
        )
      const preferences = await preferencesOf(popup.id)
      const openerPreferences = await preferencesOf(opener.tab)
      const { spellcheck, ...asserted } = preferences
      assert.deepEqual(asserted, {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        preload: null,
      })
      assert.deepEqual(preferences, openerPreferences, "the pop-up's preferences differ from its opener's")
      assert.ok(spellcheck === false || spellcheck === "not reported", `spellcheck ${spellcheck}`)
      notes.push(`pop-up preferences ${JSON.stringify(preferences)}`)
      await engine(
        (_electron, input) => {
          const contents = globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab)
          globalThis.__w7close = []
          for (const name of ["close", "destroyed", "render-process-gone"])
            contents.on(name, () => globalThis.__w7close.push(name))
        },
        { sessionID, tab: popup.id },
      )
      const closing = await inTab(
        sessionID,
        popup.id,
        "({ opener: Boolean(window.opener), history: history.length, closed: (window.close(), window.closed) })",
      )
      const after = await until(
        () => tabs(sessionID),
        (entries) => entries.length === 1,
      )
      const closeEvents = await engine(() => globalThis.__w7close)
      const popupState = await engine(
        (_electron, input) => {
          const contents = globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab)
          return contents ? { destroyed: contents.isDestroyed(), url: contents.getURL() } : "no contents"
        },
        { sessionID, tab: popup.id },
      )
      // A failure here is recorded and the rest still runs: the lingering tab is closed by the agent's tabs op.
      const failures = []
      if (JSON.stringify(after.map((entry) => entry.id)) !== JSON.stringify([opener.tab])) {
        failures.push(
          `window.close() left the pop-up's tab: tabs ${JSON.stringify(after)}; in the page ${JSON.stringify(closing)}; contents events ${JSON.stringify(closeEvents)}; pop-up contents ${JSON.stringify(popupState)}`,
        )
        const closed = await command(sessionID, projectA, "browser_tabs", {
          op: "close",
          tab: popup.id,
          sites: sites(),
        })
        if (closed.status !== 200) {
          failures.push(`the agent's tabs close of that tab answered ${closed.status} ${JSON.stringify(closed.body)}`)
          await engine(
            (_electron, input) => globalThis.__visualSmoke.engine().web.pages.close(input.sessionID, input.tab),
            { sessionID, tab: popup.id },
          )
        }
        await ok(sessionID, projectA, "browser_tabs", { op: "switch", tab: opener.tab, sites: sites() })
      } else notes.push("window.close() removed its tab")
      await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/permissions",
        sites: sites(),
        tab: opener.tab,
      })
      const probe = await inTab(sessionID, opener.tab, "window.probe()", true)
      const summary = JSON.stringify(probe)
      // getUserMedia answers NotFoundError on a machine without a camera, so the permission state is what counts.
      assert.match(probe.camera, /^denied/, summary)
      assert.deepEqual(probe.queried, { camera: "denied", geolocation: "denied", notifications: "denied" }, summary)
      assert.match(probe.geolocation, /^denied/, summary)
      assert.equal(probe.notifications, "denied", summary)
      assert.ok(
        probe.localNetworkQuery === "denied" || probe.localNetworkQuery.startsWith("unknown permission"),
        summary,
      )
      assert.match(probe.localNetworkFetch, /^refused/, summary)
      assert.deepEqual(canaryHits, [], "a request reached the local server")
      notes.push(`permissions ${summary}`)
      const certificate = await engine(
        ({ app: electronApp }, input) => {
          const contents = globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab)
          let prevented = false
          let answered = "not answered"
          const event = { preventDefault: () => (prevented = true) }
          const list = [{ subjectName: "smoke", issuerName: "smoke", serialNumber: "01", data: "" }]
          electronApp.emit("select-client-certificate", event, contents, "https://docs.smoke.test/", list, (cert) => {
            answered = cert === undefined ? "none" : "a certificate"
          })
          return { prevented, answered }
        },
        { sessionID, tab: opener.tab },
      )
      assert.deepEqual(certificate, { prevented: true, answered: "none" })
      notes.push(`select-client-certificate (emitted for a website tab): ${JSON.stringify(certificate)}`)
      await forget(sessionID)
      if (failures.length) throw new Error(`${failures.join("; ")} | passed: ${notes.join("; ")}`)
      return notes.join("; ")
    },
  )

  // --- [w8] ------------------------------------------------------------------
  await debugCheck(
    "[w8] the sidecar's read of a file under Partitions/ is refused through the session API (a file beside it reads), and kernelSensitivePaths lists Partitions/",
    async () => {
      const partitions = path.join(userData, "Partitions")
      await writeFile(path.join(partitions, "w8-canary.txt"), "PARTITION SECRET")
      await writeFile(path.join(userData, "w8-control.txt"), "control")
      const base = `http://127.0.0.1:${sidecarPort}`
      const headers = {
        "Content-Type": "application/json",
        "x-openscience-directory": userData,
        ...(sidecarEnv.OPENSCIENCE_AUTH_TOKEN ? { Authorization: `Bearer ${sidecarEnv.OPENSCIENCE_AUTH_TOKEN}` } : {}),
      }
      const created = await fetch(`${base}/session`, { method: "POST", headers, body: "{}" })
      assert.equal(created.status, 200, `POST /session: ${created.status} ${await created.clone().text()}`)
      const session = await created.json()
      const read = async (file) => {
        const query = new URLSearchParams({ path: file, sessionID: session.id, directory: userData })
        const response = await fetch(`${base}/file/content?${query}`, { headers })
        return { status: response.status, text: (await response.text()).slice(0, 300) }
      }
      const control = await read(path.join(userData, "w8-control.txt"))
      assert.equal(control.status, 200, `the control file did not read: ${JSON.stringify(control)}`)
      const refused = await read(path.join(partitions, "w8-canary.txt"))
      assert.notEqual(refused.status, 200, `Partitions/ was read: ${JSON.stringify(refused)}`)
      assert.ok(!refused.text.includes("PARTITION SECRET"), "the secret came back")
      const relative = await read(path.join("Partitions", "w8-canary.txt"))
      assert.notEqual(relative.status, 200, `Partitions/ was read by a relative path: ${JSON.stringify(relative)}`)
      assert.equal(
        sidecarEnv.OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS,
        partitions,
        "the sidecar was not told where Partitions/ is",
      )
      // The list the sandboxed commands mask, computed by the backend's own code with the sidecar's environment.
      const cli = fileURLToPath(new URL("../../../backend/cli/", import.meta.url))
      const env = Object.fromEntries(
        Object.entries(sidecarEnv).filter(([name]) =>
          /^(PATH|HOME|XDG_CONFIG_HOME|OPENSCIENCE_(CONFIG|DATA)_DIR|OPENSCIENCE_TEST_HOME|OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS)$/.test(
            name,
          ),
        ),
      )
      const listed = JSON.parse(
        execFileSync(
          process.env.OPENSCIENCE_VISUAL_SMOKE_BUN ?? "bun",
          [
            "-e",
            `const { OpenScience } = await import("./src/openscience/index.ts"); console.log(JSON.stringify(OpenScience.kernelSensitivePaths()))`,
          ],
          { cwd: cli, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        )
          .trim()
          .split("\n")
          .at(-1),
      )
      assert.ok(listed.includes(partitions), `kernelSensitivePaths lacks ${partitions}`)
      const covered = listed.filter((entry) => entry.startsWith(userData) || entry === partitions)
      return `control read 200; Partitions/w8-canary.txt ${refused.status} ${refused.text.replace(/\s+/g, " ").slice(0, 160)}; by a relative path ${relative.status} ${relative.text.replace(/\s+/g, " ").slice(0, 120)}; kernelSensitivePaths (backend source, sidecar env) lists ${covered.map((entry) => path.relative(path.dirname(userData), entry)).join(", ")}`
    },
  )

  // --- [w9] ------------------------------------------------------------------
  await debugCheck(
    "[w9] take-over detaches the website tab's debugger, password tracking holds on a page loaded meanwhile, and hand-back attaches it again before the agent's next command",
    async () => {
      const sessionID = "ses_w9"
      const opened = await ok(sessionID, projectA, "browser_open", { url: "https://docs.smoke.test/", sites: sites() })
      const attached = () =>
        engine(
          (_electron, input) =>
            globalThis.__visualSmoke.engine().web.pages.contents(input.sessionID, input.tab).debugger.isAttached(),
          { sessionID, tab: opened.tab },
        )
      assert.equal(await attached(), true, "the debugger is not attached while the agent drives")
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      const during = await attached()
      assert.equal(during, false, "the debugger stayed attached under take-over")
      await engine(
        (_electron, input) =>
          globalThis.__visualSmoke.engine().browse(input.sessionID, "navigate", {
            tab: input.tab,
            url: "https://docs.smoke.test/password-onscreen",
          }),
        { sessionID, tab: opened.tab },
      )
      await until(
        () => tabURL(sessionID, opened.tab),
        (url) => url === "https://docs.smoke.test/password-onscreen",
      )
      await pause(500)
      assert.equal(await attached(), false, "a load under take-over attached the debugger")
      // The session never changes its user agent: it names Electron (Google refuses a browser posing as another).
      const ua = await inTab(sessionID, opened.tab, "navigator.userAgent")
      assert.ok(ua.includes("Electron/"), `the user agent was changed: ${ua}`)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      const back = await until(attached, (value) => value === true, 2_000, 20)
      assert.equal(back, true, "the debugger was not attached again after hand-back")
      const typed = await command(sessionID, projectA, "browser_act", {
        selector: "#pw",
        act: { kind: "type", label: "Type", text: "hunter2" },
        sites: sites(),
      })
      assert.equal(typed.status, 500, JSON.stringify(typed.body))
      assert.equal(typed.body.error, PASSWORD_COPY)
      const read = await ok(sessionID, projectA, "browser_read", { sites: sites() })
      assert.equal(read.data.signIn.password, true, JSON.stringify(read.data))
      await forget(sessionID)
      return `debugger attached while driven, detached under take-over (and after a load then), attached again at hand-back; typing into the password field of the page loaded meanwhile refused; read sees it; UA keeps Electron/: ${ua}`
    },
  )

  // --- [w10] -----------------------------------------------------------------
  await debugCheck(
    "[w10] the agent's cursor is drawn above a website tab from the first act after the pane reveals it, stays at its target, glides to the next, and goes at the turn's end and on take-over; on screen, during an act, it is drawn over the drawn page after the reveal, a pane resize, a new tab, a tab switch and a take-over and hand-back",
    async () => {
      const sessionID = "ses_w10"
      const overlay = () =>
        engine(async ({ BrowserWindow, webContents }) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          const top = window.contentView.children.at(-1)?.webContents?.getURL() ?? ""
          const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/overlay.html"))
          if (!contents) return { top }
          return {
            top,
            ...(await contents.executeJavaScript(`(() => {
              const cursor = document.getElementById("cursor")
              const matrix = new DOMMatrix(getComputedStyle(cursor).transform)
              return { visible: cursor.dataset.visible, x: matrix.e, y: matrix.f, label: document.getElementById("label").textContent }
            })()`)),
          }
        })
      // The conversation is on screen with its Browser tab not selected; the
      // pane answers the open's reveal 300 ms later, while the first act waits.
      await engine(({ BrowserWindow }, id) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        globalThis.__visualSmoke.engine().report(window, { sessionID: id, visible: false, occluded: false })
      }, sessionID)
      const opened = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/cursor",
        sites: sites(),
      })
      await engine(
        ({ BrowserWindow }, input) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          setTimeout(
            () =>
              globalThis.__visualSmoke
                .engine()
                .report(window, { sessionID: input.sessionID, rect: input.rect, visible: true, occluded: false }),
            300,
          )
        },
        { sessionID, rect: RECT },
      )
      const act = (selector, label) =>
        ok(sessionID, projectA, "browser_act", {
          tab: opened.tab,
          selector,
          act: { kind: "click", label },
          sites: sites(),
        })
      await act("#one", "Click one")
      const first = await overlay()
      assert.ok(first.top.endsWith("/overlay.html"), `the overlay is not above the website tab: ${first.top}`)
      assert.equal(first.visible, "true", `no cursor on the first act after the reveal: ${JSON.stringify(first)}`)
      assert.equal(first.label, "Click one")
      // The arrow's tip (2, 2) at the button's centre (100, 80).
      assert.ok(Math.abs(first.x - 98) < 2 && Math.abs(first.y - 78) < 2, JSON.stringify(first))
      // On screen, every view composited, while the act runs (its cursor glides
      // 250 ms, then pauses 500 ms before the click): the page drawn under the
      // overlay and the cursor on it.
      const during = async (label, running, rect = RECT) => {
        await until(overlay, (value) => value.visible === "true", 2_000, 25)
        await pause(330)
        const region = await screenRegion(rect)
        const result = await running
        if (!region) return { result, note: `${label}: SCREEN NOT CHECKED (no capture on this display)` }
        assert.ok(region.dark < 0.5, `${label}: the page is dark on screen during the act: ${JSON.stringify(region)}`)
        assert.ok(region.ring > 0, `${label}: no cursor on screen during the act: ${JSON.stringify(region)}`)
        return { result, note: `${label}: ${region.ring} cursor px, ${region.dark} dark (${region.via})` }
      }
      const screens = []
      const started = Date.now()
      const secondAct = await during("an act after the reveal", act("#two", "Click two"))
      const took = Date.now() - started
      screens.push(secondAct.note)
      const second = await overlay()
      assert.equal(second.visible, "true", `the cursor did not stay after the act: ${JSON.stringify(second)}`)
      assert.ok(Math.abs(second.x - 358) < 2 && Math.abs(second.y - 278) < 2, JSON.stringify(second))
      // The glide (250 ms) and the pause (500 ms) come before the click.
      assert.ok(took >= 750, `the second act took ${took} ms`)
      // The pane narrows: the cursor stays over the page.
      const narrower = { ...RECT, x: RECT.x + 100, width: RECT.width - 100 }
      await report(sessionID, narrower)
      screens.push((await during("after a pane resize", act("#one", "Click one"), narrower)).note)
      await report(sessionID, RECT)
      // A new tab comes forward in the pane, and the agent acts on it.
      const other = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/cursor?tab=2",
        sites: sites(),
      })
      const onNew = ok(sessionID, projectA, "browser_act", {
        tab: other.tab,
        selector: "#two",
        act: { kind: "click", label: "Click two" },
        sites: sites(),
      })
      screens.push((await during("on a new tab", onNew)).note)
      // The person switches back to the first tab; the agent acts there.
      await engine(
        (_electron, input) => globalThis.__visualSmoke.engine().browse(input.id, "switch_tab", { tab: input.tab }),
        {
          id: sessionID,
          tab: opened.tab,
        },
      )
      screens.push((await during("after a tab switch", act("#one", "Click one"))).note)
      assert.ok((await overlay()).top.endsWith("/overlay.html"), "the overlay is not above the tab switched to")
      // Taken over and handed back: the overlay left the window and came back, and still draws.
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      await pause(800)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      screens.push((await during("after a take-over and hand-back", act("#two", "Click two"))).note)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().act(id, "turn_end"), sessionID)
      const ended = await until(overlay, (value) => value.visible === "false", 2_000, 50)
      assert.equal(ended.visible, "false", `the cursor stayed after the turn ended: ${JSON.stringify(ended)}`)
      await act("#one", "Click one")
      assert.equal((await overlay()).visible, "true")
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      const taken = await engine(({ webContents }) =>
        webContents
          .getAllWebContents()
          .find((c) => c.getURL().endsWith("/overlay.html"))
          ?.executeJavaScript(`document.getElementById("cursor").dataset.visible`),
      )
      assert.equal(taken, "false", "the cursor stayed after the take-over")
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      await forget(sessionID)
      await show(undefined)
      return `overlay on top; first act after the reveal drew the cursor at (${first.x}, ${first.y}); it stayed and moved to (${second.x}, ${second.y}) in a ${took} ms act; hidden at turn end and on take-over; ${screens.join("; ")} (Playwright forces pages visible: a page left hidden is visual-screen-check.mjs's to see)`
    },
  )

  // --- [w11] -----------------------------------------------------------------
  await debugCheck(
    "[w11] under the person's control a website tab and a visual stay drawn on screen while the pane widens from narrow to near the window's width and narrows back; a click on the page's link works; handed back, still drawn",
    async () => {
      const width = await engine(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
            .getContentSize()[0],
      )
      const at = (paneWidth) => ({ x: width - paneWidth - 10, y: RECT.y, width: paneWidth, height: RECT.height })
      const steps = [320, Math.round(width * 0.45), Math.round(width * 0.7), width - 20]
      const notes = []
      // Drawn on screen: not dark, more than a flat colour. The overlay is out of the window by then.
      // A blackout lasts (until the hand-back, as the person saw it); a first draw may take a moment.
      const drawn = async (label, rect) => {
        await pause(600)
        const ok = (region) => !region || (region.dark < 0.3 && region.colours >= 4)
        const region = await until(() => screenRegion(rect), ok, 3_000, 300)
        if (!region) return void notes.push(`${label}: SCREEN NOT CHECKED (no capture on this display)`)
        assert.ok(ok(region), `${label}: not drawn on screen: ${JSON.stringify(region)}`)
        notes.push(`${label} ${rect.width}px: ${region.dark} dark (${region.via})`)
      }
      const overlayOut = () =>
        engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          return !window.contentView.children.some((view) => view.webContents?.getURL?.().endsWith("/overlay.html"))
        })

      // The website tab.
      const sessionID = "ses_w11"
      await report(sessionID, at(steps[0]))
      const opened = await ok(sessionID, projectA, "browser_open", {
        url: "https://docs.smoke.test/wide",
        sites: sites(),
      })
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), sessionID)
      for (const paneWidth of steps) {
        await report(sessionID, at(paneWidth))
        await drawn("website, person, wider", at(paneWidth))
      }
      for (const paneWidth of [...steps].reverse().slice(1)) {
        await report(sessionID, at(paneWidth))
        await drawn("website, person, narrower", at(paneWidth))
      }
      assert.equal(await overlayOut(), true, "the overlay stayed over the person's page")
      // The person's click on the page's link loads the next page.
      await personClick(sessionID, opened.tab, "#next")
      const next = await until(
        () => tabURL(sessionID, opened.tab),
        (url) => url.endsWith("/wide-next"),
        5_000,
      )
      assert.ok(next.endsWith("/wide-next"), `the link did not load: ${next}`)
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), sessionID)
      await drawn("website, handed back", at(steps[0]))
      await forget(sessionID)

      // A visual.
      const visualID = "ses_w11v"
      const file = path.join(projectA, "visuals", "wide", "index.html")
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(
        file,
        `<!doctype html><title>Wide</title><body style="margin:0;height:100vh;background:linear-gradient(90deg,#efe,#fee)"><p>wide</p></body>`,
      )
      await report(visualID, at(steps[0]))
      await ok(visualID, projectA, "open", { file })
      await engine((_electron, id) => globalThis.__visualSmoke.engine().takeOver(id), visualID)
      for (const paneWidth of steps) {
        await report(visualID, at(paneWidth))
        await drawn("visual, person, wider", at(paneWidth))
      }
      await report(visualID, at(steps[0]))
      await drawn("visual, person, narrower", at(steps[0]))
      await engine((_electron, id) => globalThis.__visualSmoke.engine().handBack(id), visualID)
      await drawn("visual, handed back", at(steps[0]))
      await forget(visualID)
      await show(undefined)
      return `the link loaded ${next}; ${notes.join("; ")} (Playwright forces pages visible: a page left hidden is visual-screen-check.mjs's to see)`
    },
  )

  canary.close()
  await forget("ses_w_visual")

  return {
    /** [w2] after a restart with the same profile: what survived, by the branch the first run saw. */
    async afterQuit() {
      if (!cookieRun.ran) return
      await check("[w2] after restart with the same profile: cookies follow the partition's branch", async () => {
        const restarted = await launch({ sandbox: true })
        let side
        let gone = false
        restarted.process().once("exit", () => (gone = true))
        try {
          const { pid } = await started(restarted)
          await harness(restarted)
          side = await sidecarOf(pid)
          const seen = await restarted.evaluate(async () => {
            const engine = globalThis.__visualSmoke.engine()
            return {
              profile: engine.profile(),
              cookies: (await engine.web.session.cookies.get({})).map((c) => `${c.domain}:${c.name}`),
            }
          })
          const folder = path.join(userData, "Partitions", "openscience-web")
          const written = await stat(folder).then(
            () => true,
            () => false,
          )
          const smoke = seen.cookies.filter((name) => name.includes("smoke_"))
          assert.equal(seen.profile.persistent, cookieRun.profile.persistent, "the branch changed between runs")
          if (seen.profile.persistent) {
            assert.ok(
              smoke.some((name) => name.endsWith(":smoke_set")),
              `the persistent cookie is gone: ${JSON.stringify(seen.cookies)}`,
            )
            assert.equal(written, true)
          } else {
            assert.deepEqual(smoke, [], "cookies survived an in-memory partition")
            assert.equal(written, false, `${folder} was written`)
          }
          return `branch: ${seen.profile.persistent ? "persistent" : "in memory"} (store ${seen.profile.backend}); cookies after restart ${JSON.stringify(smoke)}; Partitions/openscience-web ${written ? "exists" : "absent"}`
        } finally {
          await restarted
            .evaluate(({ BrowserWindow }) => {
              for (const window of BrowserWindow.getAllWindows()) window.close()
            })
            .catch(() => undefined)
          const deadline = Date.now() + 20_000
          while (!gone && Date.now() < deadline) await pause(100)
          if (!gone) await restarted.close().catch(() => undefined)
          if (side && alive(side.pid)) process.kill(side.pid, "SIGKILL")
        }
      })
    },
  }
}
