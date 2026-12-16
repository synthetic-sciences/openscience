import { expect, test } from "bun:test"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { browserMode, visualEnvironment, workspaceBridge } from "../../../../frontend/desktop/src/visual/launch.mjs"

test("lists existing macOS windows before the New Window Dock action", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const dock = source.slice(source.indexOf("function dock()"), source.indexOf("function stop()"))
  expect(dock.indexOf("...entries")).toBeLessThan(dock.indexOf('label: "New Window"'))
})

test("only the local startup error page can ask the shell to restart or copy its diagnostic", async () => {
  const preload = new Function("require", "location", await desktopSource("splash/preload.cjs"))
  const calls: string[][] = []
  const exposed: Record<string, Record<string, () => Promise<void>>> = {}
  const electron = {
    contextBridge: {
      exposeInMainWorld(key: string, value: Record<string, () => Promise<void>>) {
        exposed[key] = value
      },
    },
    ipcRenderer: { invoke: async (...args: string[]) => void calls.push(args) },
  }
  preload(() => electron, new URL("https://example.org/?state=failure"))
  preload(() => electron, new URL("file:///other.html?state=failure"))
  preload(() => electron, new URL("file:///splash.html?state=start"))
  expect(exposed).toEqual({})
  preload(() => electron, new URL("file:///splash.html?state=failure"))
  expect(Object.keys(exposed.startupRecovery).sort()).toEqual(["copy", "details", "quit", "restart"])
  await exposed.startupRecovery.copy()
  await exposed.startupRecovery.restart()
  expect(calls).toEqual([
    ["openscience:startup", "copy"],
    ["openscience:startup", "restart"],
  ])
})

test("records what the workspace painted before the quit path tears the windows down", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const stop = source.slice(source.indexOf("function stop()"), source.indexOf("function applicationMenu()"))

  // `window.destroy()` skips `close`, so the close-time write never runs on a
  // quit; the read has to happen while the renderers are still answering.
  expect(stop.indexOf("rememberAppearance(window)")).toBeGreaterThan(-1)
  expect(stop.indexOf("rememberAppearance(window)")).toBeLessThan(stop.indexOf("window.destroy()"))
  // The renderer's own signal that the theme or scheme moved mid-session.
  expect(source).toContain('window.webContents.on("did-change-theme-color"')
  expect(source).toContain('nativeTheme.on("updated"')
})

test("desktop sidecar inherits the terminal's OpenScience root selectors unchanged", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const begin = source.indexOf("async function start()")
  const end = source.indexOf("function stop()")

  expect(begin).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(begin)
  const start = source.slice(begin, end)

  expect(start).toContain("...process.env")
  expect(start).toContain("cwd: workspace")
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "OPENSCIENCE_DATA_DIR", "OPENSCIENCE_CONFIG_DIR"]) {
    expect(start).not.toContain(`${key}:`)
  }
})

test("wires the packaged macOS shell to the authenticated desktop updater", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const updater = await Bun.file(new URL("../../../../frontend/desktop/src/updater.mjs", import.meta.url)).text()
  const helper = await Bun.file(new URL("../../../../frontend/desktop/src/update-helper.mjs", import.meta.url)).text()
  const workspace = await Bun.file(new URL("../../../../frontend/workspace/src/app.tsx", import.meta.url)).text()
  const config = await Bun.file(new URL("../../../../frontend/desktop/electron-builder.mjs", import.meta.url)).text()
  const install = await Bun.file(new URL("../../src/installation/index.ts", import.meta.url)).text()

  expect(config).toContain('target: ["dmg", "zip"]')
  expect(source).toContain("OPENSCIENCE_DESKTOP_UPDATE_URL")
  expect(source).toContain("OPENSCIENCE_DESKTOP_UPDATE_TOKEN")
  expect(source).toContain("stageUpdate(version")
  expect(source).toContain('input.action === "stage"')
  expect(source).toContain('input.action !== "apply"')
  expect(source).toContain("await applyUpdate(update")
  expect(source).toContain("await acknowledgeUpdateHealth()")
  expect(source).toContain("await acknowledgeUpdateFailure(error, safeBeforeRuntime)")
  expect(source).toContain("new URL(value).origin === new URL(state.address).origin")
  expect(source).not.toContain("url.startsWith(state.address)")
  expect(source.indexOf("await acknowledgeUpdatePending()")).toBeLessThan(source.indexOf("await updates()"))
  expect(source.indexOf("await createWindow()")).toBeLessThan(source.indexOf("await acknowledgeUpdateHealth()"))
  expect(workspace.indexOf("<DesktopReadySignal />")).toBeLessThan(workspace.indexOf("<DesktopOnboarding>"))
  expect(source).toContain("if (updateFailure)")
  expect(source).toContain("await state.updateTask?.catch")
  expect(source).toContain("await discardUpdate(recovered)")
  expect(updater).toContain("source=Notarized Developer ID")
  expect(helper).toContain("source=Notarized Developer ID")
  expect(updater).not.toContain('"/usr/bin/xcrun"')
  expect(helper).not.toContain('"/usr/bin/xcrun"')
  expect(helper).toContain("await stopUnhealthy(payload, health.process_identity)")
  expect(helper).toContain("health.safe_to_terminate === true")
  expect(helper).toContain('process.env.NODE_ENV === "test" && process.env.OPENSCIENCE_UPDATE_SKIP_LAUNCH')
  expect(helper).toContain("await atomicSwap(payload, swapper, oldIdentity, newIdentity)")
  expect(install).toContain('return "desktop" as const')
  expect(install).toContain("Authorization: `Bearer ${token}`")
  expect(install).toContain("stageDesktopUpdate(target)")
  expect(install).toContain('{ action: "apply", version: target }')
})

test("publishes terminal update health only after supervised startup reconciliation", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const acknowledge = source.slice(
    source.indexOf("async function acknowledgeUpdateHealth()"),
    source.indexOf("async function acknowledgeUpdatePending()"),
  )
  const startup = source.slice(source.indexOf("      await start()"), source.indexOf("      splash.destroy()"))

  expect(acknowledge.indexOf("await proveServiceHealth()")).toBeLessThan(
    acknowledge.indexOf("await reconcileCurrentUpdate(true)"),
  )
  expect(acknowledge.indexOf("await reconcileCurrentUpdate(true)")).toBeLessThan(
    acknowledge.indexOf("await writeUpdateHealth("),
  )
  expect(startup).toContain("await acknowledgeUpdateHealth()")
  expect(startup).not.toContain("await reconcileCurrentUpdate(true)")
})

const desktopSource = (name: string) =>
  Bun.file(new URL(`../../../../frontend/desktop/src/${name}`, import.meta.url)).text()

test("the running sidecar gets only the current browser channel and partition", () => {
  const inherited = {
    OPENSCIENCE_DESKTOP_VISUAL_MODE: "full",
    OPENSCIENCE_DESKTOP_VISUAL_URL: "stale",
    OPENSCIENCE_DESKTOP_VISUAL_TOKEN: "stale",
    OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: "stale",
  }
  const data = path.join("workspace", "profile")
  const off = { ...inherited, ...visualEnvironment(undefined, data) }
  expect(Object.values(off).every((value) => value === undefined)).toBe(true)
  for (const mode of ["full", "web"]) {
    const engine = { mode, url: "http://127.0.0.1:1234", token: "local-channel", stop: () => {} }
    expect({ ...inherited, ...visualEnvironment(engine, data) }).toEqual({
      OPENSCIENCE_DESKTOP_VISUAL_MODE: mode,
      OPENSCIENCE_DESKTOP_VISUAL_URL: engine.url,
      OPENSCIENCE_DESKTOP_VISUAL_TOKEN: engine.token,
      OPENSCIENCE_DESKTOP_VISUAL_PARTITIONS: path.join(data, "Partitions"),
    })
  }
})

test("the browser channel opens before the sidecar starts and closes after it drains", async () => {
  const source = await desktopSource("main.mjs")
  const startup = source.slice(source.indexOf("app\n  .whenReady()"), source.indexOf('app.on("activate"'))

  // The engine starts in whenReady, before the sidecar it hands its channel to.
  expect(startup).toContain("state.visual = await startVisualEngine(")
  expect(startup.indexOf("startVisualEngine(")).toBeLessThan(startup.indexOf("await start()"))
  // Quitting closes the engine once the sidecar no longer needs it.
  const stop = source.slice(source.indexOf("function stop()"), source.indexOf("function applicationMenu()"))
  expect(stop.indexOf("await drainService()")).toBeLessThan(stop.indexOf("state.visual?.stop()"))
  expect(stop.indexOf("state.visual?.stop()")).toBeLessThan(stop.indexOf("app.exit(0)"))
})

test("the visual scheme is registered at load, before the app is ready", async () => {
  const source = await desktopSource("main.mjs")
  const register = source.indexOf("\nregisterVisualScheme(protocol)\n")
  expect(register).toBeGreaterThan(-1)
  expect(register).toBeLessThan(source.indexOf("app\n  .whenReady()"))
  expect(source).toContain('import { registerVisualScheme } from "./visual/session.mjs"')
})

test("the sandbox is required even for the developer override, and native files need a separate probe", () => {
  for (const platform of ["linux", "darwin", "win32", "freebsd"]) {
    expect(browserMode(platform, true, { OPENSCIENCE_VISUAL_ENGINE: "1" })).toBeUndefined()
    expect(browserMode(platform, false, { ELECTRON_DISABLE_SANDBOX: "" })).toBeUndefined()
    expect(browserMode(platform, false, { OPENSCIENCE_VISUAL_ENGINE: "0" })).toBeUndefined()
    expect(browserMode(platform, false, { OPENSCIENCE_VISUAL_ENGINE: "1" })).toBe(platform === "linux" ? "full" : "web")
  }
  expect(browserMode("linux", false, {})).toBe("full")
  expect(browserMode("win32", false, {})).toBe("web")
  expect(browserMode("darwin", false, {})).toBe("web")
  expect(browserMode("freebsd", false, {})).toBeUndefined()
})

test("the last workspace window closing quits, though the hidden visual host window remains", async () => {
  const source = await desktopSource("main.mjs")
  const closed = source.slice(
    source.indexOf('window.on("closed"'),
    source.indexOf("window.webContents.setWindowOpenHandler"),
  )
  expect(closed).toContain(
    'if (!windows.size && process.platform !== "darwin" && !state.exiting && state.visual && state.started) app.quit()',
  )
})

test("a first load that fails keeps its error box: closing quits only once the engine runs and startup has finished", async () => {
  const source = await desktopSource("main.mjs")
  expect(source).toContain("  started: false,")
  const ready = source.slice(
    source.indexOf("state.visual = await startVisualEngine("),
    source.indexOf("} catch (error) {", source.indexOf("state.visual = await startVisualEngine(")),
  )
  // Set last, after the window loaded and the splash is gone, and nowhere else.
  expect(ready.trimEnd().endsWith("splash.destroy()\n      state.started = true")).toBe(true)
  expect(source.match(/state\.started = /g)).toHaveLength(1)
  // The failure path still shows the error box and exits 1.
  const failure = source.slice(source.indexOf("state.started = true"))
  expect(failure.indexOf('dialog.showErrorBox("OpenScience could not start", message)')).toBeGreaterThan(-1)
  expect(failure.indexOf("app.exit(1)")).toBeGreaterThan(-1)
})

test("the overlay preload exposes only onCursor, onMode, onFreeze, stillShown, takeOver and forward", async () => {
  const source = await desktopSource("visual/overlay-preload.cjs")
  const exposed: Record<string, any> = {}
  const sent: unknown[][] = []
  const listeners: Record<string, (...args: unknown[]) => void> = {}
  const electron = {
    contextBridge: { exposeInMainWorld: (key: string, value: unknown) => (exposed[key] = value) },
    ipcRenderer: {
      send: (...args: unknown[]) => sent.push(args),
      on: (channel: string, listener: (...args: unknown[]) => void) => (listeners[channel] = listener),
    },
  }
  new Function("require", source)((name: string) => {
    if (name !== "electron") throw new Error(`unexpected require ${name}`)
    return electron
  })
  expect(Object.keys(exposed)).toEqual(["visualOverlay"])
  expect(Object.keys(exposed.visualOverlay).sort()).toEqual([
    "forward",
    "onCursor",
    "onFreeze",
    "onMode",
    "stillShown",
    "takeOver",
  ])

  exposed.visualOverlay.takeOver("ignored", "arguments")
  expect(sent).toEqual([["visual-overlay:take-over"]])

  // The callbacks receive the payload only, never the IPC event (it carries the sender).
  const cursor: unknown[][] = []
  const mode: unknown[][] = []
  exposed.visualOverlay.onCursor((...args: unknown[]) => cursor.push(args))
  exposed.visualOverlay.onMode((...args: unknown[]) => mode.push(args))
  listeners["visual-overlay:cursor"]({ sender: "event" }, { label: "x", box: { x: 1, y: 2, width: 3, height: 4 } })
  listeners["visual-overlay:mode"]({ sender: "event" }, "agent")
  expect(cursor).toEqual([[{ label: "x", box: { x: 1, y: 2, width: 3, height: 4 } }]])
  expect(mode).toEqual([["agent"]])
  const freeze: unknown[][] = []
  exposed.visualOverlay.onFreeze((...args: unknown[]) => freeze.push(args))
  listeners["visual-overlay:freeze"]({ sender: "event" }, { token: 3, data: "aW1hZ2U=" })
  expect(freeze).toEqual([[{ token: 3, data: "aW1hZ2U=" }]])
  // The still is reported drawn by its token only.
  exposed.visualOverlay.stillShown(3, "ignored")
  expect(sent.at(-1)).toEqual(["visual-overlay:still", 3])
  // The person's pointer on a leaving overlay: the payload only (the shell checks it).
  exposed.visualOverlay.forward({ type: "mouseDown", x: 1, y: 2 }, "ignored")
  expect(sent.at(-1)).toEqual(["visual-overlay:forward", { type: "mouseDown", x: 1, y: 2 }])
  expect(Object.keys(listeners).sort()).toEqual([
    "visual-overlay:cursor",
    "visual-overlay:freeze",
    "visual-overlay:mode",
  ])
})

test("the overlay page loads nothing remote and runs only its own hashed script", async () => {
  const html = await desktopSource("visual/overlay.html")
  const csp = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1]
  expect(csp).toBeDefined()
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  expect(scripts).toHaveLength(1)
  const hash = new Bun.CryptoHasher("sha256").update(scripts[0]).digest("base64")
  // Images from data: only, for the still of the page (a screenshot the shell sends).
  expect(csp).toBe(`default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${hash}'`)
  expect(html).not.toMatch(/\bsrc=|\bhref=|https?:\/\//)
})

test("visual IPC handlers refuse remote windows and subframes", async () => {
  const { localWorkspaceSender } = await import("../../../../frontend/desktop/src/local-sender.mjs")
  const local = { name: "local" }
  const remote = { name: "remote" }
  const workspace = { mainFrame: { url: "http://127.0.0.1:4096/project/session/ses_a" } }
  const remoteContents = { mainFrame: { url: "https://lab.example/project" } }
  const options = {
    windowOf: (contents: unknown) =>
      contents === workspace ? local : contents === remoteContents ? remote : undefined,
    isLocal: (window: unknown) => window === local,
    isLocalURL: (url: string) => url.startsWith("http://127.0.0.1:4096/"),
  }
  const event = (sender: any, frame = sender.mainFrame) => ({ sender, senderFrame: frame })
  expect(localWorkspaceSender(event(workspace), options)).toBe(local)
  // A remote workspace window, a subframe, a page navigated away, a stranger.
  expect(localWorkspaceSender(event(remoteContents), options)).toBeUndefined()
  expect(localWorkspaceSender(event(workspace, { url: workspace.mainFrame.url }), options)).toBeUndefined()
  const away = { mainFrame: { url: "https://elsewhere.example/" } }
  expect(localWorkspaceSender(event(away), { ...options, windowOf: () => local })).toBeUndefined()
  expect(localWorkspaceSender(event({ mainFrame: workspace.mainFrame }), options)).toBeUndefined()
  expect(localWorkspaceSender({ sender: workspace, senderFrame: null }, options)).toBeUndefined()

  // Every workspace channel in the shell goes through that one check first.
  const source = await desktopSource("main.mjs")
  expect(source).toContain(
    "const workspaceSender = (event) =>\n  localWorkspaceSender(event, {\n    windowOf: (contents) => BrowserWindow.fromWebContents(contents),\n    isLocal: (window) => windows.has(window) && !remoteWindows.has(window),\n    isLocalURL: localNavigation,\n  })",
  )
  const handlers = [
    ...source.matchAll(
      /ipcMain\.(handle|on)\("(openscience:[a-z-]+)", (?:async )?\(event(?:, [^)]*)?\) => \{\n(.*)\n(.*)\n/g,
    ),
  ]
  expect(handlers.map((match) => match[2]).sort()).toEqual([
    "openscience:browser-menu",
    "openscience:browser-profile",
    "openscience:browser-select-profile",
    "openscience:browser-sign-out",
    "openscience:browser-web",
    "openscience:open-workspace",
    "openscience:visual-control",
    "openscience:visual-export",
    "openscience:visual-open",
    "openscience:visual-report",
  ])
  for (const [, , , first, second] of handlers) {
    expect(first.trim()).toBe("const owner = workspaceSender(event)")
    expect(second.trim()).toMatch(/^if \(!owner(?: \|\| !state\.visual)?\) (?:throw new Error\(|return$)/)
  }
  // No other route into the shell for these channels.
  expect(source.match(/"openscience:visual-[a-z]+"/g)?.sort()).toEqual([
    '"openscience:visual-control"',
    '"openscience:visual-export"',
    '"openscience:visual-open"',
    '"openscience:visual-report"',
  ])
})

test("zoom menu items act on the workspace webContents, not the focused page", async () => {
  const source = await desktopSource("main.mjs")
  const menu = source
    .slice(source.indexOf("function applicationMenu()"), source.indexOf("async function createWindow("))
    .replace(/\s+/g, " ")
  // Roles act on the focused webContents, which can be a visual page.
  expect(menu).not.toMatch(/role: "(?:resetZoom|zoomIn|zoomOut)"/)
  for (const [label, accelerator, step] of [
    ["Actual Size", "CommandOrControl+0", "0"],
    ["Zoom In", "CommandOrControl+Plus", "0.5"],
    ["Zoom Out", "CommandOrControl+-", "-0.5"],
  ])
    expect(menu).toContain(
      `label: "${label}", accelerator: "${accelerator}", click: (_item, window) => zoomWorkspace(window, ${step})`,
    )
  const zoom = source.slice(source.indexOf("function zoomWorkspace("), source.indexOf("function applicationMenu()"))
  expect(zoom).toContain("if (!window || window.isDestroyed() || !windows.has(window)) return")
  expect(zoom).toContain("const contents = window.webContents")
  expect(zoom).toContain("contents.setZoomLevel(step === 0 ? 0 : contents.getZoomLevel() + step)")
})

function loadPreload(source: string, argv: string[]) {
  const exposed: Record<string, any> = {}
  const calls: unknown[][] = []
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const electron = {
    contextBridge: { exposeInMainWorld: (key: string, value: unknown) => (exposed[key] = value) },
    ipcRenderer: {
      invoke: (...args: unknown[]) => (calls.push(["invoke", ...args]), Promise.resolve("answer")),
      send: (...args: unknown[]) => calls.push(["send", ...args]),
      on: (channel: string, listener: (...args: unknown[]) => void) => listeners.set(channel, listener),
      removeListener: (channel: string, listener: unknown) => {
        if (listeners.get(channel) === listener) listeners.delete(channel)
      },
    },
    webFrame: { getZoomFactor: () => 1.5 },
  }
  new Function("require", "process", source)(
    (name: string) => {
      if (name !== "electron") throw new Error(`unexpected require ${name}`)
      return electron
    },
    { argv },
  )
  return { exposed, calls, listeners }
}

test("the workspace preload exposes the visual bridge only when the engine runs", async () => {
  const source = await desktopSource("preload.cjs")
  const off = loadPreload(source, ["electron"])
  expect(Object.keys(off.exposed.openscienceDesktop)).toEqual(["openWorkspace"])

  const on = loadPreload(source, ["electron", "--openscience-visual-engine"])
  const visual = on.exposed.openscienceDesktop.visual
  expect(Object.keys(visual).sort()).toEqual([
    "browserMenu",
    "control",
    "exportAs",
    "onState",
    "open",
    "profile",
    "report",
    "selectProfile",
    "signOut",
    "tracing",
    "web",
    "websitesOnly",
    "zoomFactor",
  ])
  // The pane's reports carry their trace only while the shell's trace is on.
  expect(visual.tracing()).toBe(false)
  expect(visual.websitesOnly).toBe(false)
  const traced = loadPreload(source, ["electron", "--openscience-visual-engine", "--openscience-visual-trace"])
  expect(traced.exposed.openscienceDesktop.visual.tracing()).toBe(true)
  visual.report({ sessionID: "ses_a", visible: false, occluded: false })
  await visual.control("ses_a", "switch_tab", "/p/visuals/a/index.html")
  await visual.open("ses_a", "/p", "/p/visuals/a/index.html")
  await visual.exportAs("ses_a", "png")
  await visual.web("ses_a", "navigate", { tab: "w1", url: "https://example.org/" })
  const menu = { x: 140, y: 36, groups: [[{ label: "Find in page", enabled: true }]] }
  expect(await visual.browserMenu(menu)).toBe("answer")
  await visual.browserMenu(null)
  await visual.signOut()
  await visual.profile()
  await visual.selectProfile("work")
  expect(on.calls).toEqual([
    ["send", "openscience:visual-report", { sessionID: "ses_a", visible: false, occluded: false }],
    ["invoke", "openscience:visual-control", "ses_a", "switch_tab", "/p/visuals/a/index.html"],
    ["invoke", "openscience:visual-open", "ses_a", "/p", "/p/visuals/a/index.html"],
    ["invoke", "openscience:visual-export", "ses_a", "png", undefined],
    ["invoke", "openscience:browser-web", "ses_a", "navigate", { tab: "w1", url: "https://example.org/" }],
    ["invoke", "openscience:browser-menu", menu],
    ["invoke", "openscience:browser-menu", null],
    ["invoke", "openscience:browser-sign-out"],
    ["invoke", "openscience:browser-profile"],
    ["invoke", "openscience:browser-select-profile", "work"],
  ])
  expect(visual.zoomFactor()).toBe(1.5)

  // The callback receives the state only, never the IPC event (it carries the sender).
  const states: unknown[][] = []
  const stop = visual.onState((...args: unknown[]) => states.push(args))
  on.listeners.get("openscience:visual-state")!({ sender: "event" }, { sessionID: "ses_a" })
  expect(states).toEqual([[{ sessionID: "ses_a" }]])
  stop()
  expect(on.listeners.has("openscience:visual-state")).toBe(false)
})

test("remote windows never receive a preload or browser arguments, even when tracing", () => {
  const remote = { partition: "remote" }
  for (const mode of ["full", "web", undefined]) {
    const options = workspaceBridge(remote, mode, true)
    expect(options).toEqual({ session: remote })
    expect(options.session).toBe(remote)
  }
})

test("a local window receives only the browser capabilities the shell enables", async () => {
  for (const mode of ["full", "web", undefined]) {
    for (const trace of [true, false]) {
      const prefs = workspaceBridge(undefined, mode, trace)
      expect(prefs.preload).toBe(
        fileURLToPath(new URL("../../../../frontend/desktop/src/preload.cjs", import.meta.url)),
      )
      const source = await Bun.file(prefs.preload!).text()
      const local = loadPreload(source, ["electron", ...(prefs.additionalArguments ?? [])])
      const bridge = local.exposed.openscienceDesktop.visual
      if (!mode) {
        expect(bridge).toBeUndefined()
        expect(prefs.additionalArguments).toBeUndefined()
        continue
      }
      expect(bridge.tracing()).toBe(trace)
      expect(bridge.websitesOnly).toBe(mode === "web")
      await bridge.control("ses_a", "forget")
      expect(local.calls).toEqual([["invoke", "openscience:visual-control", "ses_a", "forget", undefined]])
    }
  }
})
