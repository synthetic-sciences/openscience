// The agent cursor and the page as the person's screen shows them, in the app
// launched WITHOUT Playwright. Playwright's Electron driver turns on focus
// emulation in every page it attaches to, which keeps each page visible, so the
// visual smoke cannot see a page or the overlay left hidden (no frames: black,
// no cursor) after it left the window and came back. This check launches the
// app from source itself, drives it through the shell's channel (the agent) and
// a loopback endpoint of its own wrapper (the person's take-over, hand-back and
// the pane's reports), and captures the screen with grim.
//
// Runs only on a Hyprland (Wayland) desktop with grim: Hyprland tells where the
// window is. Elsewhere it says so and exits 0. Its window floats at 40,40.
// Usage: OPENSCIENCE_DESKTOP_SIDECAR=<built CLI> node frontend/desktop/script/visual-screen-check.mjs
// Optional: OPENSCIENCE_VISUAL_SMOKE_SOURCE=<dir>, a patched copy of
// frontend/desktop/src to run instead (to see the check fail).
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"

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
if (process.platform !== "linux" || !process.env.WAYLAND_DISPLAY || !process.env.HYPRLAND_INSTANCE_SIGNATURE) {
  console.log("Screen check skipped: it needs a Hyprland (Wayland) desktop")
  process.exit(0)
}
if (!has("grim") || !has("hyprctl")) {
  console.log("Screen check skipped: grim or hyprctl is not installed")
  process.exit(0)
}
const binary = process.env.OPENSCIENCE_DESKTOP_SIDECAR
if (!binary) throw new Error("Build and set OPENSCIENCE_DESKTOP_SIDECAR first")

const root = await mkdtemp(path.join(os.tmpdir(), "openscience-screen-check-"))
const source = path.join(root, "app")
const project = path.join(root, "project")
await mkdir(project, { recursive: true })
await cp(
  path.resolve(process.env.OPENSCIENCE_VISUAL_SMOKE_SOURCE ?? path.join(desktop, "src")),
  path.join(source, "src"),
  {
    recursive: true,
  },
)
await writeFile(
  path.join(source, "package.json"),
  JSON.stringify({ name: "openscience-screen-check", version: "0.0.0", type: "module", main: "check.mjs" }),
)
const token = randomBytes(16).toString("hex")
// The wrapper: the app from source, plus a loopback endpoint (this token only)
// that runs the check's steps in the main process.
await writeFile(
  path.join(source, "check.mjs"),
  `import electron, { app, shell } from "electron"
import { createServer } from "node:http"
import { writeFileSync } from "node:fs"
shell.openExternal = async () => {}
app.setPath("userData", ${JSON.stringify(path.join(root, "electron"))})
app.setPath("logs", ${JSON.stringify(path.join(root, "logs"))})
const visual = await import("./src/visual/index.mjs")
const AsyncFunction = (async () => {}).constructor
app.whenReady().then(() => {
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
await import("./src/main.mjs")
`,
)

const env = { ...process.env }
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
  OPENSCIENCE_DESKTOP_SIDECAR: path.resolve(binary),
})
const child = spawn(require("electron"), ["--ozone-platform=wayland", source], { env, stdio: "ignore" })
const exited = new Promise((resolve) => child.once("exit", resolve))

let failure
let sidecar
try {
  let control
  for (let i = 0; i < 240 && !control; i++) {
    control = await readFile(path.join(root, "control.json"), "utf8").then(JSON.parse, () => undefined)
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
  // Out of the person's tiling: its own window, by its PID.
  for (const dispatch of [
    ["setfloating", `pid:${child.pid}`],
    ["resizewindowpixel", "exact", "1440", `900,pid:${child.pid}`],
    ["movewindowpixel", "exact", "40", `40,pid:${child.pid}`],
  ])
    execFileSync("hyprctl", ["dispatch", ...dispatch], { stdio: "ignore" })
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
  // Websites answered in memory: a gradient page with two buttons.
  await main(`engine.web.session.protocol.handle("https", async (request) => new Response(
      '<!doctype html><title>Check</title><body style="margin:0;height:100vh;background:linear-gradient(90deg,#fde,#def)"><button id="one" style="position:absolute;left:300px;top:300px;width:160px;height:50px">One</button><button id="two" style="position:absolute;left:100px;top:400px;width:160px;height:50px">Two</button></body>',
      { headers: { "content-type": "text/html; charset=utf-8" } },
    ))
    engine.web.session.resolveHost = async () => ({ endpoints: [{ address: "93.184.215.14", family: "ipv4" }] })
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
  }
  if (!channel) throw new Error("no sidecar with the shell's channel")
  const sites = { origins: ["https://docs.check.test"], domains: [], blocked: [] }
  const command = async (action, args) => {
    const reply = await fetch(`${channel.OPENSCIENCE_DESKTOP_VISUAL_URL}/command`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${channel.OPENSCIENCE_DESKTOP_VISUAL_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sessionID, directory: project, action, args: { ...args, sites } }),
    })
    const body = await reply.json()
    assert.equal(reply.status, 200, `${action} answered ${reply.status}: ${JSON.stringify(body)}`)
    return body.result
  }
  // The pane reported hidden, then shown again where it was (as the workspace reports it).
  let rect
  const pane = (visible) =>
    main(
      `${WINDOW}
      const view = w.contentView.children.find((v) => v.webContents?.getURL().startsWith("https://"))
      const rect = arg.rect ?? view.getBounds()
      engine.report(w, arg.visible ? { sessionID: arg.id, rect, visible: true, occluded: false } : { visible: false, occluded: false })
      return rect`,
      { id: sessionID, visible, rect },
    ).then((value) => (rect = value))

  // The pane as the screen shows it: grim at the window's place, which Hyprland gives.
  let shots = 0
  const screen = async () => {
    const placed = JSON.parse(execFileSync("hyprctl", ["clients", "-j"], { encoding: "utf8" }))
      .filter((client) => client.pid === child.pid)
      .sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1])[0]
    assert.ok(placed, "Hyprland lists no window of the app")
    // The website tab's view, where the pane put it.
    const at = await main(`${WINDOW}; const b = w.getBounds(), c = w.getContentBounds()
      const view = w.contentView.children.find((v) => v.webContents?.getURL().startsWith("https://"))
      if (!view) return undefined
      const r = view.getBounds()
      return { x: c.x - b.x + r.x, y: c.y - b.y + r.y, width: r.width, height: r.height }`)
    assert.ok(at, "the website tab is not in the window")
    const file = path.join(root, `screen-${++shots}.ppm`)
    execFileSync("grim", [
      "-s",
      "1",
      "-t",
      "ppm",
      "-g",
      `${placed.at[0] + at.x},${placed.at[1] + at.y} ${at.width}x${at.height}`,
      file,
    ])
    const bytes = await readFile(file)
    const [, width, height] = bytes.toString("latin1", 0, 40).split(/\s+/)
    const pixels = bytes.subarray(bytes.length - Number(width) * Number(height) * 3)
    let dark = 0
    let cursor = 0
    for (let i = 0; i + 2 < pixels.length; i += 3) {
      const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]]
      if (r < 30 && g < 30 && b < 30) dark++
      // The cursor's arrow and ring, #4f8cff.
      if (Math.abs(r - 0x4f) < 30 && Math.abs(g - 0x8c) < 30 && b > 220) cursor++
    }
    return { dark: Number((dark / (pixels.length / 3)).toFixed(3)), cursor }
  }
  const results = []
  // Every step runs; the problems are told together at the end.
  const problems = []
  // During the act: the cursor has glided (250 ms) and pauses (500 ms) before the click.
  const duringAct = async (label, tab, selector) => {
    const running = command("browser_act", { tab, selector, act: { kind: "click", label: "Click" } })
    await pause(450)
    const seen = await screen()
    await running
    results.push(`${label}: ${seen.cursor} cursor px, ${seen.dark} dark`)
    if (seen.dark >= 0.5) problems.push(`${label}: the page is black on screen (${seen.dark} dark)`)
    if (seen.cursor === 0) problems.push(`${label}: no cursor on screen`)
  }
  const drawn = async (label) => {
    await pause(1200)
    const seen = await screen()
    results.push(`${label}: ${seen.dark} dark`)
    if (seen.dark >= 0.5) problems.push(`${label}: the page is black on screen (${seen.dark} dark)`)
  }

  const { tab } = await command("browser_open", { url: "https://docs.check.test/a" })
  await pause(2500)
  await duringAct("first act", tab, "#one")
  await main(`engine.takeOver(arg)`, sessionID)
  await pause(1200)
  // The pane hides and shows again under the person's control: the tab leaves the window and comes back.
  await pane(false)
  await pause(800)
  await pane(true)
  await drawn("person's tab, back in the window")
  await main(`engine.handBack(arg)`, sessionID)
  await pause(800)
  await duringAct("act after the take-over and hand-back", tab, "#two")
  assert.deepEqual(problems, [], `${problems.join("; ")} [${results.join("; ")}]`)
  console.log(`PASS the cursor and the page on screen (grim, no Playwright): ${results.join("; ")}`)
} catch (error) {
  failure = error
  console.log(`FAIL the cursor and the page on screen (grim, no Playwright): ${error?.message ?? error}`)
} finally {
  if (child.exitCode === null) child.kill("SIGTERM")
  await Promise.race([exited, pause(10_000)])
  if (child.exitCode === null) child.kill("SIGKILL")
  // The app's own sidecar, if it outlived the app.
  if (sidecar)
    try {
      process.kill(sidecar, "SIGKILL")
    } catch {}
  await rm(root, { recursive: true, force: true })
}
process.exit(failure ? 1 : 0)
