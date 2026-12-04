import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const sidecar = process.env.OPENSCIENCE_DESKTOP_SIDECAR

afterAll(() => {
  if (sidecar === undefined) delete process.env.OPENSCIENCE_DESKTOP_SIDECAR
  else process.env.OPENSCIENCE_DESKTOP_SIDECAR = sidecar
})

test("the packaged build turns on the cookie-encryption fuse", async () => {
  // The builder config refuses to load without a sidecar to package.
  process.env.OPENSCIENCE_DESKTOP_SIDECAR = "/nonexistent/openscience"
  const config = (await import("../../../../frontend/desktop/electron-builder.mjs")).default
  expect(config.electronFuses.enableCookieEncryption).toBe(true)
})

test("the packaged build turns off NODE_OPTIONS and the inspector arguments; running as Node only on macOS, for the updater", async () => {
  // Anyone who can start the app could otherwise run code as it (NODE_OPTIONS=--require,
  // --inspect, ELECTRON_RUN_AS_NODE), with its keychain items and its signature.
  // ELECTRON_RUN_AS_NODE stays on macOS only: the macOS updater runs its detached
  // helper that way (src/updater.mjs launch); updates are macOS-only.
  process.env.OPENSCIENCE_DESKTOP_SIDECAR = "/nonexistent/openscience"
  const config = (await import("../../../../frontend/desktop/electron-builder.mjs")).default
  expect(config.electronFuses).toEqual({
    runAsNode: process.platform === "darwin",
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
  })
})

// A packaged build refuses the switches that open it to a debugger, unless it
// is a check's own test copy (the marker the copy step writes into resources).

test("a packaged build refuses debugger switches on its command line, in every spelling Chromium reads", async () => {
  const { refusedSwitch } = await import("../../../../frontend/desktop/src/launch-switches.mjs")
  for (const arg of [
    "--remote-debugging-port=9222",
    "-remote-debugging-port=9222",
    "--remote-debugging-pipe",
    "--REMOTE-DEBUGGING-PORT=1",
    "--inspect",
    "--inspect=0",
    "--inspect-brk=127.0.0.1:0",
    "--inspect-port=9229",
    "--js-flags=--allow-natives-syntax",
    // Child processes wrapped in any command (a debugger, LD_PRELOAD).
    "--renderer-cmd-prefix=gdb --args",
    "--gpu-launcher=strace",
    "--utility-cmd-prefix=env LD_PRELOAD=/tmp/x.so",
    "--ppapi-plugin-launcher=x",
    // Any program run as Chromium's child processes.
    "--browser-subprocess-path=/tmp/x",
    "--BROWSER-SUBPROCESS-PATH=/tmp/x",
  ])
    expect(refusedSwitch(["/opt/OpenScience/openscience", arg], "linux")).toBe(arg)
  expect(refusedSwitch(["C:\\OpenScience\\openscience.exe", "/remote-debugging-port=1"], "win32")).toBe(
    "/remote-debugging-port=1",
  )
  for (const arg of ["--ozone-platform=wayland", "--password-store=basic", "/home/me/paper.pdf", "-n"])
    expect(refusedSwitch(["/opt/OpenScience/openscience", arg], "linux")).toBeUndefined()
  // The program's own path is not a switch.
  expect(refusedSwitch(["--inspect"], "linux")).toBeUndefined()
})

test("the test-build marker never reaches a package: the build checks its output, and its trust rests on no ASAR integrity", async () => {
  process.env.OPENSCIENCE_DESKTOP_SIDECAR = "/nonexistent/openscience"
  const config = (await import("../../../../frontend/desktop/electron-builder.mjs")).default
  const { TEST_BUILD_MARKER } = await import("../../../../frontend/desktop/src/launch-switches.mjs")
  // The marker lets a copy start with a debugger; it is worth no more than write access to the
  // app's folder only while app.asar may be replaced as freely. Turning ASAR integrity on means
  // revisiting the marker (launch-switches.mjs) first.
  const fuses: Record<string, unknown> = config.electronFuses
  expect(fuses.enableEmbeddedAsarIntegrityValidation).toBeUndefined()
  expect(fuses.onlyLoadAppFromAsar).toBeUndefined()
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-pack-"))
  try {
    const resources = path.join(out, "resources")
    await fs.mkdir(resources)
    const context = { appOutDir: out, packager: { getResourcesDir: (dir: string) => path.join(dir, "resources") } }
    await config.afterPack(context)
    await fs.writeFile(path.join(resources, TEST_BUILD_MARKER), "")
    await expect(config.afterPack(context)).rejects.toThrow(TEST_BUILD_MARKER)
  } finally {
    await fs.rm(out, { recursive: true, force: true })
  }
})

test("only a packaged build refuses, and not a check's test copy; main.mjs runs the guard before anything else", async () => {
  const { launchRefusal, TEST_BUILD_MARKER } = await import("../../../../frontend/desktop/src/launch-switches.mjs")
  const argv = ["/opt/OpenScience/openscience", "--remote-debugging-port=9222"]
  const base = { argv, platform: "linux", resourcesPath: "/opt/OpenScience/resources" }
  expect(launchRefusal({ ...base, packaged: false, exists: () => false })).toBeUndefined()
  expect(launchRefusal({ ...base, packaged: true, exists: () => false })).toContain("--remote-debugging-port=9222")
  const marker = path.join("/opt/OpenScience/resources", TEST_BUILD_MARKER)
  expect(launchRefusal({ ...base, packaged: true, exists: (file: string) => file === marker })).toBeUndefined()
  const main = await Bun.file(new URL("../../../../frontend/desktop/src/main.mjs", import.meta.url)).text()
  expect(main.split("\n").find((line) => line.startsWith("import"))).toBe('import "./launch-guard.mjs"')
  const guard = await Bun.file(new URL("../../../../frontend/desktop/src/launch-guard.mjs", import.meta.url)).text()
  expect(guard).toContain("app.isPackaged")
  expect(guard).toContain("process.exit(")
})

// The checks' test copy of a packaged build: the shipped one is checked, and
// never written to, through a symlink or otherwise.

const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX"
async function fakeBuild(fuses = "0100", count = 9) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-build-"))
  const wire = Buffer.concat([
    Buffer.from("ELF....."),
    Buffer.from(SENTINEL),
    Buffer.from([1, count]),
    Buffer.from(fuses.padEnd(count, "0").slice(0, Math.max(count, fuses.length))),
    Buffer.from("....end"),
  ])
  await fs.writeFile(path.join(dir, "openscience"), wire, { mode: 0o755 })
  await fs.mkdir(path.join(dir, "resources"))
  await fs.writeFile(path.join(dir, "resources", "app.asar"), "asar")
  return dir
}

test("the test copy turns the inspector fuse on in the copy only, and marks the copy as a test build", async () => {
  const { testCopy, fuseWire, FUSE } = await import("../../../../frontend/desktop/script/test-copy.mjs")
  const { TEST_BUILD_MARKER } = await import("../../../../frontend/desktop/src/launch-switches.mjs")
  const shipped = await fakeBuild(process.platform === "darwin" ? "1100" : "0100")
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-copy-"))
  try {
    const copy = await testCopy(shipped, path.join(scratch, "packaged"))
    const bytes = await fs.readFile(path.join(copy, "openscience"))
    expect(String.fromCharCode(bytes[fuseWire(bytes).offset + FUSE.inspect])).toBe("1")
    const original = await fs.readFile(path.join(shipped, "openscience"))
    expect(String.fromCharCode(original[fuseWire(original).offset + FUSE.inspect])).toBe("0")
    expect(await Bun.file(path.join(copy, "resources", TEST_BUILD_MARKER)).exists()).toBe(true)
    expect(await Bun.file(path.join(shipped, "resources", TEST_BUILD_MARKER)).exists()).toBe(false)
    expect((await fs.stat(path.join(copy, "openscience"))).mode & 0o111).toBeTruthy()
  } finally {
    await fs.rm(shipped, { recursive: true, force: true })
    await fs.rm(scratch, { recursive: true, force: true })
  }
})

test("the test copy refuses a shipped build with a fuse on, a short fuse wire, or a symlinked binary or resources", async () => {
  const { testCopy } = await import("../../../../frontend/desktop/script/test-copy.mjs")
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "openscience-copy-"))
  const builds: string[] = []
  const build = async (...args: Parameters<typeof fakeBuild>) => {
    const dir = await fakeBuild(...args)
    builds.push(dir)
    return dir
  }
  let n = 0
  const copy = (dir: string) => testCopy(dir, path.join(scratch, `packaged-${n++}`))
  try {
    await expect(copy(await build("0110"))).rejects.toThrow("the shipped build has the nodeOptions fuse on")
    await expect(copy(await build("0101"))).rejects.toThrow("the shipped build has the inspect fuse on")
    if (process.platform !== "darwin")
      await expect(copy(await build("1100"))).rejects.toThrow("the shipped build has the runAsNode fuse on")
    await expect(copy(await build("010", 3))).rejects.toThrow("fuse wire too short")
    // The binary a symlink: its target (the real build elsewhere) would be written through.
    const linked = await build()
    const real = path.join(scratch, "real-openscience")
    await fs.rename(path.join(linked, "openscience"), real)
    await fs.symlink(real, path.join(linked, "openscience"))
    await expect(copy(linked)).rejects.toThrow("not a plain file")
    // Its resources a symlink: the marker would land in the original.
    const shared = await build()
    const resources = path.join(scratch, "real-resources")
    await fs.rename(path.join(shared, "resources"), resources)
    await fs.symlink(resources, path.join(shared, "resources"))
    await expect(copy(shared)).rejects.toThrow("not a plain folder")
    expect((await fs.readdir(resources)).sort()).toEqual(["app.asar"])
  } finally {
    for (const dir of builds) await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(scratch, { recursive: true, force: true })
  }
})
