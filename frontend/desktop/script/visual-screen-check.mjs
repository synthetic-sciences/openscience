// The agent cursor and the page as a screen shows them, in the app launched
// WITHOUT Playwright. Playwright's Electron driver turns on focus emulation in
// every page it attaches to, which keeps each page visible, so the visual smoke
// cannot see a page or the overlay left hidden (no frames: black, no cursor)
// after it left the window and came back. This check launches the app from
// source itself, drives it through the shell's channel (the agent) and a
// loopback endpoint of its own wrapper (the person's take-over, hand-back, the
// pane's reports and real input), and captures the screen.
//
// The screen is a headless weston of the check's own (GL renderer, desktop
// shell, nothing on the person's displays): weston-screenshooter captures it
// and weston-debug's scene graph tells where the window is. With
// OPENSCIENCE_SCREEN_CHECK_DISPLAY=hyprland it uses the running Hyprland
// instead: a virtual (headless) monitor of its own, far from the person's
// monitors, scaled 1.25, whose workspace a window rule sends the check's
// windows to before they map; grim captures that monitor. The monitor and the
// rule go away when the check ends (a workspace rule naming the gone monitor
// stays until Hyprland reloads its config).
// Without the tools it says so and exits 0.
// Usage: OPENSCIENCE_DESKTOP_SIDECAR=<built CLI> node frontend/desktop/script/visual-screen-check.mjs
// Optional: OPENSCIENCE_SCREEN_CHECK_APP=<dir>, a packaged build
// (dist/linux-unpacked) to run instead of the source, with its own sidecar.
// A shipped build has the NODE_OPTIONS and inspector fuses off (and
// RunAsNode, outside macOS), and refuses debugger switches; the check
// verifies the fuses, then runs a test copy of its own (test-copy.mjs): the
// same files, with only the inspector fuse turned on and the test-build
// marker (it loads its hook through the inspector). The build itself is
// never changed;
// OPENSCIENCE_VISUAL_SMOKE_SOURCE=<dir>, a patched copy of
// frontend/desktop/src to run instead (to see the check fail);
// OPENSCIENCE_SCREEN_CHECK_SHOTS=<dir> keeps each capture there (PPM).
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { readdirSync, readFileSync, rmSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { inflateSync } from "node:zlib"
import { testCopy } from "./test-copy.mjs"

const desktop = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(new URL("../package.json", import.meta.url))
const has = (command) => {
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}
const hyprland = process.env.OPENSCIENCE_SCREEN_CHECK_DISPLAY === "hyprland"
const needs = hyprland ? ["grim", "hyprctl"] : ["weston", "weston-screenshooter", "weston-debug"]
if (process.platform !== "linux" || (hyprland && !process.env.HYPRLAND_INSTANCE_SIGNATURE)) {
  console.log("Screen check skipped: it needs Linux (and, with hyprland, a Hyprland desktop)")
  process.exit(0)
}
if (!needs.every(has)) {
  console.log(`Screen check skipped: it needs ${needs.join(", ")}`)
  process.exit(0)
}

/** An 8-bit, non-interlaced RGB or RGBA PNG (what weston-screenshooter writes), decoded. */
function png(bytes) {
  let at = 8
  let width = 0
  let height = 0
  let channels = 0
  const idat = []
  while (at < bytes.length) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString("latin1", at + 4, at + 8)
    const body = bytes.subarray(at + 8, at + 8 + length)
    if (type === "IHDR") {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      assert.equal(body[8], 8, "PNG bit depth")
      assert.equal(body[12], 0, "PNG interlace")
      channels = { 2: 3, 6: 4 }[body[9]]
      assert.ok(channels, `PNG colour type ${body[9]}`)
    }
    if (type === "IDAT") idat.push(body)
    at += length + 12
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const data = Buffer.alloc(stride * height)
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)]
    const line = raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? data[row * stride + i - channels] : 0
      const up = row > 0 ? data[(row - 1) * stride + i] : 0
      const corner = row > 0 && i >= channels ? data[(row - 1) * stride + i - channels] : 0
      const guess = left + up - corner
      const [pa, pb, pc] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
      const predicted = [0, left, up, (left + up) >> 1, pa <= pb && pa <= pc ? left : pb <= pc ? up : corner][filter]
      data[row * stride + i] = (line[i] + predicted) & 0xff
    }
  }
  return { width, height, channels, data }
}

// A packaged build (a copy of dist/linux-unpacked) runs as built, with its
// own sidecar; the source runs from a copy of frontend/desktop/src.
const shipped = process.env.OPENSCIENCE_SCREEN_CHECK_APP && path.resolve(process.env.OPENSCIENCE_SCREEN_CHECK_APP)
const binary = process.env.OPENSCIENCE_DESKTOP_SIDECAR
if (!shipped && !binary) throw new Error("Build and set OPENSCIENCE_DESKTOP_SIDECAR first")

const root = await mkdtemp(path.join(os.tmpdir(), "openscience-screen-check-"))

// The shipped build, checked; the check's own copy, with the inspector fuse
// on. A failed copy takes the temporary folder with it.
const packaged = shipped
  ? await testCopy(shipped, path.join(root, "packaged")).catch(async (error) => {
      await rm(root, { recursive: true, force: true })
      throw error
    })
  : undefined

// On Hyprland: a monitor of the check's own, its workspace, and a rule that
// sends the check's windows (app id openscience-screen-check) there.
const MONITOR = `SCREEN-CHECK-${process.pid}`
const SCALE = 1.25
const hypr = (...args) => execFileSync("hyprctl", args, { encoding: "utf8" }).trim()
const unhyprland = () => {
  if (!hyprland) return
  try {
    hypr("keyword", "windowrule[openscience-screen-check]:enable", "false")
  } catch {}
  if (monitor)
    try {
      hypr("output", "remove", MONITOR)
    } catch {}
  monitor = undefined
}
// Everything the check starts, by its own handle: every way out ends it all
// (a failed step, a throw during setup, a signal).
let child
let weston
let sidecar
let sidecarStart
let monitor
let failure
let exited = Promise.resolve()
/** The process and every process under it (by parent PID), deepest last. */
function treeOf(pid) {
  const parents = new Map()
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8")
      parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    } catch {}
  }
  const tree = [pid]
  for (let i = 0; i < tree.length; i++) for (const [id, parent] of parents) if (parent === tree[i]) tree.push(id)
  return tree
}
/** When a process started (clock ticks since boot): a pid's identity across reuse. */
function startOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
  } catch {
    return undefined
  }
}
const kill = (pid, signal = "SIGKILL") => {
  try {
    process.kill(pid, signal)
  } catch {}
}
/** The app's tree (its sidecar included), weston, and the Hyprland monitor and rules. */
// The check's own model: it only streams text, slowly (a turn that runs as long as a step needs).
const modelStreams = new Set()
const model = createServer(async (request, response) => {
  for await (const _ of request);
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  modelStreams.add(response)
  const chunk = (delta, finish = null) =>
    response.write(
      `data: ${JSON.stringify({ id: "check", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "slow-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
    )
  chunk({ role: "assistant", content: "" })
  let n = 0
  const timer = setInterval(() => {
    if (++n <= 600) return void chunk({ content: `Machine learning learns from data, part ${n}. ` })
    clearInterval(timer)
    chunk({}, "stop")
    response.end("data: [DONE]\n\n")
  }, 100)
  response.on("close", () => {
    clearInterval(timer)
    modelStreams.delete(response)
  })
})
model.unref()

function stopAll() {
  for (const response of modelStreams) response.destroy()
  model.close()
  if (child?.pid && child.exitCode === null) for (const pid of treeOf(child.pid)) kill(pid)
  // Only the sidecar it found: a pid since reused by another process is left alone.
  if (sidecar && startOf(sidecar) === sidecarStart) kill(sidecar)
  if (weston?.pid && weston.exitCode === null) kill(weston.pid, "SIGTERM")
  unhyprland()
}
// The last way out: an error no step catches (Node still emits exit).
process.once("exit", () => {
  stopAll()
  rmSync(root, { recursive: true, force: true })
})
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.once(signal, () => {
    stopAll()
    rmSync(root, { recursive: true, force: true })
    process.exit(130)
  })

// What the check saw so far: printed with a failure too, to show how far it got.
let results = []
try {
  const source = path.join(root, "app")
  const project = path.join(root, "project")
  await mkdir(project, { recursive: true })
  if (!packaged) {
    await cp(
      path.resolve(process.env.OPENSCIENCE_VISUAL_SMOKE_SOURCE ?? path.join(desktop, "src")),
      path.join(source, "src"),
      { recursive: true },
    )
    await writeFile(
      path.join(source, "package.json"),
      JSON.stringify({ name: "openscience-screen-check", version: "0.0.0", type: "module", main: "check.mjs" }),
    )
  }
  const token = randomBytes(16).toString("hex")
  // The hook, loaded before the app's main module (into a packaged build
  // through the inspector, see below): a loopback endpoint (this token only) that runs the
  // check's steps in the main process, and no native dialog ever (it would
  // show wherever the desktop puts it): each one, and an error the app does not
  // catch, is written down instead, and such an error ends the app.
  const engineModule = packaged
    ? path.join(packaged, "resources", "app.asar", "src", "visual", "index.mjs")
    : path.join(source, "src", "visual", "index.mjs")
  await writeFile(
    path.join(root, "hook.cjs"),
    `const electron = require("electron")
const { app, dialog, shell } = electron
const { createServer } = require("node:http")
const { appendFileSync, writeFileSync } = require("node:fs")
const { pathToFileURL } = require("node:url")
shell.openExternal = async () => {}
const said = (...words) => appendFileSync(${JSON.stringify(path.join(root, "dialogs.log"))}, words.join(" ") + "\\n")
process.on("uncaughtException", (error) => {
  said("uncaught:", error?.stack ?? String(error))
  app.exit(1)
})
dialog.showErrorBox = (title, content) => said("error box:", title, content)
dialog.showMessageBox = async (...args) => (said("message box:", JSON.stringify(args.at(-1)?.message ?? "")), { response: 0, checkboxChecked: false })
dialog.showMessageBoxSync = (...args) => (said("message box:", JSON.stringify(args.at(-1)?.message ?? "")), 0)
dialog.showOpenDialog = async () => (said("open dialog"), { canceled: true, filePaths: [] })
dialog.showOpenDialogSync = () => (said("open dialog"), undefined)
dialog.showSaveDialog = async () => (said("save dialog"), { canceled: true, filePath: "" })
dialog.showSaveDialogSync = () => (said("save dialog"), undefined)
// Only the dialog module: Chromium's own choosers (a file input, a colour
// input, print, the portal's file picker) open as before; no step uses them.
// The app id its windows get (Electron takes it from the desktop name): the
// window rules know it, and the person's own app has another.
app.setDesktopName("openscience-screen-check.desktop")
app.setPath("userData", ${JSON.stringify(path.join(root, "electron"))})
app.setPath("logs", ${JSON.stringify(path.join(root, "logs"))})
const AsyncFunction = (async () => {}).constructor
app.whenReady().then(async () => {
  const visual = await import(pathToFileURL(${JSON.stringify(engineModule)}).href)
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer ${token}") return response.writeHead(403).end()
    let body = ""
    for await (const chunk of request) body += chunk
    try {
      const { code, arg } = JSON.parse(body)
      const value = await new AsyncFunction("electron", "engine", "arg", code)(electron, visual.visualEngine(), arg)
      response.writeHead(200).end(JSON.stringify({ value: value ?? null }))
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: String(error?.stack ?? error) }))
    }
  })
  server.listen(0, "127.0.0.1", () =>
    writeFileSync(${JSON.stringify(path.join(root, "control.json"))}, JSON.stringify({ port: server.address().port })),
  )
})
`,
  )
  if (!packaged)
    await writeFile(
      path.join(source, "check.mjs"),
      `import { createRequire } from "node:module"
createRequire(import.meta.url)(${JSON.stringify(path.join(root, "hook.cjs"))})
await import("./src/main.mjs")
`,
    )

  // The check's own screen: a headless weston, 2560x1440, no panel.
  const screenEnv = {}
  if (!hyprland) {
    const run = path.join(root, "run")
    await mkdir(run, { recursive: true })
    await chmod(run, 0o700)
    await mkdir(path.join(root, "shots"), { recursive: true })
    await writeFile(path.join(root, "weston.ini"), "[shell]\npanel-position=none\nbackground-color=0xff204060\n")
    Object.assign(screenEnv, { XDG_RUNTIME_DIR: run, WAYLAND_DISPLAY: "screen-check" })
    weston = spawn(
      "weston",
      [
        "--backend=headless",
        "--renderer=gl",
        "--shell=desktop",
        "--debug",
        "--socket=screen-check",
        "--width=2560",
        "--height=1440",
        `--config=${path.join(root, "weston.ini")}`,
        `--log=${path.join(root, "weston.log")}`,
      ],
      { env: { ...process.env, XDG_RUNTIME_DIR: run }, stdio: "ignore" },
    )
    for (let i = 0; i < 40; i++) {
      if (
        await readdir(run).then(
          (names) => names.includes("screen-check"),
          () => false,
        )
      )
        break
      await pause(250)
    }
  }
  if (hyprland) {
    hypr("keyword", "workspace", `name:${MONITOR}, monitor:${MONITOR}, default:true`)
    hypr("keyword", "windowrule[openscience-screen-check]:match:class", "^(openscience-screen-check.*)$")
    hypr("keyword", "windowrule[openscience-screen-check]:workspace", `name:${MONITOR} silent`)
    hypr("keyword", "windowrule[openscience-screen-check]:enable", "true")
    hypr("output", "create", "headless", MONITOR)
    monitor = MONITOR
    // Far right of every monitor of the person's: the pointer never crosses to it.
    const right = Math.max(...JSON.parse(hypr("monitors", "-j")).map((m) => m.x + m.width)) + 4000
    hypr("keyword", "monitor", `${MONITOR}, 2560x1440@60, ${right}x0, ${SCALE}`)
    await pause(1000)
  }
  // weston-screenshooter saves into XDG_PICTURES_DIR: the check's own folder.
  const tools = {
    ...process.env,
    ...screenEnv,
    HOME: path.join(root, "shots"),
    XDG_PICTURES_DIR: path.join(root, "shots"),
  }

  const env = { ...process.env, ...screenEnv }
  if (!hyprland) delete env.DISPLAY
  for (const name of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "ELECTRON_DISABLE_SANDBOX"]) delete env[name]
  for (const name of Object.keys(env)) if (name.startsWith("OPENSCIENCE_DESKTOP_VISUAL_")) delete env[name]
  Object.assign(env, {
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    OPENSCIENCE_CONFIG_DIR: path.join(root, "config"),
    OPENSCIENCE_DATA_DIR: path.join(root, "data"),
    OPENSCIENCE_TEST_HOME: path.join(root, "home"),
    OPENSCIENCE_DISABLE_MODELS_FETCH: "true",
    OPENSCIENCE_DISABLE_LSP_DOWNLOAD: "true",
  })
  // The app's model is the check's own (no account, no key, nothing leaves the machine).
  await new Promise((listening) => model.listen(0, "127.0.0.1", listening))
  await mkdir(path.join(root, "config"), { recursive: true })
  await writeFile(
    path.join(root, "config", "openscience.json"),
    JSON.stringify({
      model: "slow/slow-model",
      small_model: "slow/slow-model",
      enabled_providers: ["slow"],
      billing: { llm: "byok" },
      provider: {
        slow: {
          name: "Slow text",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          options: { apiKey: "check-local-only", baseURL: `http://127.0.0.1:${model.address().port}/v1` },
          models: { "slow-model": { name: "Slow text", tool_call: false, limit: { context: 128_000, output: 4_096 } } },
        },
      },
    }),
  )
  if (packaged) delete env.OPENSCIENCE_DESKTOP_SIDECAR
  else env.OPENSCIENCE_DESKTOP_SIDECAR = path.resolve(binary)
  // --password-store=basic: the app never reads the person's keyring.
  // A packaged build takes no --require: it starts paused under the inspector
  // (the test copy's fuse and marker allow that), the check loads the hook,
  // then lets it run.
  child = packaged
    ? spawn(
        path.join(packaged, "openscience"),
        ["--ozone-platform=wayland", "--password-store=basic", "--inspect-brk=127.0.0.1:0"],
        {
          env,
          stdio: ["ignore", "ignore", "pipe"],
        },
      )
    : spawn(require("electron"), ["--ozone-platform=wayland", "--password-store=basic", source], {
        env,
        stdio: "ignore",
      })
  exited = new Promise((resolve) => child.once("exit", resolve))
  const spawnFailed = new Promise((_, reject) => child.once("error", reject))
  let spawnError
  spawnFailed.catch((error) => (spawnError = error))
  if (packaged) {
    const address = await new Promise((resolve, reject) => {
      spawnFailed.catch(reject)
      let text = ""
      const timer = setTimeout(() => reject(new Error("the packaged app opened no inspector")), 30_000)
      child.stderr.on("data", (chunk) => {
        text += chunk
        const found = text.match(/ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/)
        if (found) {
          clearTimeout(timer)
          resolve(found[0])
        }
      })
    })
    child.stderr.resume()
    const socket = new WebSocket(address)
    await new Promise((resolve, reject) => {
      socket.onopen = resolve
      socket.onerror = reject
    })
    let id = 0
    const waiting = new Map()
    let paused
    const pausedOnce = new Promise((resolve) => (paused = resolve))
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data)
      if (message.method === "Debugger.paused") paused(message.params)
      if (message.id && waiting.has(message.id)) waiting.get(message.id)(message)
    }
    const call = (method, params = {}) =>
      new Promise((resolve) => {
        waiting.set(++id, resolve)
        socket.send(JSON.stringify({ id, method, params }))
      })
    await call("Runtime.enable")
    await call("Debugger.enable")
    await call("Runtime.runIfWaitingForDebugger")
    const stop = await pausedOnce
    const loaded = await call("Debugger.evaluateOnCallFrame", {
      callFrameId: stop.callFrames[0].callFrameId,
      expression: `require(${JSON.stringify(path.join(root, "hook.cjs"))}), "hooked"`,
      includeCommandLineAPI: true,
    })
    assert.equal(loaded.result?.result?.value, "hooked", `the hook did not load: ${JSON.stringify(loaded)}`)
    await call("Debugger.resume")
    socket.close()
  }

  let control
  for (let i = 0; i < 240 && !control; i++) {
    control = await readFile(path.join(root, "control.json"), "utf8").then(JSON.parse, () => undefined)
    // Not the full minute for an app that could not start or has gone.
    if (spawnError) throw new Error(`the app could not start: ${spawnError.message}`)
    if (!control && (child.exitCode !== null || child.signalCode !== null))
      throw new Error(`the app exited before it started (${child.exitCode ?? child.signalCode})`)
    if (!control) await pause(250)
  }
  if (!control) throw new Error("the app did not start")
  const main = async (code, arg) => {
    const reply = await fetch(`http://127.0.0.1:${control.port}/`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ code, arg }),
    })
    const body = await reply.json()
    if (body.error) throw new Error(body.error)
    return body.value
  }
  const WINDOW = `const w = electron.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith("http://127.0.0.1:"))`
  let ready = false
  for (let i = 0; i < 240 && !ready; i++) {
    ready = await main(
      `${WINDOW}; return Boolean(w) && (await w.webContents.executeJavaScript("document.documentElement.dataset.openscienceReady === 'true'"))`,
    ).catch(() => false)
    if (!ready) await pause(500)
  }
  if (!ready) throw new Error("the workspace did not load")
  // On Hyprland the window fills its monitor, tiled; on weston it gets a size.
  if (!hyprland) await main(`${WINDOW}; w.setSize(2000, 1100)`)
  await pause(800)

  // A conversation in a project, onboarding done.
  const made = await main(
    `${WINDOW}; return await w.webContents.executeJavaScript(\`(async () => {
      await fetch("/settings/preferences", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ desktop_onboarding_version: 2, desktop_onboarding_step: "done" }) })
      const headers = { "content-type": "application/json", "x-openscience-directory": \${JSON.stringify(arg)} }
      const session = await (await fetch("/session?directory=" + encodeURIComponent(\${JSON.stringify(arg)}), { method: "POST", headers, body: "{}" })).json()
      const project = await (await fetch("/project/current?directory=" + encodeURIComponent(\${JSON.stringify(arg)}), { headers })).json()
      return { session: session.id, project: project.id }
    })()\`)`,
    project,
  )
  const sessionID = made.session
  await main(
    `${WINDOW}; await w.webContents.loadURL(new URL("/" + encodeURIComponent(arg.project) + "/session/" + arg.session, w.webContents.getURL()).href)`,
    made,
  )
  await pause(3000)
  // Websites answered in memory: a gradient page with two buttons and links:
  // to /next and from there to another site (a new process), to a new tab
  // (target=_blank), and to a host that does not resolve (an error page).
  // Pages for the person-opened check: a link (to a server redirect), a meta
  // refresh, a timer and a script that send the page to another site.
  await main(`const personPage = (request) => {
      const u = new URL(request.url)
      const html = (body) => new Response("<!doctype html><title>Person check</title>" + body, { headers: { "content-type": "text/html; charset=utf-8" } })
      if (u.hostname === "hop.person.test") return new Response(null, { status: 302, headers: { location: "https://landed.person.test/x" } })
      if (u.pathname === "/p/link") return html('<a id="go" href="https://hop.person.test/r" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:block;background:#cde">Go</a>')
      if (u.pathname === "/p/meta") return html('<meta http-equiv="refresh" content="0;url=https://meta.person.test/x">')
      if (u.pathname === "/p/timer") return html('<script>setTimeout(() => { location.href = "https://timer.person.test/x" }, 300)</script>')
      if (u.pathname === "/p/clicktimer") return html('<div style="position:fixed;left:0;top:0;width:100vw;height:100vh;background:#dce"></div><script>document.addEventListener("click", () => setTimeout(() => { location.href = "https://clicktimer.person.test/x" }, 300))</script>')
      if (u.pathname === "/p/script") return html('<script>location.href = "https://script.person.test/x"</script>')
      // Typing a space in the page's text box: its key handler navigates (not the person's).
      if (u.pathname === "/p/typespace") return html('<input id="t" style="width:300px"><script>const t = document.getElementById("t"); t.focus(); document.addEventListener("keydown", (e) => { if (e.key === " ") location.href = "https://typespace.person.test/x" })</script>')
      // Enter in the page's search box (a single-line input) sends the search: the person's.
      if (u.pathname === "/p/typeenter") return html('<form action="https://searched.person.test/results"><input id="q" name="q" type="search" value="graphene"></form><script>document.getElementById("q").focus()</script>')
      // Enter on a focused link: the person's.
      if (u.pathname === "/p/keylink") return html('<a id="go" href="https://keylink.person.test/x">Go</a><script>document.getElementById("go").focus()</script>')
      return undefined
    }
    engine.web.session.protocol.handle("https", async (request) => personPage(request) ?? new Response(
      '<!doctype html><title>Check</title><body style="margin:0;height:100vh;background:linear-gradient(90deg,#fde,#def)"><button id="one" style="position:absolute;left:300px;top:300px;width:160px;height:50px">One</button><button id="two" style="position:absolute;left:100px;top:400px;width:160px;height:50px">Two</button><a id="next" href="' + (request.url.endsWith("/next") ? "https://other.check.test/c" : "/next") + '" style="position:absolute;left:20px;top:20px;width:160px;height:40px;display:block;background:#cde">Next page</a><a id="pop" target="_blank" href="https://docs.check.test/popup" style="position:absolute;left:20px;top:80px;width:160px;height:40px;display:block;background:#cde">New tab</a><a id="pop-away" target="_blank" href="https://elsewhere.check.test/opened" style="position:absolute;left:20px;top:200px;width:160px;height:40px;display:block;background:#cde">Elsewhere</a><a id="bad" href="https://nowhere.invalid/" style="position:absolute;left:20px;top:140px;width:160px;height:40px;display:block;background:#cde">Nowhere</a><button id="reveal" aria-controls="search-block" aria-expanded="false" style="position:absolute;left:640px;top:20px;width:70px;height:24px">Search</button><div id="search-block" class="search-block" style="display:none"><input name="query"></div><input name="query" class="collapsed" style="position:absolute;left:600px;top:20px;width:0;height:0;padding:0;border:0"><input id="note" aria-label="Note" style="position:absolute;left:220px;top:200px;width:120px;height:24px"><input id="hop" style="position:absolute;left:220px;top:240px;width:120px;height:24px"><input id="secret" type="password" style="position:absolute;left:220px;top:280px;width:120px;height:14px"><form id="away" action="https://elsewhere.check.test/search" method="get" style="position:absolute;left:600px;top:300px;margin:0"><input id="away-q" name="q" value="diffusion" style="width:120px;height:24px"></form><script>document.getElementById("hop").addEventListener("input", (e) => { if (e.target.value.length >= 40) document.getElementById("secret").focus() })</script></body>',
      { headers: { "content-type": "text/html; charset=utf-8" } },
    ))
    engine.web.session.resolveHost = async (host) =>
      host.endsWith(".invalid") ? { endpoints: [] } : { endpoints: [{ address: "93.184.215.14", family: "ipv4" }] }
    // The workspace opens its Browser pane on the first state with a tab, as an agent's open reveals it.
    ${WINDOW}
    const send = w.webContents.send.bind(w.webContents)
    let reveal = true
    w.webContents.send = (name, ...args) => {
      if (name === "openscience:visual-state" && reveal && args[0]?.web?.tabs?.length) {
        reveal = false
        args[0] = { ...args[0], reveal: true }
      }
      return send(name, ...args)
    }`)

  // The shell's channel, as the sidecar was given it.
  let channel
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) !== child.pid) continue
    const environ = await readFile(`/proc/${entry}/environ`, "utf8").catch(() => "")
    const vars = Object.fromEntries(
      environ
        .split("\0")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    )
    if (!vars.OPENSCIENCE_DESKTOP_VISUAL_URL) continue
    channel = vars
    sidecar = Number(entry)
    sidecarStart = startOf(sidecar)
  }
  if (!channel) throw new Error("no sidecar with the shell's channel")
  const sites = {
    origins: ["https://docs.check.test", "https://other.check.test", "https://nowhere.invalid"],
    domains: [],
    blocked: [],
  }
  const post = async (action, args) => {
    const reply = await fetch(`${channel.OPENSCIENCE_DESKTOP_VISUAL_URL}/command`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${channel.OPENSCIENCE_DESKTOP_VISUAL_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionID, directory: project, action, args: { ...args, sites } }),
    })
    return { status: reply.status, body: await reply.json() }
  }
  const command = async (action, args) => {
    const { status, body } = await post(action, args)
    assert.equal(status, 200, `${action} answered ${status}: ${JSON.stringify(body)}`)
    return body.result
  }
  // A command expected to fail: its error, or its result when it did not.
  const failing = async (action, args) => {
    const { status, body } = await post(action, args)
    return status === 200 ? { result: body.result, images: body.images } : { error: String(body.error) }
  }
  // The pane reported hidden, then shown again where it was (as the workspace reports it).
  let rect
  // The view the check looks at: a website tab (an error page included), or the visual.
  const WEB = `(v) => /^(https?|chrome-error):/.test(v.webContents?.getURL() ?? "")`
  const VISUAL = `(v) => v.webContents === engine.pages.contents(arg.id)`
  let pick = WEB
  const pane = (visible) =>
    main(
      `${WINDOW}
      const view = w.contentView.children.find(${pick})
      const rect = arg.rect ?? view.getBounds()
      engine.report(w, arg.visible ? { sessionID: arg.id, rect, visible: true, occluded: false } : { visible: false, occluded: false })
      return rect`,
      { id: sessionID, visible, rect },
    ).then((value) => (rect = value))

  // Where the screen shows the app's workspace window.
  const windowAt = async () => {
    if (hyprland) {
      const title = await main(`${WINDOW}; return w.getTitle()`)
      const placed = JSON.parse(hypr("clients", "-j")).find(
        (client) => client.pid === child.pid && client.title === title,
      )
      assert.equal(placed?.workspace?.name, MONITOR, "the check's window is not on its own monitor")
      const screen = JSON.parse(hypr("monitors", "-j")).find((m) => m.name === MONITOR)
      // Pixels of that monitor: grim captures it at its scale.
      return placed && { x: (placed.at[0] - screen.x) * SCALE, y: (placed.at[1] - screen.y) * SCALE, scale: SCALE }
    }
    const graph = path.join(root, "scene-graph.txt")
    // weston-debug appends: one dump per file.
    await rm(graph, { force: true })
    execFileSync("weston-debug", ["-o", graph, "scene-graph"], { env: tools, stdio: "ignore", timeout: 5000 })
    const text = await readFile(graph, "utf8")
    const title = await main(`${WINDOW}; return w.getTitle()`)
    const view = [
      ...text.matchAll(
        /role xdg_toplevel, PID (\d+)[^\n]*top-level window '([^\n]*)' of [^\n]*\n\s*position: \((-?\d+), (-?\d+)\)/g,
      ),
    ].find((match) => Number(match[1]) === child.pid && match[2] === title)
    return view && { x: Number(view[3]), y: Number(view[4]) }
  }
  // The screen's pixels in a rectangle, as RGB.
  let shots = 0
  let kept = 0
  const keep = process.env.OPENSCIENCE_SCREEN_CHECK_SHOTS
  if (keep) await mkdir(keep, { recursive: true })
  const grab = async (x, y, width, height) => {
    if (hyprland) {
      const file = path.join(root, `screen-${++shots}.ppm`)
      execFileSync("grim", ["-t", "ppm", "-o", MONITOR, file])
      const bytes = await readFile(file)
      const [, w, h] = bytes.toString("latin1", 0, 40).split(/\s+/).map(Number)
      return crop(
        { width: w, height: h, channels: 3, data: bytes.subarray(bytes.length - w * h * 3) },
        x,
        y,
        width,
        height,
        false,
      )
    }
    const dir = path.join(root, "shots")
    for (const name of await readdir(dir)) if (name.endsWith(".png")) await rm(path.join(dir, name))
    execFileSync("weston-screenshooter", [], { cwd: dir, env: tools, stdio: "ignore", timeout: 10_000 })
    const name = (await readdir(dir)).find((entry) => entry.endsWith(".png"))
    assert.ok(name, "weston-screenshooter wrote no picture")
    const picture = await readFile(path.join(dir, name))
    // The whole screen too, as weston wrote it (upside down).
    if (keep) await writeFile(path.join(keep, `${String(kept + 1).padStart(2, "0")} screen.png`), picture)
    // weston's GL capture comes bottom row first.
    return crop(png(picture), x, y, width, height, true)
  }
  // Only what lies on the screen: a window may reach past its edge.
  const crop = (full, x, y, width, height, flipped) => {
    ;[x, y, width, height] = [x, y, width, height].map(Math.round)
    const [left, top] = [Math.max(0, x), Math.max(0, y)]
    const [right, bottom] = [Math.min(full.width, x + width), Math.min(full.height, y + height)]
    const [w, h] = [Math.max(0, right - left), Math.max(0, bottom - top)]
    const pixels = Buffer.alloc(w * h * 3)
    for (let row = top; row < bottom; row++) {
      const start = ((flipped ? full.height - 1 - row : row) * full.width + left) * full.channels
      const at = (row - top) * w * 3
      if (full.channels === 3) full.data.copy(pixels, at, start, start + w * 3)
      else
        for (let col = 0; col < w; col++) {
          const from = start + col * full.channels
          pixels[at + col * 3] = full.data[from]
          pixels[at + col * 3 + 1] = full.data[from + 1]
          pixels[at + col * 3 + 2] = full.data[from + 2]
        }
    }
    return { pixels, width: w, height: h }
  }
  // The website tab's view as the screen shows it: dark share and cursor pixels.
  const screen = async (label) => {
    const placed = await windowAt()
    assert.ok(placed, "the screen shows no window of the app")
    const at = await main(
      `${WINDOW}; const b = w.getBounds(), c = w.getContentBounds()
      const view = w.contentView.children.find(${pick})
      if (!view) return undefined
      const r = view.getBounds()
      return { x: c.x - b.x + r.x, y: c.y - b.y + r.y, width: r.width, height: r.height }`,
      { id: sessionID },
    )
    if (!at) return undefined
    const scale = placed.scale ?? 1
    // The page, and the pane's bar just above it: the bar black too means the
    // compositor shows nothing of the window (weston's GL renderer does that at
    // times after a resize, page or no page), not a black page.
    const bar = Math.round(36 * scale)
    const grabbed = await grab(
      placed.x + at.x * scale,
      placed.y + at.y * scale - bar,
      at.width * scale,
      at.height * scale + bar,
    )
    const row = grabbed.width * 3
    const shot = { ...grabbed, height: grabbed.height - bar, pixels: grabbed.pixels.subarray(bar * row) }
    const pixels = shot.pixels
    // Too little of it on the screen to tell.
    if (shot.width * shot.height < (at.width * at.height * scale * scale) / 3) return { offscreen: true }
    // Each capture as a picture, to look at.
    if (keep)
      await writeFile(
        path.join(keep, `${String(++kept).padStart(2, "0")} ${label.replace(/[^\w -]+/g, "")}.ppm`),
        Buffer.concat([Buffer.from(`P6\n${grabbed.width} ${grabbed.height}\n255\n`), grabbed.pixels]),
      )
    let black = 0
    for (let i = 0; i < bar * row; i += 3)
      if (grabbed.pixels[i] < 8 && grabbed.pixels[i + 1] < 8 && grabbed.pixels[i + 2] < 8) black++
    const unshown = black / ((bar * row) / 3) > 0.95
    let dark = 0
    // Light pixels: text or a light page; an empty dark tab has none.
    let light = 0
    let cursor = 0
    // Cursor pixels in the page's top-left corner: where a target with no box would put it.
    let corner = 0
    const reach = 90 * scale
    for (let i = 0; i + 2 < pixels.length; i += 3) {
      const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]]
      if (r < 30 && g < 30 && b < 30) dark++
      if (r > 150 && g > 150 && b > 150) light++
      // The cursor's arrow and ring, #4f8cff (close: a link's blue text on the
      // fixture's light blue comes within 30 of it).
      if (Math.abs(r - 0x4f) < 18 && Math.abs(g - 0x8c) < 18 && b > 225) {
        cursor++
        const at = i / 3
        if (at % shot.width < reach && Math.floor(at / shot.width) < reach) corner++
      }
    }
    return { dark: Number((dark / (pixels.length / 3)).toFixed(3)), light, cursor, corner, unshown }
  }
  results = []
  // Every step runs; the problems are told together at the end.
  const problems = []
  // During the act: the cursor has appeared (or glided, 450-700 ms) and pauses (600 ms) before the click.
  const duringAct = async (label, tab, selector) => {
    const running = command("browser_act", { tab, selector, act: { kind: "click", label: "Click" } })
    await pause(450)
    const seen = await screen(label)
    await running
    if (!seen) return void problems.push(`${label}: the website tab is not in the window`)
    results.push(`${label}: ${seen.cursor} cursor px, ${seen.dark} dark`)
    if (seen.dark >= 0.5) problems.push(`${label}: the page is black on screen (${seen.dark} dark)`)
    if (seen.cursor === 0) problems.push(`${label}: no cursor on screen`)
  }
  // `narrow`: the window may be too narrow for the pane, which then closes.
  // `judged` false: told in the results, never a problem.
  const drawn = async (label, narrow = false, judged = true) => {
    // A black page stays black (no frames); one still settling draws within 4 s.
    let seen
    for (let tries = 0; tries < 4; tries++) {
      await pause(1200)
      seen = await screen(label)
      if (!seen || seen.offscreen || (seen.dark < 0.5 && !seen.unshown)) break
    }
    if (!seen && narrow) return void results.push(`${label}: no pane at this width`)
    if (!seen) return void problems.push(`${label}: the website tab is not in the window`)
    if (seen.offscreen) return void results.push(`${label}: off the screen`)
    // weston at times shows nothing of a resized window; Hyprland never should.
    if (seen.unshown && !hyprland) return void results.push(`${label}: weston shows no window frame`)
    if (seen.unshown) problems.push(`${label}: the whole window is black on screen`)
    results.push(`${label}: ${seen.dark} dark${judged ? "" : " (not judged)"}`)
    if (seen.dark >= 0.5 && judged) problems.push(`${label}: the page is black on screen (${seen.dark} dark)`)
  }

  // The window resized as a desktop resizes it. Hyprland: other windows
  // come beside it on its monitor (a tiling change), or the split moves.
  // weston: the app gives it a new size (weston's maximise blanks the whole
  // window for a moment, page or not, so it is left out).
  const neighbours = []
  const resizeWindow = async (how) => {
    if (how === "open")
      neighbours.push(
        await main(
          `const w = new electron.BrowserWindow({ width: 600, height: 400, show: true }); w.loadURL("about:blank"); return w.id`,
        ),
      )
    else if (how === "close") await main(`electron.BrowserWindow.fromId(arg)?.destroy()`, neighbours.pop())
    else if (hyprland) hypr("dispatch", "resizewindowpixel", "exact", String(how[0]), `${how[1]},pid:${child.pid}`)
    else await main(`${WINDOW}; w.setSize(arg[0], arg[1])`, how)
    await pause(1000)
  }
  const windowResizes = async (who) => {
    const steps = hyprland
      ? ["open", "open", [700, 1000], "close", "close"]
      : [
          [1500, 900],
          [1800, 1000],
          [2000, 1100],
        ]
    for (const how of steps) {
      await resizeWindow(how)
      const [width, height] = await main(`${WINDOW}; return w.getSize()`)
      const what = typeof how === "string" ? `a window beside it ${how === "open" ? "opened" : "closed"}` : "resized"
      // weston's GL renderer at times leaves a resized page unredrawn (a
      // window resize or a pane widened), with or without the fixes, never on
      // Hyprland: there a resize is told, not judged.
      await drawn(`${who}, ${what}: window ${width}x${height}`, width < 1200, hyprland)
    }
  }

  const { tab } = await command("browser_open", { url: "https://docs.check.test/a" })
  await pause(2500)
  // The pane shows the tab once the workspace has revealed it: slower on a
  // loaded machine (the sidecar from source), so it is waited for, up to 20 s.
  for (let tries = 0; tries < 40; tries++) {
    const shown = await main(`${WINDOW}; return w.contentView.children.some(${WEB})`)
    if (shown) break
    await pause(500)
  }
  await duringAct("first act", tab, "#one")
  // A click that goes to another page, filmed (every capture the screen gives,
  // back to back, until 1.5 s after the act answered): the person must be able
  // to follow the cursor, so it is on screen for at least 1 s around the act,
  // and it stays on the new page where it was until the turn ends. One capture
  // in the pause (duringAct) passed while the person saw a cursor too quick to
  // follow and gone with the page.
  {
    const label = "navigating click, filmed"
    // When the overlay is told to show the cursor (its own events, the
    // overlay page's clock): sampled frames come too slowly (one capture can
    // take ~470 ms) to time the glide and the pause from the screen alone.
    const overlay = `${WINDOW}; const o = w.contentView.children.find((v) => (v.webContents?.getURL() ?? "").endsWith("overlay.html"))`
    const armed = await main(
      `${overlay}; if (!o) return false
      return o.webContents.executeJavaScript("window.__cursorShown = []; window.visualOverlay.onCursor((v) => { if (v) window.__cursorShown.push(Date.now()) }); true")`,
    )
    const started = Date.now()
    let answered
    const running = failing("browser_act", {
      tab,
      selector: "#next",
      act: { kind: "click", label: "Open the next page" },
    }).finally(() => (answered = Date.now()))
    const frames = []
    while ((answered === undefined || Date.now() - answered < 1500) && Date.now() - started < 20_000) {
      const from = Date.now() - started
      const seen = await screen(`${label} ${frames.length + 1}`)
      const now = Date.now()
      frames.push({
        from,
        at: now - started,
        after: answered === undefined ? undefined : now - answered,
        cursor: seen?.cursor ?? 0,
      })
    }
    const { result, error } = await running
    const url = await main(
      `${WINDOW}; const view = w.contentView.children.find(${pick}); return view?.webContents.getURL()`,
      {
        id: sessionID,
      },
    )
    // The time the cursor was seen: between consecutive frames that both show it.
    let shown = 0
    for (let i = 1; i < frames.length; i++)
      if (frames[i - 1].cursor > 0 && frames[i].cursor > 0) shown += frames[i].at - frames[i - 1].at
    const late = frames.filter((frame) => frame.after !== undefined && frame.after >= 500)
    // Before the act answered, on its own: the glide and the pause must be
    // followable, not only the rest after. Timed from the overlay's own show
    // of the cursor to the answer; on screen, every frame captured from then
    // to the answer shows it (a cursor told but not drawn counts for nothing).
    const answeredAt = answered - started
    const shownAt = armed
      ? (await main(`${overlay}; return o ? o.webContents.executeJavaScript("window.__cursorShown") : []`))?.[0]
      : undefined
    const showAt = shownAt === undefined ? undefined : shownAt - started
    const early = frames.filter(
      (frame) => frame.after === undefined && showAt !== undefined && frame.from >= showAt + 50,
    )
    const before =
      showAt !== undefined && early.length > 0 && early.every((frame) => frame.cursor > 0) ? answeredAt - showAt : 0
    results.push(
      `${label}: ${error ? `failed: ${error}` : result?.done}, now ${url}; ${frames.length} frames, cursor seen ${shown} ms (${before} ms from its show to the answer, ${early.length} frames in it); ` +
        `after the new page: ${late.map((frame) => frame.cursor).join(",")} cursor px`,
    )
    if (error || !String(url).endsWith("/next"))
      problems.push(`${label}: the click did not go to the next page (${error ?? url})`)
    if (frames.length < 4) problems.push(`${label}: too few frames to tell (${frames.length})`)
    if (shown < 1000)
      problems.push(`${label}: the cursor was on screen ${shown} ms, too short to follow (at least 1000)`)
    if (showAt === undefined) problems.push(`${label}: the overlay never showed the cursor (armed: ${armed})`)
    else if (before < 1000)
      problems.push(`${label}: the cursor was on screen ${before} ms before the act answered (at least 1000)`)
    if (late.length === 0 || late.some((frame) => frame.cursor === 0))
      problems.push(`${label}: the cursor is gone from the new page`)
    // Back to the first page, where the steps below expect the tab.
    await command("browser_back", { tab })
    await pause(1000)
  }
  // arxiv.org at a narrow width: the search field is collapsed (display:none,
  // and a zero-size copy). Hidden outright, the act fails within about 300 ms
  // (not the 2 s wait), naming the button that reveals it by its snapshot
  // ref: no keys sent, and the cursor is never drawn in the page's corner.
  {
    const label = "act on a collapsed search field"
    const reveal = (await command("browser_read", { tab })).snapshot?.elements?.find((el) => el.name === "Search")
    const asked = Date.now()
    const typing = failing("browser_act", {
      tab,
      selector: 'input[name="query"]',
      act: { kind: "type", text: "diffusion models", label: "Type 'diffusion models'" },
    }).then((outcome) => ({ ...outcome, took: Date.now() - asked }))
    await pause(900)
    const during = await screen(`${label}, soon after`)
    const { result, error, took } = await typing
    await pause(800)
    const after = await screen(`${label}, after it failed`)
    results.push(`${label}: ${error ? `failed in ${took} ms: ${error}` : `answered ${JSON.stringify(result)}`}`)
    const expected = 'Found 2 matches for input[name="query"], but none is visible/clickable'
    if (!error?.startsWith(expected))
      problems.push(`${label}: expected "${expected}…", got ${error ?? JSON.stringify(result)}`)
    if (!reveal?.ref || !error?.includes(`It is likely revealed by ${reveal.ref} (button); act on it first.`))
      problems.push(`${label}: the error does not name the Search button by its ref (${reveal?.ref})`)
    if (error?.includes("Search")) problems.push(`${label}: the error carries the page's own words: ${error}`)
    if (took > 1500) problems.push(`${label}: it took ${took} ms to fail, not at once`)
    for (const [when, seen] of [
      ["soon after", during],
      ["after it failed", after],
    ]) {
      if (!seen) problems.push(`${label} ${when}: the website tab is not in the window`)
      else {
        results.push(`${label} ${when}: ${seen.corner} cursor px in the corner, ${seen.cursor} in all`)
        if (seen.corner > 0) problems.push(`${label} ${when}: the cursor is in the page's top-left corner`)
      }
    }
    const typed = await main(
      `${WINDOW}; const view = w.contentView.children.find(${pick}); return view?.webContents.executeJavaScript('[...document.querySelectorAll("input[name=query]")].map((el) => el.value).join("")')`,
      { id: sessionID },
    )
    if (typed) problems.push(`${label}: text went into the page anyway ("${typed}")`)
  }
  // Typing replaces what a filled field holds (an input, a text area, an
  // editable area), with keys the page's own handlers see. The fields are put
  // at the top of the page for this step and taken away after it.
  {
    const inPage = (code) =>
      main(
        `${WINDOW}; const view = w.contentView.children.find(${pick}); return view?.webContents.executeJavaScript(${JSON.stringify(`(() => {${code}\n})()`)})`,
        { id: sessionID },
      )
    await inPage(`
      const box = document.createElement("div")
      box.id = "filled"
      box.innerHTML = '<input id="fill-input" value="diffusion models" style="display:block;width:300px;height:24px">' +
        '<textarea id="fill-area" style="display:block;width:300px;height:48px">old line one\\nold line two</textarea>' +
        '<div id="fill-edit" contenteditable="true" style="display:block;width:300px;height:24px;border:1px solid">old words</div>'
      document.body.prepend(box)
      window.keysSeen = {}
      for (const el of box.children) el.addEventListener("keydown", () => (window.keysSeen[el.id] = (window.keysSeen[el.id] ?? 0) + 1))
    `)
    const text = "score-based generative model"
    for (const [id, read] of [
      ["fill-input", "value"],
      ["fill-area", "value"],
      ["fill-edit", "textContent"],
    ]) {
      const label = `type into a filled ${id.slice(5)}`
      const typed = await failing("browser_act", {
        tab,
        selector: `#${id}`,
        act: { kind: "type", text, label: "Type" },
      })
      const after = await inPage(
        `return { value: document.getElementById(${JSON.stringify(id)}).${read}, keys: window.keysSeen[${JSON.stringify(id)}] ?? 0 }`,
      )
      results.push(`${label}: ${typed.error ?? typed.result?.done}, now "${after?.value}", ${after?.keys} keys seen`)
      if (typed.error || after?.value !== text) problems.push(`${label}: ${typed.error ?? `now "${after?.value}"`}`)
      if (!(after?.keys >= text.length)) problems.push(`${label}: the page's key handler saw ${after?.keys} keys`)
    }
    await inPage(`document.getElementById("filled").remove()`)
  }
  // A ref from before a reload names nothing in the new document: the act is
  // refused before any input, and the page does not move.
  {
    const label = "a ref from before a reload"
    const inView = (code) =>
      main(`${WINDOW}; const view = w.contentView.children.find(${pick}); return ${code}`, { id: sessionID })
    const storeKeys = () =>
      inView(
        `view?.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: ${JSON.stringify(
          '(() => { const s = window[Symbol.for("openscience.refs")]; return s ? [...s.byRef.keys()].join(",") : "none" })()',
        )} }])`,
      )
    const old = (await command("browser_read", { tab })).snapshot?.elements?.find((el) => el.name === "Next page")?.ref
    const reloaded = await failing("browser_reload", { tab })
    const fresh = reloaded.result?.snapshot?.elements?.find((el) => el.name === "Next page")?.ref
    const keys = await storeKeys()
    // As the tool sends it (a `ref=` selector), and as a bare `ref` argument.
    for (const target of [{ selector: `ref=${old}` }, { ref: old }]) {
      const how = Object.keys(target)[0]
      const clicked = await failing("browser_act", { tab, ...target, act: { kind: "click", label: "Click" } })
      await pause(1000)
      const url = await inView("view?.webContents.getURL()")
      results.push(
        `${label} (${how}): old ${old}, after the reload ${fresh} (store ${keys}); act: ${clicked.error ?? `done ${clicked.result?.done}`}; now ${url}`,
      )
      if (!old || !fresh || old === fresh) problems.push(`${label}: refs ${old} then ${fresh}`)
      if (!clicked.error?.startsWith(`Ref ${old}: that element is from an earlier page or another tab`))
        problems.push(`${label} (${how}): not refused (${clicked.error ?? `done ${clicked.result?.done}`})`)
      if (url !== "https://docs.check.test/a") {
        problems.push(`${label} (${how}): the page moved to ${url}`)
        await failing("browser_back", { tab })
        await pause(1000)
      }
    }
  }
  // Typing in the real page: the keys reach a field; and when the page moves
  // the focus into a password field after the first 40 characters, the rest
  // is refused, the password field left empty.
  {
    const valueOf = (id) =>
      main(
        `${WINDOW}; const view = w.contentView.children.find(${pick}); return view?.webContents.executeJavaScript('document.getElementById(${JSON.stringify(id)}).value')`,
        { id: sessionID },
      )
    // By the ref the latest snapshot gave the field (a read here; an act's result carries one too).
    const field = (await command("browser_read", { tab })).snapshot?.elements?.find((el) => el.name === "Note")
    if (!field?.ref) problems.push("type into a field: the snapshot lists no Note field")
    const typed = await failing("browser_act", {
      tab,
      // The tool sends a `ref` to the shell as this selector.
      selector: `ref=${field?.ref}`,
      act: { kind: "type", text: "graphene", label: "Type" },
    })
    const note = await valueOf("note")
    const snapshot = typed.result?.snapshot
    results.push(
      `type into a field: ${typed.error ?? typed.result?.done}, value "${note}"; its snapshot: ${snapshot?.elements?.length} elements, ${JSON.stringify(snapshot ?? null).length} chars`,
    )
    if (!snapshot?.elements?.some((el) => el.ref === field?.ref))
      problems.push("type into a field: the act's result carries no snapshot with the field's ref")
    if (snapshot?.elements?.some((el) => el.password && "value" in el))
      problems.push("type into a field: the snapshot gives a password field's value")
    if (typed.error || note !== "graphene") problems.push(`type into a field: ${typed.error ?? `value "${note}"`}`)
    // Extract and capture take the same ref in the real browser (the ref store's world).
    const next = snapshot?.elements?.find((el) => el.name === "Next page")
    const links = await failing("browser_extract", { tab, selector: `ref=${next?.ref}`, kind: "links" })
    const shot = await failing("browser_capture", { tab, selector: `ref=${next?.ref}` })
    results.push(
      `extract and capture by ref ${next?.ref}: ${links.error ?? JSON.stringify(links.result?.data?.items?.map((item) => item.text))}; ${shot.error ?? (shot.result?.notCaptured ? `not captured (a password field is in view), ${shot.images?.length ?? 0} images` : `captured, ${shot.images?.length ?? 0} images`)}`,
    )
    // The page shows a password field (#secret): judged on the area each capture takes.
    if (!shot.error && (shot.result?.notCaptured === true || (shot.images?.length ?? 0) !== 1))
      problems.push(`capture by ref of a link away from the password field: ${shot.images?.length ?? 0} images`)
    for (const [what, args] of [
      ["the view", {}],
      ["the page body", { selector: "body" }],
      ["the password field", { selector: "#secret" }],
    ]) {
      const refused = await failing("browser_capture", { tab, ...args })
      results.push(
        `capture of ${what} with a password field in it: ${refused.error ?? (refused.result?.notCaptured ? "not captured" : "captured")}, ${refused.images?.length ?? 0} images`,
      )
      if (refused.error || refused.result?.notCaptured !== true || (refused.images?.length ?? 0) > 0)
        problems.push(`capture of ${what} with a password field in it was not refused`)
    }
    if (links.error || links.result?.data?.items?.[0]?.text !== "Next page")
      problems.push(`extract by ref: ${links.error ?? JSON.stringify(links.result?.data)}`)
    if (shot.error) problems.push(`capture by ref: ${shot.error}`)
    const hop = await failing("browser_act", {
      tab,
      selector: "#hop",
      act: { kind: "type", text: "y".repeat(60), label: "Type" },
    })
    const [first, secret] = [await valueOf("hop"), await valueOf("secret")]
    results.push(
      `focus moved into a password field mid-typing: ${hop.error ?? hop.result?.done}; ${first.length} typed, password field ${secret.length}`,
    )
    if (!hop.error?.startsWith("Typing into a password field is refused"))
      problems.push(
        `focus moved into a password field mid-typing: expected the password refusal, got ${hop.error ?? JSON.stringify(hop.result)}`,
      )
    if (secret !== "")
      problems.push(`focus moved into a password field mid-typing: ${secret.length} characters reached it`)
  }
  // Enter in a form whose action is a site not approved: the navigation waits
  // for the person's answer, the page as it was drawn meanwhile and the pane
  // saying what waits; refused, the tab keeps that page and its address
  // (never an empty page at the refused address).
  {
    const label = "a form toward an unapproved site"
    const shownURL = () =>
      main(
        `${WINDOW}; return await w.webContents.executeJavaScript('document.querySelector("input[aria-label=Address]")?.value ?? ""')`,
      )
    const strip = () =>
      main(
        `${WINDOW}; return await w.webContents.executeJavaScript('document.querySelector("[data-slot=visual-waiting]")?.textContent ?? ""')`,
      )
    const tabURL = () => main(`return engine.web.pages.contents(arg.id, arg.tab).getURL()`, { id: sessionID, tab })
    const pressed = await failing("browser_act", {
      tab,
      selector: "#away-q",
      act: { kind: "key", key: "Enter", label: "Press Enter" },
    })
    // A form toward a site not approved waits as a submission (or as a new site).
    const held = pressed.result?.pending?.find((item) => item.url?.startsWith("https://elsewhere.check.test/"))
    results.push(
      `${label}: ${held ? `waits (${held.kind}) on ${held.url}` : `nothing held (${pressed.error ?? JSON.stringify(pressed.result)})`}`,
    )
    if (!held) problems.push(`${label}: the navigation did not wait for an answer`)
    await drawn(`${label}, while it waits for the answer`)
    const waitingLine = await strip()
    results.push(`${label}, while it waits: address ${await shownURL()}; strip "${waitingLine}"`)
    if (!waitingLine.includes("elsewhere.check.test"))
      problems.push(`${label}: the pane does not say what waits for an answer ("${waitingLine}")`)
    if (held) await command("browser_confirm", { id: held.id, allow: false, reason: "denied", tab })
    await pause(1200)
    await drawn(`${label}, after it was refused`)
    const [address, now, after] = [await shownURL(), await tabURL(), await strip()]
    results.push(`${label}, after it was refused: address ${address}; tab at ${now}`)
    if (now.includes("elsewhere.check.test") || !now.startsWith("https://docs.check.test/"))
      problems.push(`${label}: after the refusal the tab is at ${now}`)
    if (address !== now) problems.push(`${label}: the address bar shows ${address}, the tab ${now}`)
    if (after) problems.push(`${label}: the pane still says it waits ("${after}")`)
    // The agent's next command on the tab answers (B9: a read hung for minutes),
    // reading the page the tab shows and saying the navigation was refused.
    const started = Date.now()
    const read = await failing("browser_read", { tab })
    const took = Date.now() - started
    results.push(
      `${label}, then a read: ${took} ms, ${read.error ?? `url ${read.result?.url}, notApproved ${read.result?.notApproved}`}`,
    )
    if (read.error || took > 30_000) problems.push(`${label}: the next read failed or took ${took} ms (${read.error})`)
    else if (!String(read.result?.notApproved ?? "").startsWith("https://elsewhere.check.test/"))
      problems.push(`${label}: the next read does not say the navigation was refused`)
  }
  // B7 in the real browser: a link the agent follows into a new tab on a site
  // not approved waits for the person; refused, that tab shows a plain "Not
  // opened" page, drawn, never an empty dark tab. (Electron 44 emits only
  // did-stop-loading for the gate's stop: no did-fail-load or did-fail-provisional-load.)
  {
    const label = "a new tab whose first site is refused"
    const list = () => main(`return engine.web.pages.list(arg).map((t) => t.id)`, sessionID)
    const before = await list()
    const clicked = await failing("browser_act", {
      tab,
      selector: "#pop-away",
      act: { kind: "click", label: "Open in a new tab" },
    })
    const held = clicked.result?.pending?.find((item) => item.url?.startsWith("https://elsewhere.check.test/"))
    results.push(
      `${label}: ${held ? `waits (${held.kind}) on ${held.url}` : `nothing held (${clicked.error ?? JSON.stringify(clicked.result)})`}`,
    )
    if (!held) problems.push(`${label}: the new tab's first page did not wait for an answer`)
    else await command("browser_confirm", { id: held.id, allow: false, reason: "denied", tab })
    let opened
    for (let i = 0; i < 25 && !opened; i++) {
      await pause(200)
      opened = (await list()).find((id) => !before.includes(id))
    }
    const shows = opened
      ? await main(
          `const c = engine.web.pages.contents(arg.id, arg.tab); return c && { url: c.getURL(), title: c.getTitle() }`,
          {
            id: sessionID,
            tab: opened,
          },
        )
      : undefined
    results.push(
      `${label}, after it was refused: ${shows ? `title "${shows.title}", ${shows.url.slice(0, 22)}...` : "no new tab"}`,
    )
    if (!shows) problems.push(`${label}: no new tab`)
    else if (shows.title !== "Not opened" || !shows.url.startsWith("data:text/html"))
      problems.push(`${label}: the tab shows ${shows.url.slice(0, 60)} ("${shows.title}"), not the Not opened page`)
    if (opened) {
      // Shown in the pane, as the person's tab strip shows a tab: drawn, with its words on screen.
      await main(`await engine.browse(arg.id, "switch_tab", { tab: arg.tab })`, { id: sessionID, tab: opened })
      pick = `(v) => (v.webContents?.getURL() ?? "").startsWith("data:text/html")`
      let seen
      for (let tries = 0; tries < 4 && !(seen?.light >= 200); tries++) {
        await pause(1200)
        seen = await screen(label)
      }
      pick = WEB
      // weston at times shows no frame of the window at all: the tab's own
      // drawing (what the view would put on screen) is judged instead.
      const drawnLight = seen?.unshown
        ? await main(
            `const c = engine.web.pages.contents(arg.id, arg.tab)
            const bitmap = (await c.capturePage()).toBitmap()
            let light = 0
            for (let i = 0; i + 3 < bitmap.length; i += 4) if (bitmap[i] > 150 && bitmap[i + 1] > 150 && bitmap[i + 2] > 150) light++
            return light`,
            { id: sessionID, tab: opened },
          )
        : undefined
      results.push(
        `${label}, on screen: ${seen ? `${seen.dark} dark, ${seen.light} light px` : "not in the window"}` +
          (drawnLight === undefined ? "" : `; weston shows no frame, the tab draws ${drawnLight} light px`),
      )
      if (!seen || seen.offscreen) problems.push(`${label}: the Not opened tab is not in the window`)
      else if ((drawnLight ?? seen.light) < 200)
        problems.push(`${label}: an empty dark tab (${seen.dark} dark, ${drawnLight ?? seen.light} light px)`)
      await main(`await engine.browse(arg.id, "switch_tab", { tab: arg.tab })`, { id: sessionID, tab })
      await command("browser_tabs", { op: "close", tab: opened })
      await drawn("back on the agent's tab after the refused new tab")
    }
  }
  await windowResizes("agent's tab")
  await duringAct("act after the window resizes", tab, "#two")
  // The person's first click on the page while the agent drives takes over and
  // never reaches the page; a click right after it, while the overlay is still
  // leaving, is forwarded to the page under it, not lost (onForward).
  {
    const label = "a click right after a click that took over"
    const seen = await main(
      `${WINDOW}
      const page = engine.web.pages.contents(arg.id, arg.tab)
      // #two's centre, in the page's CSS pixels and its viewport's width (the pane may be zoomed).
      const box = await page.executeJavaScript('window.__clicks = 0; const el = document.getElementById("two"); el.addEventListener("click", () => window.__clicks++); const r = el.getBoundingClientRect(); ({ x: r.x + r.width / 2, y: r.y + r.height / 2, width: innerWidth })')
      const overlayView = () => w.contentView.children.find((v) => (v.webContents?.getURL() ?? "").endsWith("overlay.html"))
      const pageView = w.contentView.children.find((v) => v.webContents === page)
      const overlay = overlayView()
      if (!overlay || !pageView) return { missing: !overlay ? "overlay" : "page view" }
      const [o, p] = [overlay.getBounds(), pageView.getBounds()]
      const scale = p.width / box.width
      // In the overlay's coordinates: it covers the page's rect.
      const at = { x: Math.round(p.x - o.x + box.x * scale), y: Math.round(p.y - o.y + box.y * scale) }
      const click = () => {
        for (const type of ["mouseMove", "mouseDown", "mouseUp"])
          overlay.webContents.sendInputEvent({ type, ...at, button: "left", clickCount: 1 })
      }
      // What the overlay forwards to the page (its forward channel), counted here.
      let forwarded = 0
      const count = () => forwarded++
      electron.ipcMain.on("visual-overlay:forward", count)
      click()
      for (let i = 0; i < 200 && engine.control.state(arg.id).control !== "person"; i++) await new Promise((r) => setTimeout(r, 5))
      const control = engine.control.state(arg.id).control
      const before = await page.executeJavaScript("window.__clicks")
      // The person's next click, at once: the overlay set its own "person" mode on the
      // first click and leaves only after its last frame (two frames at least), so it is still there.
      const leaving = overlayView() === overlay
      if (leaving) click()
      await new Promise((r) => setTimeout(r, 600))
      electron.ipcMain.removeListener("visual-overlay:forward", count)
      return { control, leaving, before, forwarded, after: await page.executeJavaScript("window.__clicks") }`,
      { id: sessionID, tab },
    )
    results.push(`${label}: ${JSON.stringify(seen)}`)
    if (seen.missing) problems.push(`${label}: no ${seen.missing} in the window`)
    else if (seen.control !== "person") problems.push(`${label}: the first click did not take over`)
    else if (seen.before !== 0) problems.push(`${label}: the click that took over reached the page`)
    else if (!seen.leaving) problems.push(`${label}: the overlay was gone before the next click, so nothing was tested`)
    else if (seen.forwarded < 1 || seen.after !== 1)
      problems.push(`${label}: the click while the overlay left was lost (${seen.after} clicks on the page)`)
  }
  await main(`engine.takeOver(arg)`, sessionID)
  await pause(1200)
  // Pages the person opened (person-sites.mjs), in real Electron 44: an
  // address they entered, a link they clicked (through a server redirect),
  // what a page's click handler does within the second after the click,
  // Enter in a search box and Enter on a focused link count; a meta refresh,
  // a timer and a script with no click before them, and a space typed in a
  // text box, do not.
  {
    const label = "pages the person opened"
    const seen = await main(
      `const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const { tab } = await engine.browse(arg.id, "new_tab")
      const c = () => engine.web.pages.contents(arg.id, tab)
      const until = async (prefix, ms = 4000) => {
        for (let i = 0; i < ms / 50; i++) {
          if ((c()?.getURL() ?? "").startsWith(prefix)) return true
          await wait(50)
        }
        return false
      }
      // What Electron reports for each main-frame navigation start (the fields person-sites reads).
      const starts = []
      let watched
      const watch = () => {
        if (watched === c() || !c()) return
        watched = c()
        watched.on("did-start-navigation", (details) => {
          if (details.isMainFrame) starts.push({ url: details.url, isSameDocument: details.isSameDocument, keys: Object.keys(details).filter((k) => k !== "frame" && k !== "initiator").sort().join(",") })
        })
      }
      const steps = {}
      await engine.browse(arg.id, "navigate", { tab, url: "https://typed.person.test/p/link" })
      watch()
      steps.typed = await until("https://typed.person.test/p/link")
      await wait(300)
      // A real click on the link (the page's own input path), well after any pane action.
      await wait(1200)
      // What Electron reports for the click (person-sites counts a left mouseUp).
      const mice = []
      const mouse = (_e, m) => { if (m?.type !== "mouseMove") mice.push(m?.type + ":" + m?.button) }
      const click = () => {
        for (const type of ["mouseMove", "mouseDown", "mouseUp"]) c().sendInputEvent({ type, x: 40, y: 40, button: "left", clickCount: 1 })
      }
      c().on("before-mouse-event", mouse)
      click()
      steps.clicked = await until("https://landed.person.test/")
      c().removeListener("before-mouse-event", mouse)
      steps.mouseEvents = mice.join(",")
      // A page whose click handler navigates 300 ms after the click (inside the window).
      await wait(1200)
      await engine.browse(arg.id, "navigate", { tab, url: "https://typed.person.test/p/clicktimer" })
      steps.clickTimerPage = await until("https://typed.person.test/p/clicktimer")
      await wait(1200)
      click()
      steps.clickTimer = await until("https://clicktimer.person.test/")
      // Keys: a space typed in a text box is not a gesture (its page's move is not the person's);
      // Enter in a search box and Enter on a focused link are.
      const key = (keyCode) => {
        c().focus()
        for (const type of ["keyDown", "char", "keyUp"]) c().sendInputEvent({ type, keyCode })
      }
      for (const [page, keyCode, target] of [["/p/typespace", "Space", "https://typespace.person.test/"], ["/p/typeenter", "Enter", "https://searched.person.test/"], ["/p/keylink", "Enter", "https://keylink.person.test/"]]) {
        await wait(1200)
        await engine.browse(arg.id, "navigate", { tab, url: "https://typed.person.test" + page })
        steps[page + " page"] = await until("https://typed.person.test" + page)
        await wait(1200)
        key(keyCode)
        steps[page] = await until(target)
      }
      for (const [page, target] of [["/p/meta", "https://meta.person.test/"], ["/p/timer", "https://timer.person.test/"], ["/p/script", "https://script.person.test/"]]) {
        await wait(1200)
        await engine.browse(arg.id, "navigate", { tab, url: "https://typed.person.test" + page })
        steps[page] = await until(target)
      }
      const sites = engine.web.personSites.of(arg.id)
      await engine.browse(arg.id, "close_tab", { tab })
      await engine.browse(arg.id, "switch_tab", { tab: arg.tab })
      return { steps, sites, starts: starts.slice(0, 3) }`,
      { id: sessionID, tab },
    )
    results.push(`${label}: ${JSON.stringify(seen)}`)
    const want = [
      "https://typed.person.test",
      "https://landed.person.test",
      "https://clicktimer.person.test",
      "https://searched.person.test",
      "https://keylink.person.test",
    ]
    if (Object.values(seen.steps).some((step) => step === false))
      problems.push(`${label}: a page did not load as set up (${JSON.stringify(seen.steps)})`)
    else if (JSON.stringify(seen.sites) !== JSON.stringify(want))
      problems.push(`${label}: recorded ${JSON.stringify(seen.sites)}, expected ${JSON.stringify(want)}`)
  }
  await drawn("back on the person's tab after the person-opened check")
  // The pane hides and shows again under the person's control: the tab leaves the window and comes back.
  await pane(false)
  await pause(800)
  await pane(true)
  await drawn("person's tab, back in the window")

  // The person drags the workspace's pane resizer (the handle at the pane's
  // edge), as they widen the pane: real pointer input in the workspace page.
  const tabBox = () =>
    main(
      `${WINDOW}; const view = w.contentView.children.find((v) => v.webContents?.getURL().startsWith("https://")); return view?.getBounds()`,
    )
  const handleX = async () =>
    main(
      `${WINDOW}; return await w.webContents.executeJavaScript(\`(() => {
        const handles = [...document.querySelectorAll("[data-pane-resizer]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0)
        const best = handles.sort((a, b) => Math.abs(a.x + a.width / 2 - \${arg}) - Math.abs(b.x + b.width / 2 - \${arg}))[0]
        return best && { x: Math.round(best.x + best.width / 2), y: Math.round(best.y + best.height / 2) }
      })()\`)`,
      (await tabBox()).x,
    )
  const drag = async (toX) => {
    const from = await handleX()
    assert.ok(from, "no pane resizer in the workspace")
    await main(
      `${WINDOW}
      const send = (type, x, extra = {}) => w.webContents.sendInputEvent({ type, x, y: arg.y, ...extra })
      send("mouseMove", arg.x)
      send("mouseDown", arg.x, { button: "left", clickCount: 1 })
      for (let i = 1; i <= 10; i++) {
        send("mouseMove", Math.round(arg.x + ((arg.to - arg.x) * i) / 10), { modifiers: ["leftButtonDown"] })
        await new Promise((done) => setTimeout(done, 30))
      }
      send("mouseUp", arg.to, { button: "left", clickCount: 1 })`,
      { ...from, to: toX },
    )
  }
  const contentWidth = await main(`${WINDOW}; return w.getContentSize()[0]`)
  const start = await tabBox()
  const right = start.x + start.width
  for (const width of [900, 1200, 1500, contentWidth - 120]) {
    await drag(right - width)
    await pause(300)
    const box = await tabBox()
    // The pane's page resized: on weston told, not judged (as a window resize).
    await drawn(`person widened the pane to ${box?.width ?? "?"} px`, false, hyprland)
  }
  await windowResizes("person's wide tab")

  // B8: a turn runs (the model streams text; no browser tool) while the person
  // drags the divider. Nothing the turn shows takes the page out of the
  // window: a tooltip kept mounted while closed (and repositioned a frame
  // late as the divider moves) once did, every other frame.
  const turnStarted = await main(
    `${WINDOW}; return await w.webContents.executeJavaScript(\`fetch("/session/" + \${JSON.stringify(arg.session)} + "/prompt_async?directory=" + encodeURIComponent(\${JSON.stringify(arg.dir)}), { method: "POST", headers: { "content-type": "application/json", "x-openscience-directory": \${JSON.stringify(arg.dir)} }, body: JSON.stringify({ parts: [{ type: "text", text: "What is machine learning?" }] }) }).then((r) => r.status)\`)`,
    { session: sessionID, dir: project },
  )
  for (let i = 0; i < 75 && modelStreams.size === 0; i++) await pause(200)
  if (!modelStreams.size) problems.push(`the turn never reached the model (prompt answered ${turnStarted})`)
  await pause(2000)
  // The page's removals from the window, and what the workspace drew over the pane, while dragging.
  await main(
    `${WINDOW}; globalThis.removedDuringTurn = []
    const content = w.contentView
    if (!content.watchedRemovals) {
      content.watchedRemovals = true
      const remove = content.removeChildView.bind(content)
      content.removeChildView = (view) => {
        if (view.webContents?.getURL?.().startsWith("https://")) globalThis.removedDuringTurn?.push(Date.now())
        return remove(view)
      }
    }
    await w.webContents.executeJavaScript(\`(() => {
      const seen = (window.overPane = new Map())
      const selector = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-component="dialog"], [data-component="popover-content"], [data-component="dropdown-menu-content"], [data-component="toast"]'
      const tick = () => {
        if (window.overPane !== seen) return
        const pane = document.querySelector('[data-slot="visual-placeholder"]')?.getBoundingClientRect()
        if (pane) for (const element of document.querySelectorAll(selector)) {
          const box = element.getBoundingClientRect()
          if (box.width <= 0 || box.height <= 0 || box.right <= pane.left || box.left >= pane.right || box.bottom <= pane.top || box.top >= pane.bottom) continue
          const label = (element.getAttribute("role") ?? element.getAttribute("data-component")) + (element.hasAttribute("data-closed") ? " closed" : "") + " opacity " + getComputedStyle(element).opacity + ' "' + (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40) + '"'
          seen.set(label, (seen.get(label) ?? 0) + 1)
        }
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })()\`)`,
  )
  // Before any drag the page is in the window (the turn's own UI covers nothing).
  if (!(await tabBox())) problems.push("a turn running took the page out of the window before any drag")
  // The pane's place from the workspace (the page may be out of the window).
  const paneBox = () =>
    main(
      `${WINDOW}; return await w.webContents.executeJavaScript(\`(() => { const r = document.querySelector('[data-slot="visual-placeholder"]').getBoundingClientRect(); return { x: Math.round(r.left), width: Math.round(r.width) } })()\`)`,
    )
  const wide = await paneBox()
  const dragPane = async (toX) => {
    const pane = await paneBox()
    const from = await main(
      `${WINDOW}; return await w.webContents.executeJavaScript(\`(() => {
        const handles = [...document.querySelectorAll("[data-pane-resizer]")].map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0)
        const best = handles.sort((a, b) => Math.abs(a.x + a.width / 2 - \${arg}) - Math.abs(b.x + b.width / 2 - \${arg}))[0]
        return best && { x: Math.round(best.x + best.width / 2), y: Math.round(best.y + best.height / 2) }
      })()\`)`,
      pane.x,
    )
    assert.ok(from, "no pane resizer in the workspace")
    await main(
      `${WINDOW}
      const send = (type, x, extra = {}) => w.webContents.sendInputEvent({ type, x, y: arg.y, ...extra })
      send("mouseMove", arg.x)
      send("mouseDown", arg.x, { button: "left", clickCount: 1 })
      for (let i = 1; i <= 20; i++) {
        send("mouseMove", Math.round(arg.x + ((arg.to - arg.x) * i) / 20), { modifiers: ["leftButtonDown"] })
        await new Promise((done) => setTimeout(done, 20))
      }
      send("mouseUp", arg.to, { button: "left", clickCount: 1 })`,
      { ...from, to: toX },
    )
  }
  for (const width of [900, wide.width, 1100, wide.width]) {
    await dragPane(wide.x + wide.width - width)
    await pause(200)
  }
  const removed = await main(
    `const removed = globalThis.removedDuringTurn; globalThis.removedDuringTurn = undefined; return removed.length`,
  )
  const over = await main(
    `${WINDOW}; return await w.webContents.executeJavaScript("(() => { const seen = [...window.overPane]; window.overPane = undefined; return seen.map(([label, frames]) => label + ' x' + frames) })()")`,
  )
  results.push(
    `dragging during a turn: the page left the window ${removed} times; over the pane: ${over.join("; ") || "nothing"}`,
  )
  if (removed > 0)
    problems.push(`dragging during a turn took the page out of the window ${removed} times (${over.join("; ")})`)
  await drawn("after dragging during a turn", false, hyprland)
  await main(
    `${WINDOW}; await w.webContents.executeJavaScript(\`fetch("/session/" + \${JSON.stringify(arg.session)} + "/abort?directory=" + encodeURIComponent(\${JSON.stringify(arg.dir)}), { method: "POST", headers: { "x-openscience-directory": \${JSON.stringify(arg.dir)} } }).then((r) => r.status)\`)`,
    { session: sessionID, dir: project },
  )
  await pause(1000)

  // The person's clicks on the page's link: the next page, then another site.
  const click = (y) =>
    main(
      `const contents = engine.web.pages.contents(arg.id, arg.tab)
      for (const type of ["mouseMove", "mouseDown", "mouseUp"]) contents.sendInputEvent({ type, x: 100, y: arg.y, button: "left", clickCount: 1 })`,
      { id: sessionID, tab, y },
    )
  const follow = async (ending, y = 40) => {
    await click(y)
    let loaded = ""
    for (let i = 0; i < 30 && !loaded.endsWith(ending); i++) {
      await pause(200)
      loaded = await main(`return engine.web.pages.contents(arg.id, arg.tab).getURL()`, { id: sessionID, tab })
    }
    results.push(`the person's click loaded ${loaded}`)
    if (!loaded.endsWith(ending)) problems.push(`the person's click on the link did not load ${ending} (${loaded})`)
  }
  await follow("/next")
  await drawn("the next page, pane wide")
  await follow("other.check.test/c")
  await drawn("another site, pane wide")
  // A host that does not resolve: the request is refused, an error page commits.
  await follow("nowhere.invalid/", 160)
  await drawn("an error page (a host that does not resolve)")
  // The pane's back, forward and reload buttons.
  const history = async (action, ending) => {
    await main(`await engine.browse(arg.id, arg.action, { tab: arg.tab })`, { id: sessionID, action, tab })
    let at = ""
    for (let i = 0; i < 30 && !at.endsWith(ending); i++) {
      await pause(200)
      at = await main(`return engine.web.pages.contents(arg.id, arg.tab).getURL()`, { id: sessionID, tab })
    }
    if (!at.endsWith(ending)) problems.push(`${action} did not reach ${ending} (${at})`)
    await drawn(`${action} to ${at}`)
  }
  await history("back", "other.check.test/c")
  await history("forward", "nowhere.invalid/")
  await history("back", "other.check.test/c")
  await history("reload", "other.check.test/c")
  // A target=_blank link the person follows: a new tab, adopted while they are in control.
  const before = (await main(`return engine.web.pages.list(arg).map((t) => t.id)`, sessionID)).length
  await click(100)
  let tabs = []
  for (let i = 0; i < 30 && tabs.length <= before; i++) {
    await pause(200)
    tabs = await main(`return engine.web.pages.list(arg).map((t) => t.url)`, sessionID)
  }
  results.push(`the person's new-tab link: tabs ${tabs.join(", ")}`)
  if (tabs.length <= before) problems.push("the person's target=_blank link opened no tab")
  await drawn("the new tab the person opened")
  // Back to the first tab, as the person's tab strip does.
  await main(`await engine.browse(arg.id, "switch_tab", { tab: arg.tab })`, { id: sessionID, tab })
  await drawn("back on the first tab")
  await drag(right - start.width)
  await pause(300)
  await drawn(`person narrowed the pane back to ${(await tabBox())?.width ?? "?"} px`)
  await main(`engine.handBack(arg)`, sessionID)
  await drawn("handed back, before the agent acts")
  await duringAct("act after the take-over and hand-back", tab, "#two")

  // A visual the agent opens: shown in the pane, out of the window and back,
  // then navigating to its second page (a new document).
  const visuals = path.join(project, "visuals", "check")
  await mkdir(visuals, { recursive: true })
  const page = (title, next) =>
    `<!doctype html><title>${title}</title><body style="margin:0;height:100vh;background:linear-gradient(90deg,#efd,#dfe)">${next ? `<a href="${next}" style="display:block;width:160px;height:40px;background:#cde">Second</a>` : title}</body>`
  await writeFile(path.join(visuals, "index.html"), page("Visual", "second.html"))
  await writeFile(path.join(visuals, "second.html"), page("Second"))
  await command("open", { file: path.join(visuals, "index.html") })
  await pause(2500)
  pick = VISUAL
  rect = undefined
  await drawn("the visual in the pane")
  await pane(false)
  await pause(800)
  await pane(true)
  await drawn("the visual, back in the window")
  await main(
    `const contents = engine.pages.contents(arg)
    await contents.loadURL(new URL("second.html", contents.getURL()).href)`,
    sessionID,
  )
  await drawn("the visual's second page")
  assert.deepEqual(problems, [], `${problems.join("; ")} [${results.join("; ")}]`)
  const dialogs = await readFile(path.join(root, "dialogs.log"), "utf8").catch(() => "")
  assert.equal(dialogs, "", "the app opened a dialog or threw")
  console.log(`PASS the cursor and the page on screen (no Playwright): ${results.join("; ")}`)
} catch (error) {
  failure = error
  const dialogs = await readFile(path.join(root, "dialogs.log"), "utf8").catch(() => "")
  console.log(
    `FAIL the cursor and the page on screen (no Playwright): ${error?.message ?? error}${results.length ? `\nSeen before it: ${results.join("; ")}` : ""}${dialogs ? `\nThe app's dialogs and errors:\n${dialogs}` : ""}`,
  )
} finally {
  // The app gets a moment to quit by itself, then everything goes.
  if (child?.exitCode === null) child.kill("SIGTERM")
  await Promise.race([exited, pause(10_000)])
  stopAll()
  if (weston)
    await Promise.race([
      new Promise((done) => (weston.exitCode === null ? weston.once("exit", done) : done())),
      pause(5000),
    ])
  await rm(root, { recursive: true, force: true })
}
process.exit(failure ? 1 : 0)
