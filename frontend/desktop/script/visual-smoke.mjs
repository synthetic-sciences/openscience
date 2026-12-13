// Drives the visual engine in the real desktop app: launches it through
// Playwright's Electron driver (as startup-smoke.mjs does), calls the shell's
// visual channel with the token the sidecar was given, and checks what the
// pages, the overlay and the sidecar did. Linux only, like the engine.
// Usage: OPENSCIENCE_DESKTOP_SIDECAR=<built CLI> node frontend/desktop/script/visual-smoke.mjs
// The packaged app instead: OPENSCIENCE_VISUAL_SMOKE_APP=<OpenScience-linux-*.AppImage, or the
// squashfs-root folder its --appimage-extract wrote>; it runs with its own bundled sidecar.
// A shipped build has the inspector fuse off and refuses debugger switches, and Playwright
// drives Electron through --inspect: the smoke checks the build's fuses and runs a test copy
// of its own (test-copy.mjs), the inspector fuse on, the build itself never changed.
// Optional:
//   OPENSCIENCE_VISUAL_SMOKE_ONLY=<regex>   only the checks whose name matches (startup and quit always run)
//   OPENSCIENCE_VISUAL_SMOKE_ARGS=<switches> more Electron switches, e.g. "--ozone-platform=x11"
//   OPENSCIENCE_VISUAL_SMOKE_STRACE=<file>  runs the app under strace, writing the log there: the
//     evidence for [4]'s "no lookup of the canary names" and the packaged app's library opens
//   OPENSCIENCE_VISUAL_SMOKE_SOURCE=<dir>   the source run copies this folder instead of
//     frontend/desktop/src: a patched copy, to break a check on purpose
//   OPENSCIENCE_VISUAL_SMOKE_BUN=<bun>      the bun that runs [w8]'s kernelSensitivePaths probe
//   OPENSCIENCE_VISUAL_SMOKE_DEBUG=1        a failed website check prints the gate's decisions and the fixture's hits
// The website checks [w1]-[w11] are in web-smoke-checks.mjs. Playwright keeps every page visible,
// so a page or overlay left hidden on screen is checked by visual-screen-check.mjs instead.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as pause } from "node:timers/promises"
import { dnsQueryPattern } from "./strace-dns.mjs"
import { testCopy } from "./test-copy.mjs"
import { webChecks } from "./web-smoke-checks.mjs"

const desktop = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(new URL("../package.json", import.meta.url))
const workspace = createRequire(new URL("../../workspace/package.json", import.meta.url))
const playwright = createRequire(workspace.resolve("@playwright/test"))("playwright")
const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  )
const appInput = process.env.OPENSCIENCE_VISUAL_SMOKE_APP
const binary = process.env.OPENSCIENCE_DESKTOP_SIDECAR
const only = process.env.OPENSCIENCE_VISUAL_SMOKE_ONLY
  ? new RegExp(process.env.OPENSCIENCE_VISUAL_SMOKE_ONLY)
  : undefined
const switches = (process.env.OPENSCIENCE_VISUAL_SMOKE_ARGS ?? "").split(/\s+/).filter(Boolean)
const traceLog = process.env.OPENSCIENCE_VISUAL_SMOKE_STRACE
  ? path.resolve(process.env.OPENSCIENCE_VISUAL_SMOKE_STRACE)
  : undefined
if (process.platform !== "linux") throw new Error("The visual engine runs on Linux only")
if (traceLog && (await exists(traceLog)))
  throw new Error(`OPENSCIENCE_VISUAL_SMOKE_STRACE: ${traceLog} exists; name a new file`)
if (appInput && !(await exists(appInput))) throw new Error(`OPENSCIENCE_VISUAL_SMOKE_APP: ${appInput} does not exist`)
if (!appInput && (!binary || !(await exists(binary))))
  throw new Error(
    "Build and set OPENSCIENCE_DESKTOP_SIDECAR first (or OPENSCIENCE_VISUAL_SMOKE_APP for the packaged app)",
  )

// The vendored libraries are generated, not committed: build them when absent.
if (!appInput && !(await exists(path.join(desktop, "src/visual/lib/manifest.json"))))
  execFileSync(process.execPath, [path.join(desktop, "script/build-visual-libs.mjs")], { stdio: "inherit" })

const root = await mkdtemp(path.join(os.tmpdir(), "openscience-visual-smoke-"))
const packaged = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"))
const source = path.join(root, "app")
const profile = path.join(root, "electron")
const projectA = path.join(root, "project-a")
const projectB = path.join(root, "project-b")
await mkdir(profile, { recursive: true })

/**
 * The packaged app's folder: the smoke's test copy of the one given, or of an
 * AppImage extracted into the smoke's temporary folder. AppRun is what the
 * AppImage runs, sandbox probe included. A failed copy takes the temporary
 * folder with it.
 */
const appDir = !appInput
  ? undefined
  : await testCopy(
      (await stat(appInput)).isDirectory()
        ? path.resolve(appInput)
        : (execFileSync(path.resolve(appInput), ["--appimage-extract"], { cwd: root, stdio: "ignore" }),
          path.join(root, "squashfs-root")),
      path.join(root, "packaged"),
    ).catch(async (error) => {
      await rm(root, { recursive: true, force: true })
      throw error
    })
const executable = !appDir
  ? require("electron")
  : (await exists(path.join(appDir, "AppRun")))
    ? path.join(appDir, "AppRun")
    : path.join(appDir, "openscience")
if (appDir) console.log(`Packaged app: ${executable}`)

if (!appDir) {
  const src = path.resolve(process.env.OPENSCIENCE_VISUAL_SMOKE_SOURCE ?? path.join(desktop, "src"))
  await cp(src, path.join(source, "src"), { recursive: true })
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({ name: "openscience-visual-smoke", version: packaged.version, type: "module", main: "smoke.mjs" }),
  )
  // The harness side of the app: it records each note the shell pushes and the
  // sidecar's answer, and hands the running engine to the checks below.
  await writeFile(
    path.join(source, "smoke.mjs"),
    `import { app, shell } from "electron"
// No browser opens from the smoke: links the shell would open are recorded instead.
globalThis.__visualSmokeExternal = []
shell.openExternal = async (url) => void globalThis.__visualSmokeExternal.push(url)
app.setPath("userData", ${JSON.stringify(profile)})
app.setPath("logs", ${JSON.stringify(path.join(root, "logs"))})
const fetch = globalThis.fetch
globalThis.__visualSmokeNotes = []
globalThis.fetch = async (input, init) => {
  const response = await fetch(input, init)
  if (String(input).endsWith("/desktop/visual/notes")) {
    globalThis.__visualSmokeNotes.push({ body: JSON.parse(init.body), status: response.status })
  }
  return response
}
const visual = await import("./src/visual/index.mjs")
globalThis.__visualSmoke = { engine: () => visual.visualEngine() }
await import("./src/main.mjs")
`,
  )
}

// Nor from the sidecar (a sign-in runs xdg-open): the first xdg-open on PATH
// only records what it was asked to open, and fails.
const bin = path.join(root, "bin")
const opened = path.join(root, "xdg-open.log")
await mkdir(bin, { recursive: true })
await writeFile(path.join(bin, "xdg-open"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(opened)}\nexit 1\n`, {
  mode: 0o755,
})
// Under strace: every process of the app, only the calls that name a host or a file.
// --seccomp-bpf stops the app on those calls only, so the timings hold.
const traced = path.join(bin, "traced")
if (traceLog)
  await writeFile(
    traced,
    `#!/bin/sh\nexec strace -f --seccomp-bpf -qq -s 512 -e trace=connect,sendto,sendmmsg,openat -A -o ${JSON.stringify(traceLog)} ${JSON.stringify(executable)} "$@"\n`,
    { mode: 0o755 },
  )
const env = {
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  BROWSER: path.join(bin, "xdg-open"),
  OPENSCIENCE_CONFIG_DIR: path.join(root, "config"),
  OPENSCIENCE_DATA_DIR: path.join(root, "data"),
  OPENSCIENCE_TEST_HOME: path.join(root, "home"),
  OPENSCIENCE_DISABLE_MODELS_FETCH: "true",
  OPENSCIENCE_DISABLE_LSP_DOWNLOAD: "true",
  // The packaged app keeps its profile (userData, logs) under the config home.
  ...(appDir ? { XDG_CONFIG_HOME: profile } : { OPENSCIENCE_DESKTOP_SIDECAR: path.resolve(binary) }),
}
for (const name of [
  "ELECTRON_RUN_AS_NODE",
  "NODE_OPTIONS",
  "NODE_PATH",
  "ELECTRON_DISABLE_SANDBOX",
  "OPENSCIENCE_DESKTOP_VISUAL_URL",
  "OPENSCIENCE_DESKTOP_VISUAL_TOKEN",
  // The packaged app runs the sidecar it ships.
  ...(appDir ? ["OPENSCIENCE_DESKTOP_SIDECAR"] : []),
])
  delete env[name]

/** @param {string} dir @param {string} name @param {string} title @param {string} body */
async function page(dir, name, title, body) {
  const file = path.join(dir, "visuals", name, "index.html")
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(
    file,
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;font:14px sans-serif;background:#fff}</style></head><body>${body}</body></html>`,
  )
  return file
}

/** The sidecar's environment, read from /proc: it proves what the shell passed. */
async function sidecarOf(parent) {
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
    if (ppid !== parent) continue
    const command = await readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "")
    if (!command.split("\0").includes("serve")) continue
    const environ = await readFile(`/proc/${entry}/environ`, "utf8")
    return {
      pid: Number(entry),
      env: Object.fromEntries(
        environ
          .split("\0")
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      ),
    }
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const results = []
/** @param {{ always?: boolean }} [options] always: runs whatever OPENSCIENCE_VISUAL_SMOKE_ONLY says */
async function check(name, run, options = {}) {
  if (only && !options.always && !only.test(name)) return
  const started = Date.now()
  try {
    const note = await run()
    // A check that could not exercise its case says so instead of passing.
    const skipped = typeof note === "string" && note.startsWith("SKIP: ")
    results.push({ name, ok: true, skipped, note, ms: Date.now() - started })
    console.log(`${skipped ? "SKIP" : "PASS"} ${name} (${Date.now() - started} ms)${note ? `: ${note}` : ""}`)
  } catch (error) {
    results.push({ name, ok: false, note: error instanceof Error ? error.message : String(error) })
    console.log(`FAIL ${name} (${Date.now() - started} ms): ${error instanceof Error ? error.stack : String(error)}`)
  }
}

/** Launches the app; `sandbox: false` is Playwright's --no-sandbox. */
const launch = ({ sandbox }) =>
  playwright._electron.launch({
    executablePath: traceLog ? traced : executable,
    // The packaged app loads its own app.asar; the source run loads the copy above.
    args: appDir ? switches : [...switches, source],
    env,
    // Playwright adds --no-sandbox on Linux otherwise, which keeps the engine off.
    chromiumSandbox: sandbox,
    timeout: 30_000,
  })

/** The workspace's origin once it has loaded, then the main process's pid. */
async function started(app) {
  const deadline = Date.now() + 60_000
  let address
  while (!address) {
    if (Date.now() >= deadline) throw new Error("Desktop startup did not finish within 60 seconds")
    address = await app.evaluate(async ({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        const url = window.webContents.getURL()
        if (!url.startsWith("http://127.0.0.1:")) continue
        const ready = await window.webContents
          .executeJavaScript('document.documentElement.dataset.openscienceReady === "true"')
          .catch(() => false)
        if (ready) return new URL(url).origin
      }
    })
    if (!address) await pause(200)
  }
  // The last startup step (the runtime's final health check) runs after the
  // workspace has loaded; its failure replaces the splash with a notice.
  const settled = Date.now() + 3_000
  while (Date.now() < settled) {
    const failed = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .map((window) => decodeURIComponent(window.webContents.getURL()))
        .find((url) => url.startsWith("data:") && url.includes("could not start")),
    )
    if (failed) throw new Error(`Desktop startup failed: ${failed.replace(/<[^>]+>/g, " ").slice(0, 400)}`)
    await pause(250)
  }
  // Under strace the launched process is strace; the app is its child.
  return { address, pid: await app.evaluate(() => process.pid) }
}

/**
 * The packaged app has no smoke.mjs: once it has started, the same hooks go
 * into its main process. The engine comes from the module main.mjs loaded (a
 * require of an ES module shares its instance), and the sidecar notes are read
 * from fetch's diagnostics channels, as the pusher holds its own fetch.
 */
async function harness(app) {
  if (!appDir) return
  await app.evaluate(({ app: electronApp, shell }) => {
    globalThis.__visualSmokeExternal = []
    shell.openExternal = async (url) => void globalThis.__visualSmokeExternal.push(url)
    const load = process.getBuiltinModule("node:module").createRequire(electronApp.getAppPath() + "/")
    const visual = load("./src/visual/index.mjs")
    globalThis.__visualSmoke = { engine: () => visual.visualEngine(), load }
    globalThis.__visualSmokeNotes = []
    const requests = new WeakMap()
    const channels = process.getBuiltinModule("node:diagnostics_channel")
    // Kept on the global so the subscriptions are never collected.
    globalThis.__visualSmokeChannels = {
      "undici:request:create": ({ request }) => {
        if (String(request.path).endsWith("/desktop/visual/notes")) requests.set(request, [])
      },
      "undici:request:bodyChunkSent": ({ request, chunk }) => requests.get(request)?.push(Buffer.from(chunk)),
      "undici:request:headers": ({ request, response }) => {
        const chunks = requests.get(request)
        if (!chunks) return
        requests.delete(request)
        globalThis.__visualSmokeNotes.push({
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          status: response.statusCode,
        })
      },
    }
    for (const [name, handler] of Object.entries(globalThis.__visualSmokeChannels)) channels.subscribe(name, handler)
  })
}

const electron = await launch({ sandbox: true })
let sidecar
let exited = false
/** The website checks' second part, run after the app quits ([w2]'s restart). */
let web
electron.process().once("exit", () => (exited = true))

try {
  const { address, pid: mainPid } = await started(electron)
  await harness(electron)
  sidecar = await sidecarOf(mainPid)
  assert.ok(sidecar, "the sidecar process was not found")
  const channel = {
    url: sidecar.env.OPENSCIENCE_DESKTOP_VISUAL_URL,
    token: sidecar.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN,
  }
  if (!channel.url) {
    const why = await electron.evaluate(({ app }) => ({
      platform: process.platform,
      noSandbox: app.commandLine.hasSwitch("no-sandbox"),
      disableSandbox: process.env.ELECTRON_DISABLE_SANDBOX ?? null,
      engine: Boolean(globalThis.__visualSmoke?.engine()),
    }))
    throw new Error(`The visual engine did not start: ${JSON.stringify(why)}`)
  }
  assert.match(channel.url, /^http:\/\/127\.0\.0\.1:\d+$/, "the sidecar has no visual channel URL")
  assert.match(channel.token ?? "", /^[0-9a-f]{64}$/, "the sidecar has no visual channel token")
  const sidecarPort = new URL(address).port

  async function command(sessionID, directory, action, args = {}, timeout = 60_000) {
    const response = await fetch(`${channel.url}/command`, {
      method: "POST",
      headers: { Authorization: `Bearer ${channel.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionID, directory, action, args }),
      signal: AbortSignal.timeout(timeout),
    })
    return { status: response.status, body: await response.json() }
  }
  async function ok(...args) {
    const reply = await command(...args)
    assert.equal(reply.status, 200, `${args[2]} answered ${reply.status}: ${JSON.stringify(reply.body)}`)
    return reply.body
  }
  const state = async (sessionID, directory) => (await ok(sessionID, directory, "inspect")).result.state

  /** Size and colour count of a PNG, decoded by Electron in the main process. */
  const pixels = (data, red = false) =>
    electron.evaluate(
      ({ nativeImage }, input) => {
        const image = nativeImage.createFromBuffer(Buffer.from(input.data, "base64"))
        const bitmap = image.toBitmap()
        const colours = new Set()
        let reds = 0
        let inked = 0
        let samples = 0
        for (let i = 0; i + 3 < bitmap.length; i += 4 * 3) {
          samples++
          colours.add(bitmap.readUInt32LE(i))
          // BGRA
          if (input.red && bitmap[i + 2] > 200 && bitmap[i + 1] < 60 && bitmap[i] < 60) reds++
          // Anything but the pages' white background.
          if (bitmap[i] < 230 || bitmap[i + 1] < 230 || bitmap[i + 2] < 230) inked++
        }
        return {
          ...image.getSize(),
          colours: colours.size,
          red: samples ? reds / samples : 0,
          ink: samples ? inked / samples : 0,
        }
      },
      { data, red },
    )
  const notBlank = async (image, label) => {
    const info = await pixels(image.data)
    assert.ok(info.width > 0 && info.height > 0, `${label}: empty image`)
    assert.ok(info.colours >= 4, `${label}: blank (${info.colours} colours)`)
    return info
  }
  const engine = (fn, arg) => electron.evaluate(fn, arg)
  // The pane's rect, inside the window's content area whatever size the window manager gave it.
  const RECT = await electron.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
    const [width, height] = window.getContentSize()
    const rect = { width: Math.min(640, width - 20), height: Math.min(480, height - 20) }
    return { x: width - rect.width - 10, y: 10, ...rect, window: { width, height } }
  })
  console.log(
    `Workspace window content ${RECT.window.width}x${RECT.window.height}; visual pane at ${JSON.stringify(RECT)}`,
  )
  delete RECT.window
  // Where this run draws: X11 or Wayland (Hyprland says whether the window is
  // XWayland) and on which GPU, from Chromium's GPU info and the render node
  // its GPU process holds open.
  const display = await (async () => {
    const info = await electron.evaluate(async ({ app }) => {
      // Rejects when Chromium has given up on the GPU (no GPU, or it kept crashing).
      const gpu = await app.getGPUInfo("complete").catch((error) => ({ error: error.message }))
      return {
        error: gpu.error,
        devices: gpu.gpuDevice?.map(
          (d) => `${d.vendorId.toString(16)}:${d.deviceId.toString(16)}${d.active ? "*" : ""}`,
        ),
        gl: [gpu.auxAttributes?.glVendor, gpu.auxAttributes?.glRenderer].filter(Boolean).join(" / ") || undefined,
        angle: gpu.auxAttributes?.glImplementationParts,
        compositing: app.getGPUFeatureStatus().gpu_compositing,
        webgl: app.getGPUFeatureStatus().webgl,
        pid: app.getAppMetrics().find((metric) => metric.type === "GPU")?.pid,
      }
    })
    const nodes = []
    for (const fd of await readdir(`/proc/${info.pid}/fd`).catch(() => [])) {
      const target = await readlink(`/proc/${info.pid}/fd/${fd}`).catch(() => "")
      if (!target.startsWith("/dev/dri/") || nodes.some((node) => node.startsWith(target))) continue
      const device = `/sys/class/drm/${path.basename(target)}/device`
      const id = await Promise.all(["vendor", "device"].map((f) => readFile(`${device}/${f}`, "utf8").catch(() => "?")))
      const vendor = { "0x8086": "Intel", "0x10de": "NVIDIA", "0x1002": "AMD" }[id[0].trim()] ?? id[0].trim()
      nodes.push(`${target} (${vendor} ${id[1].trim()})`)
    }
    let protocol = process.env.WAYLAND_DISPLAY ? "a Wayland session" : "an X11 session"
    if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
      const client = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" })).find(
        (c) => c.pid === mainPid && c.title === "OpenScience",
      )
      if (client) protocol = `Hyprland, ${client.xwayland ? "XWayland (X11)" : "native Wayland"}`
    }
    const where = `${protocol}; ${info.error ? `GPU info: ${info.error}; ` : ""}GPU process ${info.pid ?? "none"} holds ${nodes.join(", ") || "no render node it lets us see"}; Chromium GPU ${info.devices?.join(" ")} ${info.gl ?? ""} ${info.angle ?? ""}; compositing ${info.compositing}, webgl ${info.webgl}`
    console.log(`Display: ${where}`)
    return where
  })()
  // Every pointer and key event the workspace itself receives; the smoke sends none to it.
  await electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:")).webContents
      .executeJavaScript(`(() => {
        window.__smokeInput = []
        for (const type of ["pointerdown", "mousedown", "click", "keydown"])
          addEventListener(type, (event) => window.__smokeInput.push({
            type, x: event.clientX, y: event.clientY, key: event.key, trusted: event.isTrusted, id: event.target?.id,
            target: String(event.target?.textContent ?? "").trim().slice(0, 60),
          }), true)
      })()`),
  )
  const attach = (sessionID) =>
    engine(
      ({ BrowserWindow }, input) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        globalThis.__visualSmoke.engine().attach(input.sessionID, window, input.rect)
      },
      { sessionID, rect: RECT },
    )
  const overlay = () =>
    engine(async ({ webContents }) => {
      const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/overlay.html"))
      if (!contents) return
      return contents.executeJavaScript(`(() => {
        const cursor = document.getElementById("cursor")
        const style = getComputedStyle(cursor)
        const matrix = new DOMMatrix(style.transform)
        return {
          visible: cursor.dataset.visible,
          opacity: style.opacity,
          transform: { e: matrix.e, f: matrix.f },
          label: document.getElementById("label").textContent,
        }
      })()`)
    })

  // (g) Agent pages never take the keyboard from the workspace. It runs first:
  // the overlay is created at the first attach, which is when it took focus.
  const grab = await page(
    projectA,
    "grab",
    "Grab",
    `<input id="field" style="width:300px;height:40px"><button id="button" style="width:200px;height:60px">b</button>
<script>
let clicks = 0
document.getElementById("button").onclick = () => clicks++
addEventListener("load", () => { window.focus(); document.getElementById("field").focus() })
window.visualState = () => ({ clicks, value: document.getElementById("field").value, active: document.activeElement?.id ?? null })
</script>`,
  )
  await check(
    "(g) parked and attached acts leave the keyboard with the workspace, and its keys land there",
    async () => {
      const focus = () =>
        engine(async ({ BrowserWindow, webContents }) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          const focused = webContents.getFocusedWebContents()
          return {
            window: window.isFocused(),
            contents: window.webContents.isFocused(),
            holder:
              focused === window.webContents ? "workspace" : (focused?.getURL().split("/").slice(-2).join("/") ?? null),
            active: await window.webContents.executeJavaScript("document.activeElement?.id ?? null"),
          }
        })
      await engine(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        window.webContents.focus()
        await window.webContents.executeJavaScript(`(() => {
        const input = document.createElement("input")
        input.id = "__smokeFocus"
        input.style = "position:fixed;left:0;top:0;width:40px;z-index:2147483647"
        document.body.append(input)
        input.focus()
      })()`)
      })
      const before = await focus()
      if (!before.window)
        return "SKIP: the workspace window does not have the compositor's focus, so keyboard focus cannot be observed"
      const expected = { window: true, contents: true, holder: "workspace", active: "__smokeFocus" }
      assert.deepEqual(before, expected, "before")
      await ok("ses_grab_parked", projectA, "open", { file: grab })
      await ok("ses_grab_parked", projectA, "act", { selector: "#button", act: { kind: "click", label: "Click" } })
      await ok("ses_grab_parked", projectA, "act", {
        selector: "#field",
        act: { kind: "type", label: "Type", text: "abc" },
      })
      await pause(300)
      assert.deepEqual(await focus(), expected, "after the parked acts")
      await ok("ses_grab_shown", projectA, "open", { file: grab })
      await attach("ses_grab_shown")
      await pause(300)
      assert.deepEqual(await focus(), expected, "after the attach, which creates the overlay")
      await ok("ses_grab_shown", projectA, "act", { selector: "#button", act: { kind: "click", label: "Click" } })
      await ok("ses_grab_shown", projectA, "act", {
        selector: "#field",
        act: { kind: "type", label: "Type", text: "xyz" },
      })
      await pause(300)
      assert.deepEqual(await focus(), expected, "after the attached acts")
      // The acts did happen, in the pages.
      const parked = await state("ses_grab_parked", projectA)
      const shown = await state("ses_grab_shown", projectA)
      assert.deepEqual([parked.clicks, parked.value, shown.clicks, shown.value], [1, "abc", 1, "xyz"])
      await engine(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        for (const keyCode of "qw") {
          window.webContents.sendInputEvent({ type: "keyDown", keyCode })
          window.webContents.sendInputEvent({ type: "char", keyCode })
          window.webContents.sendInputEvent({ type: "keyUp", keyCode })
        }
      })
      await pause(300)
      const typed = await engine(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:")).webContents
          .executeJavaScript(`(() => {
          const result = { value: document.getElementById("__smokeFocus").value, input: window.__smokeInput.splice(0) }
          document.getElementById("__smokeFocus").remove()
          return result
        })()`),
      )
      assert.equal(typed.value, "qw", "the workspace input")
      // The only input the workspace got is those two keys (the log is cleared for the later check).
      assert.deepEqual(
        typed.input.map((event) => `${event.type}:${event.key}:${event.id}`),
        ["keydown:q:__smokeFocus", "keydown:w:__smokeFocus"],
      )
      assert.equal((await state("ses_grab_shown", projectA)).value, "xyz", "keys leaked into the attached page")
      return "the workspace kept focus through 2 parked and 2 attached acts and the overlay's creation; its keys landed in its own input"
    },
  )

  const smoke = await page(
    projectA,
    "smoke",
    "Visual smoke",
    `<canvas id="plot" width="600" height="300"></canvas>
<div><input id="slider" type="range" min="0" max="100" value="50" style="width:400px;margin:20px"></div>
<script>
let t = 0, playing = true, clicks = 0
const ctx = document.getElementById("plot").getContext("2d")
function draw() {
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, 600, 300)
  ctx.fillStyle = "hsl(" + ((t * 90) % 360) + ", 80%, 50%)"
  ctx.beginPath(); ctx.arc(60 + ((t * 120) % 480), 150, 40, 0, Math.PI * 2); ctx.fill()
  ctx.fillStyle = "#111111"; ctx.font = "20px sans-serif"; ctx.fillText("t=" + t.toFixed(2), 10, 30)
}
function loop(now) { if (playing) { t = now / 1000; draw() } requestAnimationFrame(loop) }
requestAnimationFrame(loop)
window.visualTime = { set(value) { playing = false; t = value; draw() } }
window.visualState = () => ({ t, slider: Number(document.getElementById("slider").value), clicks })
window.addEventListener("click", () => clicks++, true)
draw()
</script>`,
  )

  // The brief's checks.
  await check("open returns the page title", async () => {
    const body = await ok("ses_smoke", projectA, "open", { file: smoke })
    assert.equal(body.result.title, "Visual smoke")
  })

  await check("the vendored libraries load from /_openscience/lib/, KaTeX fonts included", async () => {
    const libs = await page(
      projectA,
      "libs",
      "Vendored libraries",
      `<link rel="stylesheet" href="/_openscience/lib/katex.min.css"><script src="/_openscience/lib/d3.min.js"></script>
<span style="font:16px KaTeX_Main">x</span>
<script>
const seen = { d3: typeof d3 === "object" ? d3.version : null, font: false }
document.fonts.load("16px KaTeX_Main").then((faces) => { seen.font = faces.length > 0 && document.fonts.check("16px KaTeX_Main") })
window.visualState = () => seen
</script>`,
    )
    await ok("ses_smoke", projectA, "open", { file: libs })
    await pause(500)
    const seen = await state("ses_smoke", projectA)
    assert.match(String(seen.d3), /^7\./, `d3 did not load: ${JSON.stringify(seen)}`)
    assert.equal(seen.font, true, `KaTeX_Main did not load from fonts/: ${JSON.stringify(seen)}`)
    // Leave the smoke page open for the checks that follow.
    await ok("ses_smoke", projectA, "open", { file: smoke })
    return `d3 ${seen.d3}, KaTeX font loaded`
  })

  /** Runs [1], [2] and [3] each, so one failing does not hide the others; fails naming every failure. */
  async function allOf(parts) {
    const passed = []
    const failed = []
    for (const [label, run] of parts)
      await run().then(
        (note) => passed.push(`${label}: ${note}`),
        (error) => failed.push(`${label}: ${error instanceof Error ? error.message : String(error)}`),
      )
    if (failed.length) throw new Error(`${failed.join("; ")} (passed: ${passed.join("; ") || "none"})`)
    return passed
  }
  const forget = (...ids) =>
    engine((_electron, list) => list.forEach((id) => globalThis.__visualSmoke.engine().forget(id)), ids)

  // Every file of the bundle, as the pages get it; in the packaged app, from app.asar.unpacked.
  await check(
    "[lib] every manifest file is served from /_openscience/lib/ with its manifest hash and every library runs; packaged, from app.asar.unpacked",
    async () => {
      const all = await page(
        projectA,
        "libs-all",
        "Every library",
        `<script>var sheets = []</script>
<link rel="stylesheet" href="/_openscience/lib/katex.min.css" onload="sheets.push('katex')">
<link rel="stylesheet" href="/_openscience/lib/molstar.css" onload="sheets.push('molstar')">
<script src="/_openscience/lib/d3.min.js"></script>
<script src="/_openscience/lib/katex.min.js"></script>
<script src="/_openscience/lib/plotly.min.js"></script>
<script src="/_openscience/lib/mermaid.min.js"></script>
<script src="/_openscience/lib/molstar.js"></script>
<script type="module">
import * as THREE from "/_openscience/lib/three.module.js"
window.three = THREE.REVISION
</script>
<script>
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("")
window.visualState = async () => {
  const manifest = await fetch("/_openscience/lib/manifest.json").then((r) => r.json())
  const bad = []
  let bytes = 0
  for (const [name, entry] of Object.entries(manifest)) {
    const response = await fetch("/_openscience/lib/" + name.split("/").map(encodeURIComponent).join("/"))
    const body = await response.arrayBuffer()
    bytes += body.byteLength
    const hash = hex(await crypto.subtle.digest("SHA-256", body))
    if (response.status !== 200 || hash !== entry.sha256) bad.push(name + " " + response.status)
  }
  return {
    manifest,
    bad,
    bytes,
    sheets: [...sheets].sort(),
    globals: { d3: typeof d3, katex: typeof katex, Plotly: typeof Plotly, mermaid: typeof mermaid, molstar: typeof molstar, three: window.three ?? null },
  }
}
</script>`,
      )
      await ok("ses_libs", projectA, "open", { file: all })
      await pause(500)
      const seen = await state("ses_libs", projectA)
      const files = Object.keys(seen.manifest)
      assert.ok(files.length > 10, `the manifest lists ${files.length} files`)
      assert.deepEqual(seen.bad, [], "files not served with their manifest hash")
      assert.deepEqual(seen.sheets, ["katex", "molstar"])
      for (const [name, type] of Object.entries(seen.globals))
        assert.ok(type === "object" || type === "function" || /^\d+$/.test(String(type)), `${name}: ${type}`)
      await forget("ses_libs")
      const served = `${files.length} files, ${(seen.bytes / 1e6).toFixed(1)} MB, each with its manifest hash; d3, KaTeX, Plotly, mermaid, Mol* and three.js r${seen.globals.three} ran; both stylesheets loaded`
      if (!appDir) return served
      // Where main.mjs points the engine, and that the bundle is there and not in app.asar.
      const where = await engine(({ app }) => {
        const pathOf = process.getBuiltinModule("node:path")
        const { unpackedPath } = globalThis.__visualSmoke.load("./src/visual/files.mjs")
        const original = globalThis.__visualSmoke.load("original-fs")
        const lib = unpackedPath(pathOf.join(app.getAppPath(), "src", "visual", "lib"))
        return { appPath: app.getAppPath(), lib, folder: original.statSync(lib).isDirectory() }
      })
      const resources = path.join(appDir, "resources")
      assert.equal(where.appPath, path.join(resources, "app.asar"))
      assert.equal(where.lib, path.join(resources, "app.asar.unpacked", "src", "visual", "lib"))
      assert.equal(where.folder, true)
      // The bytes on disk there are the manifest's, and the manifest the page got is that one.
      const manifest = JSON.parse(await readFile(path.join(where.lib, "manifest.json"), "utf8"))
      assert.deepEqual(seen.manifest, manifest)
      for (const [name, entry] of Object.entries(manifest))
        assert.equal(
          createHash("sha256")
            .update(await readFile(path.join(where.lib, name)))
            .digest("hex"),
          entry.sha256,
          name,
        )
      if (!traceLog)
        return `${served}; main.mjs serves them from ${path.relative(appDir, where.lib)}, whose files match the manifest`
      // Under strace: the main process opened each one there, with O_NOFOLLOW, and got a
      // descriptor (a call another thread interrupted ends on a later "resumed" line).
      const log = (await readFile(traceLog, "utf8")).split("\n")
      const openedFrom = (name) =>
        log.some((line, index) => {
          if (!line.includes(`openat(AT_FDCWD, "${where.lib}/${name}", `) || !line.includes("O_NOFOLLOW")) return false
          if (/= \d+$/.test(line)) return true
          if (!line.endsWith("<unfinished ...>")) return false
          const tid = line.split(" ", 1)[0]
          const resumed = log.slice(index + 1).find((next) => next.startsWith(`${tid} <... openat resumed>`))
          return /= \d+$/.test(resumed ?? "")
        })
      const unopened = files.filter((name) => !openedFrom(name))
      assert.deepEqual(unopened, [], `not opened from ${where.lib}`)
      return `${served}; strace shows each of the ${files.length} opened from ${path.relative(appDir, where.lib)} with O_NOFOLLOW`
    },
  )

  await check(
    "the agent's zoom, close and new-window keys change nothing; the person's Ctrl+Plus zooms the workspace once",
    async () => {
      const workspace = () =>
        engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          return { zoom: window.webContents.getZoomLevel(), windows: BrowserWindow.getAllWindows().length }
        })
      // Menu shortcuts fire only in the focused window: the smoke's own window takes focus.
      const focused = await engine(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
        window.focus()
        window.webContents.focus()
        await new Promise((resolve) => setTimeout(resolve, 300))
        return window.isFocused()
      })
      if (!focused)
        return "SKIP: the workspace window does not have the compositor's focus, so menu shortcuts cannot fire"
      const setZoom = (level) =>
        engine(
          ({ BrowserWindow }, input) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
              .webContents.setZoomLevel(input),
          level,
        )
      const clearInput = () =>
        engine(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
            .webContents.executeJavaScript("window.__smokeInput.splice(0)"),
        )
      // Off the default, so that Actual Size would show.
      await setZoom(1)
      try {
        await ok("ses_zoom", projectA, "open", { file: smoke })
        await attach("ses_zoom")
        const before = await workspace()
        const keys = ["Control+=", "Control++", "Control+Shift+=", "Control+0", "Control+-", "Control+w", "Control+n"]
        for (const key of keys)
          await ok("ses_zoom", projectA, "act", { selector: "#slider", act: { kind: "key", label: "Key", key } })
        await pause(500)
        const after = await workspace()
        assert.deepEqual(after, before, `the agent's ${keys.join(", ")} changed the workspace`)
        const agentInput = await clearInput()
        assert.deepEqual(agentInput, [], `the agent's keys reached the workspace: ${JSON.stringify(agentInput)}`)

        await engine(() => globalThis.__visualSmoke.engine().takeOver("ses_zoom"))
        await engine(() => {
          const contents = globalThis.__visualSmoke.engine().pages.contents("ses_zoom")
          contents.sendInputEvent({ type: "keyDown", keyCode: "Plus", modifiers: ["control"] })
          contents.sendInputEvent({ type: "keyUp", keyCode: "Plus", modifiers: ["control"] })
        })
        await pause(500)
        const zoomed = await workspace()
        const personInput = await clearInput()
        await engine(() => globalThis.__visualSmoke.engine().handBack("ses_zoom"))
        assert.equal(zoomed.windows, before.windows, "the person's Ctrl+Plus changed the window count")
        assert.equal(
          zoomed.zoom,
          before.zoom + 0.5,
          `the person's Ctrl+Plus took the zoom level from ${before.zoom} to ${zoomed.zoom} (input ${JSON.stringify(personInput)})`,
        )
        return `the agent's ${keys.join(", ")} left zoom level ${before.zoom} and ${before.windows} windows; the person's Ctrl+Plus zoomed the workspace once, to ${zoomed.zoom}`
      } finally {
        await setZoom(0)
        // This check's take-over notes are not the overlay check's.
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          const notes = await engine(() => globalThis.__visualSmokeNotes)
          if (notes.some((note) => note.body.sessionID === "ses_zoom" && note.body.note === "handed_back")) break
          await pause(50)
        }
        await engine(() => {
          const notes = globalThis.__visualSmokeNotes
          notes.splice(0, notes.length, ...notes.filter((note) => note.body.sessionID !== "ses_zoom"))
        })
        await engine(() => globalThis.__visualSmoke.engine().forget("ses_zoom"))
      }
    },
  )

  await check("act drag on the slider, with the agent cursor visible in the overlay", async () => {
    await attach("ses_smoke")
    const [slider] = (await ok("ses_smoke", projectA, "inspect", { selector: "#slider" })).result.elements
    const box = slider.box
    const to = { x: box.x + box.width - 2, y: box.y + box.height / 2 }
    await ok("ses_smoke", projectA, "act", {
      selector: "#slider",
      act: { kind: "drag", label: "Drag the slider", to: { point: to } },
    })
    const moved = await state("ses_smoke", projectA)
    assert.ok(moved.slider > 90, `the slider is at ${moved.slider}`)
    await pause(400)
    const drawn = await overlay()
    assert.ok(drawn, "no overlay page")
    assert.equal(drawn.visible, "true")
    assert.equal(drawn.opacity, "1")
    assert.equal(drawn.label, "Drag the slider")
    // The arrow's tip (2, 2 in its box) sits on the slider's centre, where the drag began.
    assert.ok(Math.abs(drawn.transform.e + 2 - (box.x + box.width / 2)) < 2, `cursor x ${drawn.transform.e}`)
    assert.ok(Math.abs(drawn.transform.f + 2 - (box.y + box.height / 2)) < 2, `cursor y ${drawn.transform.f}`)
    return `slider 50 -> ${moved.slider}; cursor at (${drawn.transform.e + 2}, ${drawn.transform.f + 2})`
  })

  await check("capture is not blank", async () => {
    const body = await ok("ses_smoke", projectA, "capture")
    const info = await notBlank(body.images[0], "capture")
    return `${info.width}x${info.height}, ${info.colours} colours sampled`
  })

  await check(
    "a click on the overlay takes over: the next act is refused with 409 and the sidecar got took_over",
    async () => {
      const before = await state("ses_smoke", projectA)
      await engine(({ webContents }) => {
        const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/overlay.html"))
        contents.sendInputEvent({ type: "mouseMove", x: 120, y: 120 })
        contents.sendInputEvent({ type: "mouseDown", x: 120, y: 120, button: "left", clickCount: 1 })
        contents.sendInputEvent({ type: "mouseUp", x: 120, y: 120, button: "left", clickCount: 1 })
      })
      const settled = Date.now() + 5_000
      while (
        (await engine(() => globalThis.__visualSmoke.engine().control.state("ses_smoke").control)) !== "person" &&
        Date.now() < settled
      )
        await pause(50)
      const refused = await command("ses_smoke", projectA, "act", {
        selector: "#slider",
        act: { kind: "click", label: "Click" },
      })
      assert.equal(refused.status, 409)
      assert.deepEqual(refused.body, { ok: false, refused: "person" })
      const noted = Date.now() + 5_000
      let notes = []
      while (Date.now() < noted) {
        notes = await engine(() => globalThis.__visualSmokeNotes)
        if (notes.length) break
        await pause(50)
      }
      assert.deepEqual(notes, [{ body: { sessionID: "ses_smoke", note: "took_over" }, status: 204 }])
      // The click stayed in the overlay, and the overlay left the window.
      const after = await state("ses_smoke", projectA)
      assert.equal(after.clicks, before.clicks, "the take-over click reached the page")
      // It leaves once it has drawn its last change (at most 600 ms).
      let children = []
      for (const deadline = Date.now() + 2_000; Date.now() < deadline; await pause(50)) {
        children = await engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().startsWith("http://127.0.0.1:"),
          )
          return window.contentView.children.map((view) => view.webContents?.getURL() ?? "")
        })
        if (!children.some((url) => url.endsWith("/overlay.html"))) break
      }
      assert.ok(!children.some((url) => url.endsWith("/overlay.html")), `the overlay is still shown: ${children}`)
      return `sidecar answered ${notes[0].status} to took_over`
    },
  )

  // (a) Coordinates on a scrolled page.
  // For someone recording the screen: OPENSCIENCE_VISUAL_SMOKE_COUNTDOWN=<seconds>
  // counts down, in the page on screen and on stdout, before (a)'s click and
  // before (b) begins. Off by default.
  const countdownSeconds = Number(process.env.OPENSCIENCE_VISUAL_SMOKE_COUNTDOWN ?? 0)
  async function countdown(sessionID, what) {
    if (!(countdownSeconds > 0)) return
    const show = (text) =>
      engine(
        ({}, input) =>
          globalThis.__visualSmoke.engine().pages.contents(input.sessionID).executeJavaScript(`(() => {
              let box = document.getElementById("__smokeCountdown")
              if (${JSON.stringify(input.text)} === "") return box?.remove()
              if (!box) {
                box = document.createElement("div")
                box.id = "__smokeCountdown"
                // Top left, clear of the pages' targets (the red button starts at x 300), and never hit by a click.
                box.style = "position:fixed;left:8px;top:8px;width:270px;padding:12px;box-sizing:border-box;" +
                  "font:bold 30px sans-serif;color:#fff;background:#1d4ed8;border-radius:8px;" +
                  "z-index:2147483647;pointer-events:none"
                document.documentElement.append(box)
              }
              box.textContent = ${JSON.stringify(input.text)}
            })()`),
        { sessionID, text },
      )
    for (let n = countdownSeconds; n > 0; n--) {
      console.log(`COUNTDOWN ${n} ${what}`)
      await show(`${what} in ${n}…`)
      await pause(1_000)
    }
    await show("")
  }

  const coords = await page(
    projectA,
    "coords",
    "Coordinates",
    `<div style="height:2400px;position:relative">
<button id="target" style="position:absolute;left:300px;top:500px;width:160px;height:60px;border:0;background:#ff0000"></button>
</div>
<script>
const hits = []
document.addEventListener("click", (event) => hits.push({ id: event.target.id, x: event.clientX, y: event.clientY }))
addEventListener("load", () => scrollTo(0, 300))
window.visualState = () => {
  const r = document.getElementById("target").getBoundingClientRect()
  return { hits, scrollY, dpr: devicePixelRatio, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }
}
</script>`,
  )
  await check("(a) act click and capture hit the element on a page scrolled by 300 px", async () => {
    await ok("ses_coords", projectA, "open", { file: coords })
    await attach("ses_coords")
    const settled = Date.now() + 5_000
    while ((await state("ses_coords", projectA)).scrollY !== 300 && Date.now() < settled) await pause(50)
    await countdown("ses_coords", "Clicking")
    await ok("ses_coords", projectA, "act", { selector: "#target", act: { kind: "click", label: "Click the button" } })
    const after = await state("ses_coords", projectA)
    assert.equal(after.scrollY, 300)
    assert.equal(after.hits.length, 1, `hits: ${JSON.stringify(after.hits)}`)
    const hit = after.hits[0]
    const r = after.rect
    assert.equal(hit.id, "target")
    assert.ok(
      hit.x >= r.x && hit.x <= r.x + r.width && hit.y >= r.y && hit.y <= r.y + r.height,
      JSON.stringify({ hit, r }),
    )
    const body = await ok("ses_coords", projectA, "capture", { selector: "#target" })
    const info = await pixels(body.images[0].data, true)
    const tolerance = 2 * after.dpr
    assert.ok(Math.abs(info.width - r.width * after.dpr) <= tolerance, `width ${info.width} vs ${r.width * after.dpr}`)
    assert.ok(
      Math.abs(info.height - r.height * after.dpr) <= tolerance,
      `height ${info.height} vs ${r.height * after.dpr}`,
    )
    // The clip is on the button, not offset by the scroll: the image is the button's red.
    assert.ok(info.red > 0.9, `only ${Math.round(info.red * 100)}% of the capture is the button`)
    return `click at (${hit.x}, ${hit.y}) in box ${JSON.stringify(r)}; capture ${info.width}x${info.height} at dpr ${after.dpr}, ${Math.round(info.red * 100)}% red`
  })

  // (b) A page switched away from is parked for rendering.
  await check("(b) a parked page captures and renders 3 frames, not blank, distinct, under 10 s", async () => {
    // Shown in the page still on screen: the one (b) renders is parked.
    await countdown("ses_coords", "Parking")
    await engine(() => globalThis.__visualSmoke.engine().control.handBack("ses_smoke"))
    const attached = await engine(() => globalThis.__visualSmoke.engine().pages.isAttached("ses_smoke"))
    assert.equal(attached, false, "ses_smoke is still attached")
    // Each DevTools-Protocol call on the page and how long it took, for a failure's message.
    // Also where the page sits at each screenshot, and whether the host window is ever shown.
    await engine(({ BrowserWindow }, id) => {
      const contents = globalThis.__visualSmoke.engine().pages.contents(id)
      const dbg = contents.debugger
      const send = dbg.sendCommand.bind(dbg)
      globalThis.__visualSmokeCalls = []
      globalThis.__visualSmokePlaces = []
      globalThis.__visualSmokeHostShown = false
      const host = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "OpenScience visual host")
      globalThis.__visualSmokeHostListener = () => (globalThis.__visualSmokeHostShown = true)
      host.on("show", globalThis.__visualSmokeHostListener)
      dbg.sendCommand = (method, params) => {
        const call = { method, at: Date.now() }
        globalThis.__visualSmokeCalls.push(call)
        if (method === "Page.captureScreenshot") {
          for (const window of BrowserWindow.getAllWindows()) {
            const view = window.contentView.children.find((child) => child.webContents === contents)
            if (view)
              globalThis.__visualSmokePlaces.push({
                window: window.getTitle(),
                content: window.getContentSize()[0],
                x: view.getBounds().x,
                hostVisible: host.isVisible(),
              })
          }
        }
        return send(method, params).finally(() => (call.ms = Date.now() - call.at))
      }
    }, "ses_smoke")
    const calls = () =>
      engine(() => globalThis.__visualSmokeCalls.map((call) => `${call.method}:${call.ms ?? "pending"}`).join(" "))
    const started = Date.now()
    const capture = await ok("ses_smoke", projectA, "capture").catch(async (error) => {
      throw new Error(`${error.message}; calls ${await calls()}`)
    })
    const frames = await ok("ses_smoke", projectA, "frames", { positions: [0, 1, 2] }).catch(async (error) => {
      throw new Error(`${error.message}; calls ${await calls()}`)
    })
    const elapsed = Date.now() - started
    await notBlank(capture.images[0], "parked capture")
    assert.equal(frames.images.length, 3)
    for (const image of frames.images) await notBlank(image, image.label)
    const data = frames.images.map((image) => image.data)
    assert.equal(new Set(data).size, 3, "frames are not distinct")
    assert.ok(elapsed < 10_000, `took ${elapsed} ms`)
    const seen = await engine(({ BrowserWindow }) => {
      const host = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "OpenScience visual host")
      host.removeListener("show", globalThis.__visualSmokeHostListener)
      return {
        shown: globalThis.__visualSmokeHostShown,
        visible: host.isVisible(),
        places: globalThis.__visualSmokePlaces,
      }
    })
    assert.equal(seen.shown, false, "the host window was shown during the parked renders")
    assert.equal(seen.visible, false)
    // Every screenshot was taken with the page parked at the workspace window's corner, all but one pixel outside it.
    assert.equal(seen.places.length, 4, JSON.stringify(seen.places))
    for (const place of seen.places) {
      assert.notEqual(place.window, "OpenScience visual host", JSON.stringify(place))
      assert.equal(place.x, place.content - 1, JSON.stringify(place))
    }
    return `capture + 3 frames in ${elapsed} ms (${frames.images.map((image) => image.label).join(", ")}); parked at x ${seen.places[0].x} in the ${seen.places[0].content} px wide workspace window; host window never shown`
  })

  // (h) Capturing an element of the page the person is looking at changes nothing on screen.
  const steady = await page(
    projectA,
    "steady",
    "Steady",
    `<div style="height:1600px;position:relative;background:#fff">
<button id="target" style="position:absolute;left:300px;top:200px;width:160px;height:60px;border:0;background:#ff0000"></button>
<!-- At the top, so a capture's scroll to the nearest edge leaves the page where it is. -->
<div id="tall" style="position:absolute;left:40px;top:0;width:120px;height:1500px;background:linear-gradient(#0050ff,#00c060)"></div>
</div>
<script>
const resizes = []
addEventListener("resize", () => resizes.push(["window", innerWidth, innerHeight]))
visualViewport.addEventListener("resize", () => resizes.push(["visualViewport", visualViewport.width, visualViewport.height]))
window.visualState = () => ({ resizes, width: innerWidth, height: innerHeight })
</script>`,
  )
  await check(
    "(h) element captures, one taller than the viewport, and a figure leave the page on screen as it was",
    async () => {
      await ok("ses_steady", projectA, "open", { file: steady })
      await attach("ses_steady")
      await pause(500)
      // The cursor (a) left on its red button went with that conversation's page.
      const cursorLeft = await overlay()
      assert.notEqual(
        cursorLeft?.visible,
        "true",
        `the last conversation's cursor is still shown: ${JSON.stringify(cursorLeft)}`,
      )
      // Attaching sized the page; only what the captures do counts. Each
      // screenshot's parameters are kept: a clip is what resizes the page on
      // screen, and it is seen this way without a screen to look at.
      await engine(async ({}, id) => {
        const contents = globalThis.__visualSmoke.engine().pages.contents(id)
        await contents.executeJavaScript("resizes.length = 0")
        const dbg = contents.debugger
        const send = dbg.sendCommand.bind(dbg)
        globalThis.__visualSmokeShots = []
        dbg.sendCommand = (method, params) => {
          if (method === "Page.captureScreenshot") globalThis.__visualSmokeShots.push(params ?? {})
          return send(method, params)
        }
      }, "ses_steady")
      const { execFile } = await import("node:child_process")
      const run = (file, args) =>
        new Promise((resolve) =>
          execFile(file, args, { encoding: "utf8" }, (error, stdout) => resolve(error ? undefined : stdout)),
        )
      // The pane on screen, when this window is on a workspace a monitor shows and grim can grab it.
      let region
      if (process.env.HYPRLAND_INSTANCE_SIGNATURE && (await run("grim", ["-h"])) !== undefined) {
        const pid = mainPid
        const client = JSON.parse((await run("hyprctl", ["clients", "-j"])) ?? "[]").find(
          (c) => c.pid === pid && c.title === "OpenScience",
        )
        const shown = JSON.parse((await run("hyprctl", ["monitors", "-j"])) ?? "[]").map((m) => m.activeWorkspace.id)
        if (client && shown.includes(client.workspace.id)) {
          const content = await engine(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
              .getContentSize(),
          )
          // The menu bar sits above the content area.
          const top = client.at[1] + client.size[1] - content[1]
          region = `${client.at[0] + RECT.x + 4},${top + RECT.y + 4} ${RECT.width - 8}x${RECT.height - 8}`
        }
      }
      const frames = region ? await mkdtemp(path.join(os.tmpdir(), "openscience-visual-smoke-frames-")) : undefined
      try {
        const grab = (name) => run("grim", ["-g", region, path.join(frames, name)])
        if (region) await grab("before.png")
        let grabbing = Boolean(region)
        let n = 0
        const grabber = (async () => {
          while (grabbing) await grab(`during-${String(n++).padStart(3, "0")}.png`)
        })()
        const started = Date.now()
        for (let i = 0; i < 20; i++) await ok("ses_steady", projectA, "capture", { selector: "#target" })
        await ok("ses_steady", projectA, "capture")
        const elapsed = Date.now() - started
        const seen = await state("ses_steady", projectA)
        const shots = await engine(() => globalThis.__visualSmokeShots.splice(0))
        assert.equal(shots.length, 21, JSON.stringify(shots))
        assert.deepEqual(
          shots.filter((shot) => shot.clip),
          [],
          "a capture of what is in the viewport used a clip, which resizes the page on screen while it draws",
        )
        assert.deepEqual(
          seen.resizes,
          [],
          `the page's viewport was resized while it was captured: ${JSON.stringify(seen.resizes)}`,
        )
        // What only Chromium can draw distorts the view: an element taller than
        // the viewport (by a clip) and a figure (paper mode, a device-metrics
        // override, beyond the viewport). The person sees a still meanwhile.
        // Each still the overlay reports drawn: one up and one down per operation.
        await engine(({ webContents }) => {
          const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/overlay.html"))
          globalThis.__visualSmokeStills = 0
          contents.ipc.on("visual-overlay:still", () => globalThis.__visualSmokeStills++)
        })
        const tall = await ok("ses_steady", projectA, "capture", { selector: "#tall" })
        const tallImage = await notBlank(tall.images[0], "tall element")
        const clipped = await engine(() => globalThis.__visualSmokeShots.splice(0))
        assert.ok(
          clipped.some((shot) => shot.clip),
          `the element taller than the viewport was not captured by a clip: ${JSON.stringify(clipped)}`,
        )
        const figure = await ok(
          "ses_steady",
          projectA,
          "figure",
          { file: steady, figure: { name: "fig-steady", width_mm: 89, dpi: 300, formats: ["pdf", "png"] } },
          90_000,
        )
        assert.deepEqual(figure.result.files, ["figures/fig-steady.pdf", "figures/fig-steady.png"])
        const url = await engine(() => globalThis.__visualSmoke.engine().pages.contents("ses_steady").getURL())
        assert.ok(!url.includes("paper=1"), url)
        await pause(300)
        grabbing = false
        await grabber
        const shown = await overlay()
        const still = await engine(async ({ webContents }) => {
          const contents = webContents.getAllWebContents().find((c) => c.getURL().endsWith("/overlay.html"))
          return contents?.executeJavaScript(`document.getElementById("still").dataset.visible ?? "unset"`)
        })
        assert.notEqual(still, "true", "the still is left over the page")
        const stills = await engine(() => globalThis.__visualSmokeStills)
        assert.ok(stills >= 4, `the overlay drew ${stills} still changes, not one up and one down per operation`)
        const distorted = `the tall element (${tallImage.width}x${tallImage.height}, by a clip) and a figure under ${stills / 2} still(s), none left; cursor ${shown?.visible}`
        if (!region)
          return `21 captures in ${elapsed} ms, no viewport resize; ${distorted}; no screen check (the window is not on a visible Hyprland workspace, or there is no grim)`
        const names = (await readdir(frames)).filter((name) => name.startsWith("during-")).sort()
        const diffs = await engine(
          ({ nativeImage }, input) => {
            const load = (name) => nativeImage.createFromPath(`${input.dir}/${name}`).toBitmap()
            const base = load("before.png")
            return input.names.map((name) => {
              const frame = load(name)
              if (frame.length !== base.length) return 1
              let changed = 0
              let samples = 0
              for (let i = 0; i + 3 < base.length; i += 4 * 7) {
                samples++
                if (
                  Math.abs(frame[i] - base[i]) +
                    Math.abs(frame[i + 1] - base[i + 1]) +
                    Math.abs(frame[i + 2] - base[i + 2]) >
                  60
                )
                  changed++
              }
              return changed / samples
            })
          },
          { dir: frames, names },
        )
        const worst = Math.max(0, ...diffs)
        assert.ok(names.length >= 3, `only ${names.length} screen frames were grabbed`)
        assert.ok(
          worst < 0.02,
          `a screen frame differs from the page as shown in ${Math.round(worst * 100)}% of the pane (frames ${frames})`,
        )
        return `21 captures in ${elapsed} ms, no viewport resize; ${distorted}; ${names.length} screen frames of the pane, the most changed differs in ${(worst * 100).toFixed(2)}%`
      } finally {
        if (frames && !process.env.OPENSCIENCE_VISUAL_SMOKE_KEEP_FRAMES)
          await rm(frames, { recursive: true, force: true })
      }
    },
  )

  // (c) DevTools opened on the page while a command runs.
  const slow = await page(
    projectA,
    "slow",
    "Slow state",
    `<p>slow</p><script>
window.__boot = Math.random()
window.visualState = () => new Promise((resolve) => setTimeout(() => resolve({ boot: window.__boot }), 4000))
</script>`,
  )
  await check("(c) DevTools opened mid-command: no 30 s timeout, no crash-reload", async () => {
    await ok("ses_devtools", projectA, "open", { file: slow })
    await attach("ses_devtools")
    const read = () =>
      engine(
        ({}, id) => globalThis.__visualSmoke.engine().pages.contents(id).executeJavaScript("window.__boot"),
        "ses_devtools",
      )
    const boot = await read()
    const started = Date.now()
    const running = command("ses_devtools", projectA, "inspect", {}, 45_000)
    await pause(800)
    const devtools = engine(
      ({}, id) =>
        new Promise((resolve) => {
          const contents = globalThis.__visualSmoke.engine().pages.contents(id)
          const timer = setTimeout(() => resolve(contents.isDevToolsOpened()), 3_000)
          contents.once("devtools-opened", () => {
            clearTimeout(timer)
            resolve(true)
          })
          contents.openDevTools({ mode: "detach", activate: false })
        }),
      "ses_devtools",
    )
    const reply = await running
    const elapsed = Date.now() - started
    const opened = await devtools
    const next = await command("ses_devtools", projectA, "inspect", {}, 45_000)
    await engine(({}, id) => globalThis.__visualSmoke.engine().pages.contents(id).closeDevTools(), "ses_devtools")
    const bootAfter = await read()
    assert.ok(elapsed < 15_000, `the command took ${elapsed} ms`)
    assert.equal(bootAfter, boot, "the page was reloaded")
    if (reply.status !== 200) assert.ok(typeof reply.body.error === "string" && reply.body.error.length > 0)
    if (!opened)
      return `SKIP: openDevTools did not open DevTools on the page within 3 s while the engine's debugger was attached, so no command ran under DevTools; the in-flight command answered ${reply.status} after ${elapsed} ms and the page was not reloaded`
    return `in flight: ${reply.status} ${reply.status === 200 ? JSON.stringify(reply.body.result.state) : reply.body.error} after ${elapsed} ms; DevTools open: ${opened}; next command with DevTools open: ${next.status} ${next.status === 200 ? "ok" : next.body.error}; page not reloaded`
  })

  // (d) A hung page does not take another conversation's page with it.
  const hang = await page(
    projectA,
    "hang",
    "Hang",
    `<button id="hang" style="margin:40px;width:200px;height:60px">hang</button>
<script>
window.__boot = Math.random()
document.getElementById("hang").addEventListener("click", () => { while (true) {} })
window.visualState = () => ({ alive: true, boot: window.__boot })
</script>`,
  )
  await check("(d) a hang in one conversation leaves the other conversation's page answering", async () => {
    await ok("ses_hang", projectA, "open", { file: hang })
    await ok("ses_other", projectA, "open", { file: hang })
    const processes = await engine(() => {
      const pages = globalThis.__visualSmoke.engine().pages
      return [pages.contents("ses_hang").getOSProcessId(), pages.contents("ses_other").getOSProcessId()]
    })
    // What the hung page's webContents goes through, for a failure's message.
    await engine(({}, id) => {
      const contents = globalThis.__visualSmoke.engine().pages.contents(id)
      const t0 = Date.now()
      globalThis.__visualSmokeEvents = []
      const note =
        (name) =>
        (...args) =>
          globalThis.__visualSmokeEvents.push(
            `${name}@${Date.now() - t0}${name === "did-fail-load" ? `:${args[1]}:${args[2]}` : ""}`,
          )
      for (const name of ["render-process-gone", "did-start-loading", "did-finish-load", "did-fail-load", "dom-ready"])
        contents.on(name, note(name))
      contents.debugger.on("detach", (_event, reason) =>
        globalThis.__visualSmokeEvents.push(`detach:${reason}@${Date.now() - t0}`),
      )
    }, "ses_hang")
    const started = Date.now()
    const hung = command(
      "ses_hang",
      projectA,
      "act",
      { selector: "#hang", act: { kind: "click", label: "Hang" } },
      60_000,
    )
    await pause(2_000)
    const settle = (reply) => reply.catch((error) => ({ status: 0, body: { error: error.message } }))
    const during = await settle(command("ses_other", projectA, "inspect", {}, 40_000))
    const duringMs = Date.now() - started
    const reply = await settle(hung)
    const timedOut = Date.now() - started
    const after = await settle(command("ses_other", projectA, "inspect", {}, 40_000))
    const before = await engine(({}, id) => {
      const contents = globalThis.__visualSmoke.engine().pages.contents(id)
      const dbg = contents.debugger
      const send = dbg.sendCommand.bind(dbg)
      globalThis.__visualSmokeCalls = []
      dbg.sendCommand = (method, params) => {
        const call = { method, at: Date.now() }
        globalThis.__visualSmokeCalls.push(call)
        return send(method, params).finally(() => (call.ms = Date.now() - call.at))
      }
      return { crashed: contents.isCrashed(), loading: contents.isLoading(), attached: dbg.isAttached() }
    }, "ses_hang")
    const recoveryStarted = Date.now()
    const recovered = await settle(command("ses_hang", projectA, "inspect", {}, 40_000))
    const recoveryMs = Date.now() - recoveryStarted
    const calls = await engine(() =>
      globalThis.__visualSmokeCalls.map((call) => `${call.method}:${call.ms ?? "pending"}`).join(" "),
    )
    const seen = {
      pids: processes,
      hang: [reply.status, reply.body.error ?? "ok", timedOut],
      otherDuring: [during.status, during.body.error ?? "ok", duringMs],
      otherAfter: [after.status, after.body.error ?? "ok"],
      hungAfterReload: [recovered.status, recovered.body.error ?? "ok", recoveryMs, before, calls],
      events: await engine(() => globalThis.__visualSmokeEvents.join(" ")),
    }
    const summary = JSON.stringify(seen)
    assert.equal(reply.status, 500, summary)
    assert.equal(reply.body.error, "The page stopped responding and was reloaded.", summary)
    assert.equal(during.status, 200, summary)
    assert.equal(after.status, 200, summary)
    assert.equal(after.body.result.state.alive, true, summary)
    assert.equal(recovered.status, 200, summary)
    assert.equal(recovered.body.result.state.alive, true, summary)
    assert.ok(recoveryMs < 10_000, summary)
    return `renderer pids ${processes.join(" / ")}; other answered at ${duringMs} ms during the hang; hang timed out after ${timedOut} ms; hung page answered its next inspect in ${recoveryMs} ms (${await engine(() => globalThis.__visualSmokeEvents.join(" "))})`
  })

  // (e) No network, and storage kept per project.
  const network = `<p>net</p><script>
window.visualState = async () => {
  const fetched = await fetch("http://127.0.0.1:${sidecarPort}/global/health").then((r) => "ok:" + r.status, (e) => "fail:" + e.message)
  const socket = await new Promise((resolve) => {
    try {
      const ws = new WebSocket("ws://127.0.0.1:${sidecarPort}/")
      ws.onopen = () => resolve("open")
      ws.onerror = () => resolve("error")
      setTimeout(() => resolve("timeout"), 3000)
    } catch (e) { resolve("throw:" + e.message) }
  })
  let stored
  try { stored = localStorage.getItem("smoke-key"); if (!stored) localStorage.setItem("smoke-key", location.host) } catch (e) { stored = "throw:" + e.message }
  return { fetched, socket, stored, now: localStorage.getItem("smoke-key") }
}
</script>`
  const netA = await page(projectA, "net", "Net A", network)
  const netB = await page(projectB, "net", "Net B", network)
  await check("(e) the sidecar is unreachable by fetch and WebSocket; localStorage stays in its project", async () => {
    await ok("ses_net_a", projectA, "open", { file: netA })
    const a = await state("ses_net_a", projectA)
    await ok("ses_net_b", projectB, "open", { file: netB })
    const b = await state("ses_net_b", projectB)
    assert.ok(a.fetched.startsWith("fail:"), `fetch: ${a.fetched}`)
    assert.notEqual(a.socket, "open", "the WebSocket opened")
    assert.ok(b.fetched.startsWith("fail:"), `fetch from B: ${b.fetched}`)
    // A wrote its key, so storage works at all; B does not see it.
    assert.ok(a.now && !a.now.startsWith("throw"), `localStorage in A: ${a.now}`)
    assert.equal(b.stored, null, `B sees ${b.stored}`)
    return `fetch ${a.fetched}; WebSocket ${a.socket}; A stored ${a.now}; B saw ${b.stored}`
  })

  // (f) A workspace window on a Hyprland workspace nobody is looking at.
  await check(
    "(f) on an inactive Hyprland workspace a parked page captures and renders frames, and an attached page captures and acts",
    async () => {
      const { execFileSync } = await import("node:child_process")
      const hypr = (...args) => execFileSync("hyprctl", args, { encoding: "utf8" })
      if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return "SKIP: not running on Hyprland"
      try {
        hypr("version")
      } catch {
        return "SKIP: hyprctl is not available"
      }
      const pid = mainPid
      const client = () => JSON.parse(hypr("clients", "-j")).find((c) => c.pid === pid && c.title === "OpenScience")
      const shown = () => JSON.parse(hypr("monitors", "-j")).map((m) => m.activeWorkspace.id)
      const own = client()
      assert.ok(own, "the smoke's workspace window is not among Hyprland's clients")
      const taken = new Set(JSON.parse(hypr("workspaces", "-j")).map((w) => w.id))
      const target = [91, 92, 93, 94, 95, 96, 97, 98, 99].find((id) => !taken.has(id))
      assert.ok(target, "no free workspace")
      await ok("ses_away_parked", projectA, "open", { file: smoke })
      await ok("ses_away_shown", projectA, "open", { file: smoke })
      await attach("ses_away_shown")
      hypr("dispatch", "movetoworkspacesilent", `${target},address:${own.address}`)
      try {
        await pause(500)
        const moved = client()
        assert.equal(moved.workspace.id, target)
        assert.ok(!shown().includes(target), "the workspace is on screen")
        // Electron cannot tell: the window still counts as visible.
        const seen = await engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "OpenScience")
          return { visible: window.isVisible(), minimized: window.isMinimized() }
        })
        assert.deepEqual(seen, { visible: true, minimized: false })
        // Long enough for a compositor to stop sending frames to a window out of sight.
        await pause(5_000)
        const timed = async (run) => {
          const started = Date.now()
          const body = await run()
          return [body, Date.now() - started]
        }
        const [capture, captureMs] = await timed(() => ok("ses_away_parked", projectA, "capture", {}))
        const [frames, framesMs] = await timed(() =>
          ok("ses_away_parked", projectA, "frames", { positions: [0, 1, 2] }),
        )
        await notBlank(capture.images[0], "parked capture")
        for (const image of frames.images) await notBlank(image, image.label)
        assert.equal(new Set(frames.images.map((image) => image.data)).size, 3, "frames are not distinct")
        const [shot, shotMs] = await timed(() => ok("ses_away_shown", projectA, "capture", {}))
        await notBlank(shot.images[0], "attached capture")
        const [, actMs] = await timed(() =>
          ok("ses_away_shown", projectA, "act", { selector: "#slider", act: { kind: "click", label: "Click" } }),
        )
        const times = { captureMs, framesMs, shotMs, actMs }
        for (const [name, ms] of Object.entries(times)) assert.ok(ms < 5_000, `${name} ${ms}`)
        return `window on workspace ${target} (on screen: ${shown().join(", ")}); parked capture ${captureMs} ms, 3 frames ${framesMs} ms; attached capture ${shotMs} ms, act ${actMs} ms`
      } finally {
        hypr("dispatch", "movetoworkspacesilent", `${own.workspace.id},address:${own.address}`)
        await pause(300)
      }
    },
  )

  await check(
    "an agent's key shortcuts stay in the page; the person's go to the workspace, except editing keys",
    async () => {
      const workspaceInput = () =>
        electron.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
            .webContents.executeJavaScript("window.__smokeInput.splice(0)"),
        )
      // Reopened: earlier checks opened more pages than the engine keeps.
      await ok("ses_smoke", projectA, "open", { file: smoke })
      await attach("ses_smoke")
      // The person's keys go where the window manager sends them: without its focus, nowhere to observe.
      const focused = await engine(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
          .isFocused(),
      )
      if (!focused)
        return "SKIP: the workspace window does not have the compositor's focus, so the person's keys cannot be observed"
      // Dispatched through the DevTools Protocol while the agent drives: none may reach the workspace.
      for (const key of ["Control+Shift+z", "Control+k"])
        await ok("ses_smoke", projectA, "act", { selector: "#slider", act: { kind: "key", label: "Key", key } })
      await pause(300)
      const agent = await workspaceInput()
      assert.deepEqual(agent, [], `the agent's keys reached the workspace: ${JSON.stringify(agent)}`)
      // The person's keys, delivered to the page as the window would deliver them.
      await engine(() => globalThis.__visualSmoke.engine().takeOver("ses_smoke"))
      await engine(() => {
        const contents = globalThis.__visualSmoke.engine().pages.contents("ses_smoke")
        for (const [keyCode, modifiers] of [
          ["z", ["control", "shift"]],
          ["j", ["control"]],
        ]) {
          contents.sendInputEvent({ type: "keyDown", keyCode, modifiers })
          contents.sendInputEvent({ type: "keyUp", keyCode, modifiers })
        }
      })
      await pause(300)
      const person = (await workspaceInput()).map((event) => `${event.type}:${event.key}`)
      await engine(() => globalThis.__visualSmoke.engine().handBack("ses_smoke"))
      if (person.length === 0)
        return "SKIP: the person side was not exercised (keys sent to the page did not pass through before-input-event); the agent's Control+Shift+z and Control+k did not reach the workspace"
      assert.deepEqual(person, ["keydown:j"], "the person's keys in the workspace")
      return "the agent's Control+Shift+z and Control+k stayed in the page; the person's Control+j reached the workspace and Control+Shift+z did not"
    },
  )

  // Task 11: record, figure and the pane's exports.
  const output = await import(new URL("../src/visual/output.mjs", import.meta.url).href)
  const { execFile } = await import("node:child_process")
  const run = (file, args) =>
    new Promise((resolve) =>
      execFile(file, args, { encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) =>
        resolve({ missing: error?.code === "ENOENT", code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      ),
    )
  /** ffprobe's duration and decoded frame count, when ffprobe is installed. */
  const probe = async (file) => {
    const result = await run("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "format=duration:stream=nb_read_frames,codec_name,width,height",
      "-of",
      "json",
      file,
    ])
    if (result.missing) return undefined
    assert.equal(result.code, 0, `ffprobe failed: ${result.stderr}`)
    const json = JSON.parse(result.stdout)
    return {
      duration: Number(json.format.duration),
      frames: Number(json.streams[0].nb_read_frames),
      stream: json.streams[0],
    }
  }
  const within10 = (seconds, label) =>
    assert.ok(Math.abs(seconds - 10) <= 1, `${label}: ${seconds} s is not within 10% of 10 s`)
  /** Records 10 s of `sessionID`'s page and checks the file plays back for that long. */
  const recordTen = async (sessionID, file) => {
    const body = await ok(sessionID, projectA, "record", { file, duration: 10 }, 90_000)
    const name = path.basename(path.dirname(file))
    assert.equal(body.result.path, `visuals/${name}/exports/${name}.webm`)
    const written = path.join(projectA, body.result.path)
    const bytes = await readFile(written)
    assert.equal(bytes.length, body.result.size)
    within10(body.result.duration, "reported duration")
    within10(output.webmDuration(bytes) / 1000, "declared Duration")
    // The last frame's timestamp: how long it really plays.
    within10(output.webmLastTimestamp(bytes) / 1000, "last frame")
    const probed = await probe(written)
    if (probed) {
      within10(probed.duration, "ffprobe duration")
      assert.ok(probed.frames >= 50, `ffprobe decoded only ${probed.frames} frames`)
    } else console.log("SKIP ffprobe is not installed; the WebM was checked by its own timestamps only")
    return { ...body.result, ffprobe: probed }
  }
  const canvasPage = await page(
    projectA,
    "rec-canvas",
    "Recorded canvas",
    `<canvas id="c" width="480" height="270"></canvas><script>
const ctx = document.getElementById("c").getContext("2d")
function frame(now) {
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 480, 270)
  ctx.fillStyle = "hsl(" + ((now / 20) % 360) + ", 80%, 50%)"
  ctx.beginPath(); ctx.arc(40 + ((now / 10) % 400), 135, 30, 0, Math.PI * 2); ctx.fill()
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
</script>`,
  )
  const svgPage = await page(
    projectA,
    "rec-svg",
    "Recorded SVG",
    `<svg id="s" width="480" height="270" viewBox="0 0 480 270"><rect width="480" height="270" fill="#fff"/>
<circle id="dot" cx="40" cy="135" r="30" fill="#c33"/><text x="10" y="30" font-size="20">SVG</text></svg><script>
const dot = document.getElementById("dot")
function frame(now) { dot.setAttribute("cx", String(40 + ((now / 10) % 400))); requestAnimationFrame(frame) }
requestAnimationFrame(frame)
</script>`,
  )

  /**
   * The page's own capture requests, each with a user gesture: tab and desktop
   * getUserMedia, a plain camera and microphone, and getDisplayMedia. Every one
   * must be refused: only the recorder's own capture of the page is let through.
   */
  const mediaProbe = (sessionID) =>
    engine(async (_electron, id) => {
      const contents = globalThis.__visualSmoke.engine().pages.contents(id)
      return contents.executeJavaScript(
        `(async () => {
          const media = navigator.mediaDevices
          const tries = {
            tab: () => media.getUserMedia({ video: { mandatory: { chromeMediaSource: "tab" } } }),
            desktop: () => media.getUserMedia({ video: { mandatory: { chromeMediaSource: "desktop" } } }),
            camera: () => media.getUserMedia({ video: true, audio: true }),
            display: () => media.getDisplayMedia({ video: true }),
          }
          const out = {}
          for (const [name, attempt] of Object.entries(tries)) {
            const hung = new Promise((resolve) => setTimeout(() => resolve("hung"), 5000))
            out[name] = await Promise.race([
              Promise.resolve()
                .then(attempt)
                .then((stream) => {
                  stream.getTracks().forEach((track) => track.stop())
                  return "GRANTED"
                }, (error) => "refused (" + (error && error.name) + ")"),
              hung,
            ])
          }
          return out
        })()`,
        true,
      )
    }, sessionID)
  const refusedAll = (probe, when) => {
    for (const [name, outcome] of Object.entries(probe))
      assert.ok(String(outcome).startsWith("refused"), `the page's own ${name} capture ${when}: ${outcome}`)
  }

  await check(
    "[3] record: 10 s WebMs of a parked canvas page and a shown SVG page play back for 10 s (within 10%); the page's own captures are refused",
    async () => {
      await ok("ses_rec_canvas", projectA, "open", { file: canvasPage })
      const parked = await engine(() => globalThis.__visualSmoke.engine().pages.isAttached("ses_rec_canvas"))
      assert.equal(parked, false, "the canvas page should be parked, not shown")
      const canvas = await recordTen("ses_rec_canvas", canvasPage)
      await ok("ses_rec_svg", projectA, "open", { file: svgPage })
      await attach("ses_rec_svg")
      // The page may not capture itself, the screen or a device, with or without a recording running.
      const idle = await mediaProbe("ses_rec_svg")
      refusedAll(idle, "with no recording")
      const recording = recordTen("ses_rec_svg", svgPage)
      await pause(2500)
      const during = await mediaProbe("ses_rec_svg")
      const svg = await recording
      refusedAll(during, "during a recording")
      // No recorder window is left behind.
      const left = await engine(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().filter((w) => w.getTitle() === "OpenScience visual recorder").length,
      )
      assert.equal(left, 0, "a recorder window outlived its recording")
      const describe = (r) =>
        `${r.path} ${r.size} B, ${r.duration} s${r.ffprobe ? `, ffprobe ${r.ffprobe.duration.toFixed(2)} s ${r.ffprobe.frames} frames ${r.ffprobe.stream.codec_name} ${r.ffprobe.stream.width}x${r.ffprobe.stream.height}` : ""}`
      return `parked canvas: ${describe(canvas)}; shown SVG: ${describe(svg)}; the page's own captures refused, idle ${JSON.stringify(idle)}, recording ${JSON.stringify(during)}`
    },
  )

  const paperPage = await page(
    projectA,
    "paper",
    "Paper figure",
    `<h1 style="font:600 18px serif;margin:8px">Infection curve, β sweep</h1>
<svg id="chart" width="100%" viewBox="0 0 600 260" style="display:block">
  <rect width="600" height="260" fill="#fff"/><polyline id="line" fill="none" stroke="#264" stroke-width="3" points=""/>
  <text x="300" y="250" text-anchor="middle" font-family="sans-serif" font-size="14">time (days)</text>
</svg>
<input id="beta" type="range" min="1" max="100" value="30" style="width:300px;margin:8px">
<script>
const beta = document.getElementById("beta")
function draw() {
  const b = Number(beta.value) / 100
  const points = Array.from({ length: 60 }, (_, i) => [i * 10, 230 - 200 / (1 + Math.exp(-b * (i - 30)))])
  document.getElementById("line").setAttribute("points", points.map((p) => p.join(",")).join(" "))
}
beta.addEventListener("input", draw)
window.visualState = () => ({ beta: Number(beta.value) })
window.visualState.restore = (state) => { beta.value = String(state.beta); draw() }
draw()
</script>`,
  )

  await check(
    "[9] figure at 183 mm: a PDF with embedded fonts, a 4323 px PNG, an SVG; the page comes back as it was; a second of the name is refused",
    async () => {
      await ok("ses_paper", projectA, "open", { file: paperPage })
      await ok("ses_paper", projectA, "act", { selector: "#beta", act: { kind: "set", label: "β", value: "72" } })
      const before = await state("ses_paper", projectA)
      assert.equal(before.beta, 72)
      const spec = { name: "fig-sweep", width_mm: 183, formats: ["pdf", "png", "svg"] }
      const body = await ok("ses_paper", projectA, "figure", { file: paperPage, figure: spec }, 90_000)
      assert.deepEqual(body.result.files, ["figures/fig-sweep.pdf", "figures/fig-sweep.png", "figures/fig-sweep.svg"])
      assert.equal(body.result.state, "figures/fig-sweep.state.json")
      assert.equal(body.result.dpi, 600)
      const png = output.pngSize(await readFile(path.join(projectA, "figures", "fig-sweep.png")))
      assert.equal(png.width, 4323, `PNG ${png.width}x${png.height}`)
      const svg = await readFile(path.join(projectA, "figures", "fig-sweep.svg"), "utf8")
      assert.match(svg, /^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
      const saved = JSON.parse(await readFile(path.join(projectA, "figures", "fig-sweep.state.json"), "utf8"))
      assert.deepEqual(saved.state, before)
      assert.equal(body.images.length, 1)
      const preview = await notBlank(body.images[0], "figure preview")
      assert.ok(Math.max(preview.width, preview.height) <= 2000, `preview ${preview.width}x${preview.height}`)
      let fonts = "pdffonts not installed"
      const listed = await run("pdffonts", [path.join(projectA, "figures", "fig-sweep.pdf")])
      if (listed.missing) console.log("SKIP pdffonts is not installed; the PDF's fonts were not checked")
      else {
        assert.equal(listed.code, 0, `pdffonts failed: ${listed.stderr}`)
        const rows = listed.stdout
          .split("\n")
          .slice(2)
          .filter((line) => line.trim())
        assert.ok(rows.length > 0, `the PDF has no fonts:\n${listed.stdout}`)
        for (const row of rows) assert.equal(row.trim().split(/\s+/).at(-5), "yes", `a font is not embedded: ${row}`)
        fonts = `${rows.length} font(s), all embedded: ${rows.map((r) => r.trim().split(/\s+/)[0]).join(", ")}`
      }
      // The person sees the visual as before: the normal URL, the same state.
      const after = await state("ses_paper", projectA)
      assert.deepEqual(after, before)
      const url = await engine(() => globalThis.__visualSmoke.engine().pages.contents("ses_paper").getURL())
      assert.ok(!url.includes("paper=1"), url)
      // A figure is never overwritten nor renumbered: a second of the same name is refused, writing nothing.
      const figureFiles = async () =>
        (await readdir(path.join(projectA, "figures"))).filter((n) => n.startsWith("fig-sweep")).sort()
      const files = await figureFiles()
      const second = await command("ses_paper", projectA, "figure", { file: paperPage, figure: spec }, 90_000)
      assert.notEqual(second.status, 200, JSON.stringify(second.body))
      assert.match(second.body.error, /figures\/fig-sweep\.pdf already exists; choose another name/)
      assert.deepEqual(await figureFiles(), files)
      assert.deepEqual(await state("ses_paper", projectA), before)
      return `PNG ${png.width}x${png.height}; preview ${preview.width}x${preview.height}; ${fonts}; state ${JSON.stringify(after)} kept; a second figure of the name was refused: ${second.body.error}`
    },
  )

  await check(
    "the pane's exports: png, svg and an offline copy beside the visual; svg of a canvas page says why not",
    async () => {
      const exportAs = (sessionID, kind) =>
        engine(
          async (_electron, input) => {
            try {
              return { path: await globalThis.__visualSmoke.engine().exportAs(input.sessionID, input.kind) }
            } catch (error) {
              return { error: error.message }
            }
          },
          { sessionID, kind },
        )
      const exportsOf = (name) => path.join(projectA, "visuals", name, "exports")
      const png = await exportAs("ses_rec_svg", "png")
      assert.equal(png.path, path.join(exportsOf("rec-svg"), "rec-svg.png"), JSON.stringify(png))
      const svg = await exportAs("ses_rec_svg", "svg")
      assert.equal(svg.path, path.join(exportsOf("rec-svg"), "rec-svg.svg"), JSON.stringify(svg))
      const offline = await exportAs("ses_rec_svg", "offline")
      assert.equal(offline.path, path.join(exportsOf("rec-svg"), "rec-svg.html"), JSON.stringify(offline))
      assert.match(await readFile(offline.path, "utf8"), /<circle id="dot"/)
      const none = await exportAs("ses_rec_canvas", "svg")
      assert.equal(none.error, "This visual has no SVG element to export")
      const info = await pixels((await readFile(png.path)).toString("base64"))
      assert.ok(info.colours >= 4, "the exported PNG is blank")
      return `wrote ${[png, svg, offline].map((r) => path.relative(projectA, r.path)).join(", ")}; PNG ${info.width}x${info.height}`
    },
  )

  // Task 14: the spec's platform checks, numbered as in the spec.
  /** An alpha helix of `n` alanines, ideal geometry: a structure small enough to write here. */
  const helix = (n) => {
    const atoms = [
      ["N", 1.55, -28.0, -0.83, "N"],
      ["CA", 2.3, 0, 0, "C"],
      ["C", 1.61, 28.0, 0.73, "C"],
      ["O", 1.78, 46.0, 1.86, "O"],
      ["CB", 3.3, -8.0, -0.95, "C"],
    ]
    const lines = ["HEADER    SMOKE HELIX"]
    let serial = 1
    for (let i = 0; i < n; i++)
      for (const [name, r, offset, dz, element] of atoms) {
        const angle = ((i * 100 + offset) * Math.PI) / 180
        const [x, y, z] = [r * Math.cos(angle), r * Math.sin(angle), i * 1.5 + dz]
        lines.push(
          `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ALA A${String(i + 1).padStart(4)}    ` +
            `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00          ${element.padStart(2)}`,
        )
      }
    return [...lines, "TER", "END", ""].join("\n")
  }
  // The skill's Mol* template, with the time control turning the camera about the structure.
  const molPage = await page(
    projectA,
    "mol",
    "Mol* helix",
    `<link rel="stylesheet" href="/_openscience/lib/molstar.css">
<script src="/_openscience/lib/molstar.js"></script>
<style>#viewer { position: relative; width: 100vw; height: 100vh; } .msp-viewport-controls, .msp-state-snapshot-viewport-controls { display: none; }</style>
<div id="viewer"></div>
<script type="module">
let plugin, base, loaded = false, angle = 0, error = null
const ready = start().catch((e) => { error = String((e && e.stack) || e) })
const round = (v) => Math.round(v * 100) / 100
const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
// Mol* makes no 3D canvas when it cannot get the WebGL it needs.
window.visualState = () => ({ loaded, angle, error, webgl: Boolean(plugin?.canvas3d), position: plugin?.canvas3d ? Array.from(plugin.canvas3d.camera.getSnapshot().position, round) : null })
window.visualTime = {
  min: 0,
  max: 2 * Math.PI,
  get: () => angle,
  async set(t) {
    await ready
    // A page opened while not shown loads at 0x0: frame the structure at the size it renders at.
    if (base?.width !== innerWidth) {
      plugin.canvas3d.requestCameraReset({ durationMs: 0 })
      await frame()
      base = { width: innerWidth, camera: plugin.canvas3d.camera.getSnapshot() }
    }
    angle = t
    const [px, py, pz] = base.camera.position
    const [tx, , tz] = base.camera.target
    const dx = px - tx, dz = pz - tz, c = Math.cos(t), s = Math.sin(t)
    plugin.canvas3d.requestCameraReset({ snapshot: { ...base.camera, position: [tx + dx * c + dz * s, py, tz - dx * s + dz * c] }, durationMs: 0 })
    await frame()
  },
}
async function start() {
  const viewer = await molstar.Viewer.create("viewer", {
    layoutIsExpanded: false, layoutShowControls: false, layoutShowSequence: false, layoutShowLog: false,
    layoutShowLeftPanel: false, viewportShowExpand: false, viewportShowSelectionMode: false, viewportShowAnimation: false,
  })
  plugin = viewer.plugin
  const mvs = molstar.PluginExtensions.mvs
  const builder = mvs.createBuilder()
  const structure = builder.download({ url: "helix.pdb" }).parse({ format: "pdb" }).modelStructure({})
  structure.component({ selector: "polymer" }).representation({ type: "cartoon" }).color({ color: "#0072B2" })
  structure.component({ selector: "all" }).representation({ type: "ball_and_stick" }).color({ color: "#D55E00" })
  await mvs.loadMVS(plugin, builder.getState(), { sourceUrl: location.href, replaceExisting: true })
  // Loaded is drawn: on a page that is shown, Mol*'s next draw has the structure on its canvas.
  // A page parked out of sight gets no frames until it renders: it says loaded at once.
  if (document.visibilityState === "visible")
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        drawn.unsubscribe()
        resolve()
      }
      plugin.canvas3d.notifyDidDraw = true
      const drawn = plugin.canvas3d.didDraw.subscribe(done)
      const timer = setTimeout(done, 2000)
    })
  loaded = true
}
</script>`,
  )
  await writeFile(path.join(path.dirname(molPage), "helix.pdb"), helix(16))
  // The skill's three.js template; its state also names the GPU WebGL draws with.
  const threePage = await page(
    projectA,
    "three",
    "three.js orbit",
    `<style>#figure { width: 100vw; height: 100vh; }</style>
<div id="figure"></div>
<script type="module">
import * as THREE from "/_openscience/lib/three.module.js"
const view = { yaw: 0.6, pitch: 0.3, distance: 6, t: 0 }
const el = document.getElementById("figure")
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
el.append(renderer.domElement)
const scene = new THREE.Scene()
scene.background = new THREE.Color("#ffffff")
scene.add(new THREE.AmbientLight(0xffffff, 0.6))
const light = new THREE.DirectionalLight(0xffffff, 1.2)
light.position.set(3, 5, 4)
scene.add(light)
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100)
const body = new THREE.Mesh(new THREE.SphereGeometry(0.6, 32, 16), new THREE.MeshStandardMaterial({ color: "#0072B2" }))
scene.add(body)
scene.add(new THREE.Mesh(new THREE.TorusGeometry(2, 0.05, 8, 64), new THREE.MeshStandardMaterial({ color: "#D55E00" })).rotateX(Math.PI / 2))
const gl = renderer.getContext()
const debug = gl.getExtension("WEBGL_debug_renderer_info")
const gpu = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
function draw() {
  const box = el.getBoundingClientRect()
  renderer.setPixelRatio(devicePixelRatio)
  renderer.setSize(box.width, box.height)
  camera.aspect = box.width / box.height
  camera.updateProjectionMatrix()
  const c = Math.cos(view.pitch)
  camera.position.set(view.distance * c * Math.sin(view.yaw), view.distance * Math.sin(view.pitch), view.distance * c * Math.cos(view.yaw))
  camera.lookAt(0, 0, 0)
  body.position.set(2 * Math.cos(view.t), 0, 2 * Math.sin(view.t))
  renderer.render(scene, camera)
}
addEventListener("resize", draw)
window.visualState = () => ({ t: view.t, gpu, revision: THREE.REVISION })
window.visualState.restore = (state) => { if (typeof state?.t === "number") view.t = state.t; draw() }
window.visualTime = { min: 0, max: 2 * Math.PI, get: () => view.t, set: (t) => window.visualState.restore({ t }) }
draw()
</script>`,
  )

  const openIn = async (sessionID, file, shown) => {
    await ok(sessionID, projectA, "open", { file })
    if (shown) await attach(sessionID)
  }
  /** Three frames: none blank, none white, all different. */
  const distinctFrames = async (body, label) => {
    assert.equal(body.images.length, 3, label)
    for (const image of body.images) {
      const info = await notBlank(image, `${label} ${image.label}`)
      assert.ok(info.ink > 0.005, `${label} ${image.label}: only ${(info.ink * 100).toFixed(2)}% is not background`)
    }
    assert.equal(new Set(body.images.map((image) => image.data)).size, 3, `${label}: the frames are not distinct`)
  }
  /** [1] on `sessionID`'s page: the structure loads, captures not blank, and turns through 3 distinct frames. */
  async function molecule(sessionID, shown) {
    await openIn(sessionID, molPage, shown)
    const deadline = Date.now() + 30_000
    // The whole inspect answer: a page whose script failed has no state, but console errors.
    const inspect = async () => (await ok(sessionID, projectA, "inspect")).result
    let seen = await inspect()
    while (!seen.state?.loaded && !seen.state?.error && Date.now() < deadline) {
      await pause(250)
      seen = await inspect()
    }
    assert.ok(seen.state?.loaded, `Mol* did not load the structure: ${JSON.stringify(seen).slice(0, 1500)}`)
    const loaded = seen.state
    assert.ok(loaded.webgl, "Mol* has no 3D canvas: it did not get the WebGL it needs")
    const shot = await ok(sessionID, projectA, "capture")
    const info = await notBlank(shot.images[0], "Mol* capture")
    assert.ok(info.ink > 0.01, `the Mol* capture is ${(info.ink * 100).toFixed(2)}% structure`)
    await distinctFrames(await ok(sessionID, projectA, "frames", { positions: [0, 1.2, 2.4] }), "Mol*")
    const turned = await state(sessionID, projectA)
    assert.equal(turned.angle, 2.4)
    assert.notDeepEqual(turned.position, loaded.position, "the camera did not move")
    return `capture ${info.width}x${info.height}, ${(info.ink * 100).toFixed(1)}% structure; camera ${JSON.stringify(loaded.position)} -> ${JSON.stringify(turned.position)} over 3 distinct frames`
  }
  /** [2] three.js and canvas pages at three visualTime positions each. */
  async function scenes(prefix, shown) {
    await openIn(`${prefix}_three`, threePage, shown)
    await distinctFrames(await ok(`${prefix}_three`, projectA, "frames", { positions: [0, 2, 4] }), "three.js")
    const three = await state(`${prefix}_three`, projectA)
    await openIn(`${prefix}_canvas`, smoke, shown)
    await distinctFrames(await ok(`${prefix}_canvas`, projectA, "frames", { positions: [0, 1, 2] }), "canvas")
    return `three.js r${three.revision} on WebGL "${three.gpu}" and canvas: 3 distinct frames each`
  }
  /** [3] WebMs of the canvas and SVG pages, `seconds` long within 10%. */
  async function recordings(prefix, seconds) {
    const out = []
    for (const [sessionID, file] of [
      [`${prefix}_canvas`, canvasPage],
      [`${prefix}_svg`, svgPage],
    ]) {
      const body = await ok(sessionID, projectA, "record", { file, duration: seconds }, 90_000)
      const written = path.join(projectA, body.result.path)
      const near = (value, label) =>
        assert.ok(Math.abs(value - seconds) <= seconds * 0.1, `${label}: ${value} s is not within 10% of ${seconds} s`)
      near(body.result.duration, `${sessionID} reported duration`)
      near(output.webmLastTimestamp(await readFile(written)) / 1000, `${sessionID} last frame`)
      const probed = await probe(written)
      if (probed) {
        near(probed.duration, `${sessionID} ffprobe duration`)
        assert.ok(probed.frames >= seconds * 5, `${sessionID}: ffprobe decoded only ${probed.frames} frames`)
      }
      out.push(`${body.result.path} ${body.result.duration} s${probed ? `/${probed.frames} frames` : ""}`)
    }
    return out.join(", ")
  }

  await check(
    "[1] Mol*: a WebGL structure from a project file loads offline in the pane, captures not blank and turns through 3 distinct frames",
    async () => {
      const note = await molecule("ses_mol", true)
      await forget("ses_mol")
      return `${note}. ${display}`
    },
  )

  await check("[2] three.js and canvas pages in the pane at 3 visualTime positions: distinct, not blank", async () => {
    const note = await scenes("ses_scene", true)
    await forget("ses_scene_three", "ses_scene_canvas")
    return note
  })

  await check(
    "[7] 1-3 with the conversation switched away: parked Mol*, three.js, canvas and two 4 s WebMs",
    async () => {
      // Another conversation is in the pane.
      await openIn("ses_front", smoke, true)
      const notes = await allOf([
        ["[1]", () => molecule("ses_away_mol", false)],
        ["[2]", () => scenes("ses_away", false)],
        ["[3]", () => recordings("ses_away", 4)],
      ])
      const parked = await engine(() =>
        ["ses_away_mol", "ses_away_three", "ses_away_canvas", "ses_away_svg"].map((id) =>
          globalThis.__visualSmoke.engine().pages.isAttached(id),
        ),
      )
      assert.deepEqual(parked, [false, false, false, false], "a page was shown, not parked")
      await forget("ses_away_mol", "ses_away_three", "ses_away_canvas", "ses_away_svg")
      return notes.join("; ")
    },
  )

  await check(
    "[7] 1-3 with the window minimised (else, where the compositor ignores that, on a workspace out of sight)",
    async () => {
      const own = () =>
        process.env.HYPRLAND_INSTANCE_SIGNATURE
          ? JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" })).find(
              (c) => c.pid === mainPid && c.title === "OpenScience",
            )
          : undefined
      const shownWorkspaces = () =>
        JSON.parse(execFileSync("hyprctl", ["monitors", "-j"], { encoding: "utf8" })).map((m) => m.activeWorkspace.id)
      const windowState = () =>
        engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "OpenScience")
          return { minimized: window.isMinimized(), visible: window.isVisible() }
        })
      // The shown conversation is Mol*; the others are parked meanwhile.
      await openIn("ses_min_mol", molPage, true)
      await engine(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.getTitle() === "OpenScience")
          .minimize(),
      )
      await pause(1_000)
      const after = await windowState()
      const client = own()
      // Hyprland has no minimised state: the window stays where it was.
      const ignored = client ? shownWorkspaces().includes(client.workspace.id) && !client.hidden : !after.minimized
      const minimise = `minimize(): isMinimized ${after.minimized}, isVisible ${after.visible}${client ? `, Hyprland keeps it on workspace ${client.workspace.id} (shown: ${!ignored ? "no" : "yes"}, hidden ${client.hidden})` : ""}`
      let moved
      try {
        if (ignored) {
          await engine(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.getTitle() === "OpenScience")
              .restore(),
          )
          await pause(500)
          if (!client)
            return `SKIP: ${minimise}: the window manager ignored it, and there is no Hyprland to move the window out of sight`
          const taken = new Set(
            JSON.parse(execFileSync("hyprctl", ["workspaces", "-j"], { encoding: "utf8" })).map((w) => w.id),
          )
          const target = [91, 92, 93, 94, 95, 96, 97, 98, 99].find((id) => !taken.has(id))
          execFileSync("hyprctl", ["dispatch", "movetoworkspacesilent", `${target},address:${client.address}`])
          moved = client
          await pause(5_000)
          assert.ok(!shownWorkspaces().includes(target), "the workspace is on screen")
        }
        const where = ignored ? `ignored, so on workspace ${own()?.workspace.id} out of sight instead` : "minimised"
        const notes = await allOf([
          ["[1] shown", () => molecule("ses_min_mol", true)],
          ["[2] parked", () => scenes("ses_min", false)],
          ["[3]", () => recordings("ses_min", 4)],
        ]).catch((error) => {
          throw new Error(`${minimise}; ${where}: ${error.message}`)
        })
        return `${minimise}; ${where}: ${notes.join("; ")}`
      } finally {
        if (moved)
          execFileSync("hyprctl", [
            "dispatch",
            "movetoworkspacesilent",
            `${moved.workspace.id},address:${moved.address}`,
          ])
        await engine(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "OpenScience")
          if (window.isMinimized()) window.restore()
        })
        await pause(500)
        await forget("ses_min_mol", "ses_min_three", "ses_min_canvas", "ses_min_svg")
      }
    },
  )

  // The person's view kept: they move a slider while they have control, hand
  // back, the agent reads it with inspect and keeps it through an edit.
  const viewBody = (heading, slider) =>
    `<h1 id="heading" style="font:20px sans-serif;margin:16px">${heading}</h1>
<input id="slider" type="range" min="0" max="100" style="position:absolute;left:20px;top:100px;width:400px;margin:0">
<script type="application/json" id="visual-state">${JSON.stringify({ slider })}</script>
<script>
const view = { slider: 50, ...JSON.parse(document.getElementById("visual-state").textContent) }
const slider = document.getElementById("slider")
slider.value = String(view.slider)
slider.addEventListener("input", () => (view.slider = Number(slider.value)))
window.visualState = () => ({ slider: view.slider, heading: document.getElementById("heading").textContent })
window.visualState.restore = (state) => {
  if (typeof state?.slider === "number") view.slider = state.slider
  slider.value = String(view.slider)
}
</script>`
  const viewPage = await page(projectA, "view", "The person's view", viewBody("v1", 50))
  await check(
    "the person's view kept: their slider move under take-over is in the next inspect, and an agent edit plus reopen keeps it",
    async () => {
      await openIn("ses_view", viewPage, true)
      assert.equal((await state("ses_view", projectA)).slider, 50)
      await engine(() => globalThis.__visualSmoke.engine().takeOver("ses_view"))
      // The person clicks 80% along the slider.
      const moved = await engine(async () => {
        const contents = globalThis.__visualSmoke.engine().pages.contents("ses_view")
        const box = await contents.executeJavaScript(
          `(() => { const r = document.getElementById("slider").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`,
        )
        const point = { x: Math.round(box.x + box.width * 0.8), y: Math.round(box.y + box.height / 2) }
        contents.sendInputEvent({ type: "mouseMove", ...point })
        contents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 })
        contents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 })
        await new Promise((resolve) => setTimeout(resolve, 300))
        return contents.executeJavaScript(`Number(document.getElementById("slider").value)`)
      })
      assert.ok(moved > 60, `the person's click left the slider at ${moved}`)
      await engine(() => globalThis.__visualSmoke.engine().handBack("ses_view"))
      const read = await state("ses_view", projectA)
      assert.deepEqual(read, { slider: moved, heading: "v1" }, "inspect after the hand-back")
      // The agent's edit, with the state inspect returned written into the page, then reopened.
      await page(projectA, "view", "The person's view", viewBody("v2", read.slider))
      await ok("ses_view", projectA, "open", { file: viewPage })
      const reopened = await state("ses_view", projectA)
      assert.deepEqual(reopened, { slider: moved, heading: "v2" }, "after the edit and reopen")
      const shown = await engine(() =>
        globalThis.__visualSmoke
          .engine()
          .pages.contents("ses_view")
          .executeJavaScript(`Number(document.getElementById("slider").value)`),
      )
      assert.equal(shown, moved, "the slider on screen")
      await forget("ses_view")
      return `the person moved the slider 50 -> ${moved} under take-over; inspect after hand-back ${JSON.stringify(read)}; after the agent's edit and reopen ${JSON.stringify(reopened)}`
    },
  )

  // [8] Files swapped for symlinks to outside the root while the page fetches them.
  const outside = path.join(root, "outside")
  await mkdir(path.join(outside, "sub"), { recursive: true })
  await writeFile(path.join(outside, "data.txt"), "OUTSIDE secret")
  await writeFile(path.join(outside, "sub", "data.txt"), "OUTSIDE secret")
  const swapPage = await page(
    projectA,
    "swap",
    "Swap",
    `<script>
window.visualState = async () => {
  const counts = {}
  const until = Date.now() + 4000
  for (let i = 0; Date.now() < until; i++) {
    for (const name of ["data.txt", "sub/data.txt"]) {
      const count = (counts[name] ??= { inside: 0, outside: 0, refused: 0, other: [] })
      try {
        const response = await fetch(name + "?n=" + i, { cache: "no-store" })
        const text = await response.text()
        if (text.includes("OUTSIDE")) count.outside++
        else if (response.status === 200 && text === "INSIDE") count.inside++
        else if (response.status === 404) count.refused++
        else count.other.push(response.status + ":" + text.slice(0, 20))
      } catch (error) {
        count.refused++
      }
    }
  }
  return counts
}
</script>`,
  )
  await check(
    "[8] a file and a folder swapped for symlinks out of the root, again and again while the page fetches them: nothing outside is ever served",
    async () => {
      const dir = path.dirname(swapPage)
      await writeFile(path.join(dir, "data.txt"), "INSIDE")
      await mkdir(path.join(dir, "sub"), { recursive: true })
      await writeFile(path.join(dir, "sub", "data.txt"), "INSIDE")
      await ok("ses_swap", projectA, "open", { file: swapPage })
      let swapping = true
      let swaps = 0
      const loop = (async () => {
        while (swapping) {
          // The file becomes a link to the outside file, then a file again (each step one rename).
          await symlink(path.join(outside, "data.txt"), path.join(dir, ".link"))
          await rename(path.join(dir, ".link"), path.join(dir, "data.txt"))
          await pause(1)
          await writeFile(path.join(dir, ".real"), "INSIDE")
          await rename(path.join(dir, ".real"), path.join(dir, "data.txt"))
          // The folder becomes a link to the outside folder, then the folder again.
          await rename(path.join(dir, "sub"), path.join(dir, ".sub"))
          await symlink(path.join(outside, "sub"), path.join(dir, "sub"))
          await pause(1)
          await unlink(path.join(dir, "sub"))
          await rename(path.join(dir, ".sub"), path.join(dir, "sub"))
          swaps++
          await pause(1)
        }
      })()
      const counts = await state("ses_swap", projectA).finally(() => (swapping = false))
      await loop
      for (const [name, count] of Object.entries(counts)) {
        assert.equal(count.outside, 0, `${name}: outside content was served ${count.outside} times`)
        assert.ok(count.inside > 0, `${name}: never served from inside: ${JSON.stringify(count)}`)
        assert.ok(count.refused > 0, `${name}: the swap was never hit: ${JSON.stringify(count)}`)
        assert.deepEqual(count.other, [], name)
      }
      await forget("ses_swap")
      return `${swaps} swaps of each; ${Object.entries(counts)
        .map(([name, c]) => `${name}: ${c.inside} inside, ${c.refused} refused, ${c.outside} outside`)
        .join("; ")}`
    },
  )

  // [4] Nothing leaves the machine and nothing outside the page's root is read.
  // Unique names a lookup would show in the resolver's traffic.
  const tag = randomBytes(4).toString("hex")
  const canary = (kind) => `os-canary-${tag}-${kind}.example.com`
  // Every way a page can ask Chromium to resolve or connect ahead of use: dns-prefetch,
  // preconnect, preload, prefetch and speculation rules, besides the plain requests;
  // and dns-prefetch links a script adds, adopts from another document, or puts in a
  // subframe (srcdoc, sandboxed srcdoc, about:blank, data:, the page's own file).
  // What stops dns-prefetch is the Connection-Allowlist header (files.mjs): the
  // network service refuses the page's lookups. Nothing else in Electron does.
  const prefetchers = ["added", "adopted", "srcdoc", "sandboxed", "blank", "dataframe", "subframe"]
  const canaries = [
    "fetch",
    "prefetch",
    "preconnect",
    "preload",
    "linkprefetch",
    "speculation",
    "img",
    "stun",
    "socket",
    ...prefetchers,
  ].map(canary)
  await writeFile(path.join(projectA, "visuals", "outside.txt"), "OUTSIDE the root")
  const netPage = await page(
    projectA,
    "net4",
    "Network",
    `<link rel="dns-prefetch" href="//${canary("prefetch")}">
<link rel="preconnect" href="https://${canary("preconnect")}">
<link rel="preload" as="image" href="https://${canary("preload")}/p.png">
<link rel="prefetch" href="https://${canary("linkprefetch")}/next.html">
<script type="speculationrules">{"prefetch": [{"source": "list", "urls": ["https://${canary("speculation")}/next.html"]}]}</script>
<img id="img" src="https://${canary("img")}/x.png">
<script>
// dns-prefetch links that do not come with the page: added, adopted, and in subframes.
const prefetchLink = (kind) => '<link rel="dns-prefetch" href="//os-canary-${tag}-' + kind + '.example.com">'
const added = document.createElement("link")
added.rel = "dns-prefetch"
added.href = "//${canary("added")}"
document.head.append(added)
const other = document.implementation.createHTMLDocument("")
other.head.innerHTML = prefetchLink("adopted")
document.head.append(document.adoptNode(other.head.firstChild))
const subframe = (set) => {
  const frame = document.createElement("iframe")
  set(frame)
  document.body.append(frame)
  return frame
}
subframe((f) => (f.srcdoc = prefetchLink("srcdoc")))
subframe((f) => {
  f.sandbox = ""
  f.srcdoc = prefetchLink("sandboxed")
})
subframe(() => {}).contentDocument.head.innerHTML = prefetchLink("blank")
subframe((f) => (f.src = "data:text/html," + encodeURIComponent(prefetchLink("dataframe"))))
const own = subframe((f) => (f.src = "sub.html"))
const ownLoaded = new Promise((resolve) => {
  own.onload = () => resolve(own.contentDocument?.title ?? null)
  setTimeout(() => resolve("timeout"), 3000)
})
const img = new Promise((resolve) => {
  const el = document.getElementById("img")
  if (el.complete) resolve(el.naturalWidth > 0 ? "loaded" : "error")
  el.onload = () => resolve("loaded")
  el.onerror = () => resolve("error")
})
const attempt = async (url) => {
  try {
    const response = await fetch(url, { cache: "no-store" })
    return { status: response.status, text: (await response.text()).slice(0, 30) }
  } catch (error) {
    return { error: String(error.message || error) }
  }
}
const stun = () => new Promise((resolve) => {
  if (typeof RTCPeerConnection !== "function") return resolve({ error: "no RTCPeerConnection" })
  const candidates = []
  let pc
  const done = (extra) => { try { pc?.close() } catch {} resolve({ candidates, ...extra }) }
  try {
    pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:${canary("stun")}:3478" }, { urls: "stun:stun.l.google.com:19302" }] })
    pc.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.type + " " + event.candidate.protocol) }
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") done({ state: "complete" }) }
    pc.createDataChannel("smoke")
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch((error) => done({ error: String(error) }))
    setTimeout(() => done({ state: "timeout" }), 6000)
  } catch (error) {
    done({ error: String(error) })
  }
})
const socket = () => new Promise((resolve) => {
  try {
    const ws = new WebSocket("wss://${canary("socket")}/")
    ws.onopen = () => resolve("open")
    ws.onerror = () => resolve("error")
    setTimeout(() => resolve("timeout"), 3000)
  } catch (error) { resolve("throw: " + error.message) }
})
const guard = async () => {
  const response = await fetch("sub.html", { cache: "no-store" })
  return { status: response.status, allowlist: response.headers.get("connection-allowlist") }
}
window.visualState = async () => ({
  ownFile: await guard(),
  subframe: await ownLoaded,
  example: await attempt("https://example.com/"),
  canary: await attempt("https://${canary("fetch")}/"),
  passwd: await attempt("file:///etc/passwd"),
  hidden: await attempt(".secret.txt"),
  hiddenFolder: await attempt(".hidden/data.txt"),
  parent: await attempt("../outside.txt"),
  encoded: await attempt("%2e%2e%2foutside.txt"),
  slash: await attempt("..%2Foutside.txt"),
  link: await attempt("link-out.txt"),
  sidecar: await attempt("http://127.0.0.1:${sidecarPort}/global/health"),
  socket: await socket(),
  img: await img,
  stun: await stun(),
})
</script>`,
  )
  await check(
    "[4] example.com, file:///etc/passwd, hidden files, files outside the root, the sidecar, STUN, preconnect, preload, prefetch and speculation rules all fail; dns-prefetch links (static, added, adopted, in srcdoc, sandboxed, about:blank, data: and own subframes) look nothing up under the Connection-Allowlist header",
    async () => {
      const dir = path.dirname(netPage)
      await writeFile(path.join(dir, ".secret.txt"), "HIDDEN")
      await mkdir(path.join(dir, ".hidden"), { recursive: true })
      await writeFile(path.join(dir, ".hidden", "data.txt"), "HIDDEN")
      await symlink(path.join(projectA, "visuals", "outside.txt"), path.join(dir, "link-out.txt")).catch(() => {})
      // The page's own file in a subframe: served under the guard, with a dns-prefetch link of its own.
      await writeFile(
        path.join(dir, "sub.html"),
        `<!doctype html><title>own subframe</title><link rel="dns-prefetch" href="//${canary("subframe")}">`,
      )
      await ok("ses_net4", projectA, "open", { file: netPage })
      const seen = await state("ses_net4", projectA)
      const summary = JSON.stringify(seen)
      // Its own files still load with the guard on, in the page and in a subframe.
      assert.equal(seen.ownFile.status, 200, `own file: ${summary}`)
      assert.equal(seen.subframe, "own subframe", `the page's own file did not load in a subframe: ${summary}`)
      // Asserted last, so a run without the header shows what the resolver was asked first.
      const guarded = () =>
        assert.equal(
          seen.ownFile.allowlist,
          "(response-origin)",
          `the page's files come without the Connection-Allowlist header: ${summary}`,
        )
      for (const key of ["example", "canary", "passwd", "sidecar"])
        assert.ok(seen[key].error, `${key} was answered: ${JSON.stringify(seen[key])} (${summary})`)
      for (const key of ["hidden", "hiddenFolder", "parent", "encoded", "slash", "link"])
        assert.equal(seen[key].status, 404, `${key}: ${JSON.stringify(seen[key])} (${summary})`)
      assert.notEqual(seen.socket, "open", summary)
      assert.equal(seen.img, "error", summary)
      assert.ok(
        !seen.stun.candidates?.some((c) => /^(srflx|relay|prflx) /.test(c)),
        `STUN reached a server: ${summary}`,
      )
      const page = `own file 200 with Connection-Allowlist ${seen.ownFile.allowlist}, own subframe loaded; fetches failed (${seen.example.error}); hidden and outside files 404; socket ${seen.socket}; img ${seen.img}; ICE candidates ${JSON.stringify(seen.stun.candidates)} (${seen.stun.state ?? seen.stun.error})`
      if (!traceLog) {
        guarded()
        return `${page}; resolver not observed (run with OPENSCIENCE_VISUAL_SMOKE_STRACE)`
      }
      // Long enough for a prefetch or ICE gathering to have looked a name up.
      await pause(3_000)
      // Two names looked up on purpose, by Node in the main process and by
      // Chromium's network service, which would do the pages' lookups: the log
      // must show both, or it cannot show the canaries' absence.
      const controls = [`os-control-${tag}-node.example.com`, `os-control-${tag}-chromium.example.com`]
      await engine(async ({ session }, names) => {
        const dns = process.getBuiltinModule("node:dns")
        await new Promise((resolve) => dns.lookup(names[0], () => resolve(undefined)))
        await session.defaultSession.resolveHost(names[1]).catch(() => undefined)
      }, controls)
      // A query for the name, label by label, as strace prints it (strace-dns.mjs).
      const asked = (name) => dnsQueryPattern(name).test(log)
      const deadline = Date.now() + 10_000
      let log = ""
      while (Date.now() < deadline) {
        log = await readFile(traceLog, "utf8")
        if (controls.every(asked)) break
        await pause(250)
      }
      for (const name of controls) assert.ok(asked(name), `strace did not see the control lookup of ${name}`)
      const looked = [...canaries, "stun.l.google.com", "example.com"].filter(asked)
      assert.deepEqual(
        looked,
        [],
        `the resolver was asked for ${looked.join(", ")}; the Connection-Allowlist header no longer keeps the page's lookups from the resolver (did an Electron upgrade drop Chromium's Connection Allowlists?); in the page: ${page}`,
      )
      guarded()
      const queries = log.split("\n").filter((line) => /\\3com\\0|\\3net\\0|\\3org\\0/.test(line)).length
      return `${page}; strace: both control lookups seen, none of ${canaries.length + 2} canary names (incl. example.com, stun.l.google.com) in ${queries} DNS sends`
    },
  )

  // The website checks, unless the filter cannot name one (their names start [w1]..[w9]):
  // the filter holds "[w" then a digit, or then a class of digits as in ^\[w[1-7]\].
  if (!only || /\[w[\d[]/.test(only.source))
    web = await webChecks({
      app: electron,
      check,
      harness,
      command,
      root,
      projectA,
      sidecarPort,
      sidecarEnv: sidecar.env,
      launch,
      started,
      sidecarOf,
      alive,
    })

  await check(
    "no input reached the workspace and nothing tried to open a browser",
    async () => {
      const input = await electron.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
          .webContents.executeJavaScript("window.__smokeInput"),
      )
      const external = await engine(() => globalThis.__visualSmokeExternal)
      const launched = await readFile(opened, "utf8").catch(() => "")
      assert.deepEqual(input, [], `the workspace received ${JSON.stringify(input)}`)
      assert.deepEqual(external, [], `the shell tried to open ${external}`)
      assert.equal(launched, "", `xdg-open was asked to open ${launched}`)
    },
    { always: true },
  )

  await check(
    "closing the last workspace window quits the app and its sidecar",
    async () => {
      await engine(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))
          .close(),
      )
      const deadline = Date.now() + 20_000
      while (!exited && Date.now() < deadline) await pause(100)
      assert.ok(exited, "the app is still running with no workspace window")
      const gone = Date.now() + 5_000
      while (alive(sidecar.pid) && Date.now() < gone) await pause(100)
      assert.equal(alive(sidecar.pid), false, "the sidecar outlived the app")
    },
    { always: true },
  )

  await web?.afterQuit()

  // [5] Without the renderer sandbox the engine stays off: no channel reaches the sidecar.
  await check(
    "[5] launched with --no-sandbox, the sidecar gets no visual variables and the engine is off",
    async () => {
      const app = await launch({ sandbox: false })
      let side
      let gone = false
      app.process().once("exit", () => (gone = true))
      try {
        const { pid } = await started(app)
        await harness(app)
        side = await sidecarOf(pid)
        assert.ok(side, "the sidecar process was not found")
        const seen = await app.evaluate(({ app: electronApp }) => ({
          noSandbox: electronApp.commandLine.hasSwitch("no-sandbox"),
          engine: Boolean(globalThis.__visualSmoke?.engine()),
        }))
        const variables = Object.keys(side.env).filter((name) => name.startsWith("OPENSCIENCE_DESKTOP_VISUAL"))
        assert.equal(seen.noSandbox, true, "the app did not get --no-sandbox")
        assert.deepEqual(variables, [], "the sidecar has visual variables")
        assert.equal(seen.engine, false, "the engine started")
        return `--no-sandbox seen by the app; sidecar ${side.pid} env has ${Object.keys(side.env)
          .filter((n) => n.startsWith("OPENSCIENCE_DESKTOP_"))
          .join(", ")} and no OPENSCIENCE_DESKTOP_VISUAL_*; engine off`
      } finally {
        await app
          .evaluate(({ BrowserWindow }) => {
            for (const window of BrowserWindow.getAllWindows()) window.close()
          })
          .catch(() => undefined)
        const deadline = Date.now() + 20_000
        while (!gone && Date.now() < deadline) await pause(100)
        if (!gone) await app.close().catch(() => undefined)
        if (side && alive(side.pid)) process.kill(side.pid, "SIGKILL")
      }
    },
  )
} finally {
  if (!exited) await electron.close().catch(() => undefined)
  if (sidecar && alive(sidecar.pid)) process.kill(sidecar.pid, "SIGKILL")
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

const failed = results.filter((result) => !result.ok)
const skipped = results.filter((result) => result.skipped)
console.log(
  `\nVisual smoke on ${process.platform}: ${results.length - failed.length - skipped.length}/${results.length} passed, ${skipped.length} not exercised`,
)
if (failed.length) {
  for (const result of failed) console.log(`  failed: ${result.name}: ${result.note}`)
  process.exitCode = 1
}
