import { expect, test } from "bun:test"

test("lists existing macOS windows before the New Window Dock action", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  const dock = source.slice(source.indexOf("function dock()"), source.indexOf("function stop()"))
  expect(dock.indexOf("...entries")).toBeLessThan(dock.indexOf('label: "New Window"'))
})

test("declares UTF-8 for every inline desktop document", async () => {
  const source = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()

  // The splash pages are files now; whatever documents remain inline (the
  // startup error page today) must each carry the charset.
  const documents = source.match(/data:text\/html[^,]*,/g) ?? []
  expect(documents.length).toBeGreaterThan(0)
  for (const document of documents) expect(document).toBe("data:text/html;charset=utf-8,")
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

test("the sidecar receives the visual channel variables only when the engine started", async () => {
  const source = await desktopSource("main.mjs")
  const start = source.slice(source.indexOf("async function start()"), source.indexOf("function respond("))
  const startup = source.slice(source.indexOf("app\n  .whenReady()"), source.indexOf('app.on("activate"'))

  // The engine starts in whenReady, before the sidecar it hands its channel to.
  expect(startup).toContain("state.visual = await startVisualEngine(")
  expect(startup.indexOf("startVisualEngine(")).toBeLessThan(startup.indexOf("await start()"))
  // Started: its own URL and token. Not started: none, not even inherited ones.
  expect(start).toContain(
    "...(state.visual\n          ? {\n              OPENSCIENCE_DESKTOP_VISUAL_URL: state.visual.url,\n              OPENSCIENCE_DESKTOP_VISUAL_TOKEN: state.visual.token,\n            }\n          : { OPENSCIENCE_DESKTOP_VISUAL_URL: undefined, OPENSCIENCE_DESKTOP_VISUAL_TOKEN: undefined }),",
  )
  expect(start.indexOf("...process.env")).toBeLessThan(start.indexOf("OPENSCIENCE_DESKTOP_VISUAL_URL"))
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

test("the engine is gated on Linux, a local window and the renderer sandbox", async () => {
  const index = await desktopSource("visual/index.mjs")
  const main = await desktopSource("main.mjs")
  expect(index).toContain('process.platform === "linux"')
  expect(index).toContain('process.env.OPENSCIENCE_VISUAL_ENGINE === "1"')
  expect(index).toContain('app.commandLine.hasSwitch("no-sandbox")')
  expect(index).toContain("process.env.ELECTRON_DISABLE_SANDBOX === undefined")
  expect(index).toContain("windows.local(window)")
  expect(main).toContain("local: (window) => windows.has(window) && !remoteWindows.has(window)")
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

test("the overlay preload exposes only onCursor, onMode and takeOver", async () => {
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
  expect(Object.keys(exposed.visualOverlay).sort()).toEqual(["onCursor", "onMode", "takeOver"])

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
  expect(Object.keys(listeners).sort()).toEqual(["visual-overlay:cursor", "visual-overlay:mode"])
})

test("the overlay page loads nothing remote and runs only its own hashed script", async () => {
  const html = await desktopSource("visual/overlay.html")
  const csp = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1]
  expect(csp).toBeDefined()
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  expect(scripts).toHaveLength(1)
  const hash = new Bun.CryptoHasher("sha256").update(scripts[0]).digest("base64")
  expect(csp).toBe(`default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'`)
  expect(html).not.toMatch(/\bsrc=|\bhref=|https?:\/\//)
})
