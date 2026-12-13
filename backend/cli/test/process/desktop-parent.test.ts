import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DesktopParent } from "../../src/process/desktop-parent"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("desktop parent binding", () => {
  test("a non-serve launch deletes OPENSCIENCE_DESKTOP_VISUAL_* from the process env", () => {
    const env: NodeJS.ProcessEnv = {
      OPENSCIENCE_DESKTOP_PARENT_PID: "42",
      OPENSCIENCE_DESKTOP_PARENT_TOKEN: "a".repeat(48),
      OPENSCIENCE_DESKTOP_VISUAL_URL: "http://127.0.0.1:5000",
      OPENSCIENCE_DESKTOP_VISUAL_TOKEN: "f".repeat(64),
      SAFE_VALUE: "kept",
    }
    DesktopParent.launch({
      env,
      argv: ["/path/to/openscience", "/path/to/openscience", "run"],
      parent: () => 41,
    })
    expect(env).toEqual({ SAFE_VALUE: "kept" })
  })

  test("limits inherited desktop authority to the Electron-owned serve process", () => {
    const env: NodeJS.ProcessEnv = {
      OPENSCIENCE_DESKTOP_PARENT_PID: "42",
      OPENSCIENCE_DESKTOP_PARENT_TOKEN: "a".repeat(48),
      OPENSCIENCE_DESKTOP_PARENT_RUNTIME_RECEIPT: "/tmp/runtime.json",
      OPENSCIENCE_DESKTOP_UPDATE_TOKEN: "update-capability",
      OPENSCIENCE_DESKTOP_UPDATE_URL: "http://127.0.0.1:4096/update",
      SAFE_VALUE: "kept",
    }
    expect(
      DesktopParent.launch({
        env,
        argv: ["/path/to/openscience", "/path/to/openscience", "__openscience_darwin_responsibility_launcher__"],
        parent: () => 41,
      }),
    ).toBeUndefined()
    expect(env).toEqual({ SAFE_VALUE: "kept" })

    expect(() =>
      DesktopParent.launch({
        env: {
          OPENSCIENCE_DESKTOP_PARENT_PID: "42",
          OPENSCIENCE_DESKTOP_PARENT_TOKEN: "b".repeat(48),
        },
        argv: ["/path/to/openscience", "/path/to/openscience", "serve"],
        parent: () => 41,
      }),
    ).toThrow("not launched by its bound parent")
  })

  test("signals exact parent loss and rejects forged launch bindings", async () => {
    let parent = 42
    using watcher = DesktopParent.watch({
      env: {
        OPENSCIENCE_DESKTOP_PARENT_PID: "42",
        OPENSCIENCE_DESKTOP_PARENT_TOKEN: "a".repeat(48),
      },
      parent: () => parent,
      intervalMs: 1,
    })
    expect(watcher?.pid).toBe(42)
    parent = 1
    await watcher?.exited

    expect(() =>
      DesktopParent.watch({
        env: {
          OPENSCIENCE_DESKTOP_PARENT_PID: "42",
          OPENSCIENCE_DESKTOP_PARENT_TOKEN: "b".repeat(48),
        },
        parent: () => 41,
      }),
    ).toThrow("not launched by its bound parent")
  })

  test("a closed output pipe drops later writes and ends the sidecar as a lost parent does", async () => {
    const written: string[] = []
    const output = () =>
      Object.assign(new EventEmitter(), {
        write(chunk: unknown) {
          written.push(String(chunk))
          return true
        },
      })
    const streams = [output(), output()]
    using watcher = DesktopParent.watch({
      env: { OPENSCIENCE_DESKTOP_PARENT_PID: "42", OPENSCIENCE_DESKTOP_PARENT_TOKEN: "c".repeat(48) },
      parent: () => 42,
      intervalMs: 60_000,
      streams: streams as any,
    })
    streams[1].write("before")
    streams[1].emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
    await watcher?.exited
    streams[0].write("after")
    streams[1].write("after")
    expect(written).toEqual(["before"])
  })

  test("a sidecar whose stderr pipe closes stops instead of spinning on EPIPE", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "openscience-desktop-pipe-"))
    roots.push(root)
    const marker = path.join(root, "out")
    const script = path.join(root, "child.ts")
    // The uncaught-exception logger writes to stderr, as the CLI's does with --print-logs.
    await writeFile(
      script,
      `import { appendFileSync } from "node:fs"
import { DesktopParent } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/process/desktop-parent"))}
let failures = 0
process.on("uncaughtException", () => {
  failures++
  process.stderr.write("exception\\n")
})
using parent = DesktopParent.watch({ parent: () => Number(process.env.OPENSCIENCE_DESKTOP_PARENT_PID), intervalMs: 60_000 })
const timer = setInterval(() => process.stderr.write("log line\\n"), 5)
await parent!.exited
clearInterval(timer)
appendFileSync(${JSON.stringify(marker)}, "exited " + failures)
process.exit(0)
`,
    )
    const child = spawn(process.execPath, [script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OPENSCIENCE_DESKTOP_PARENT_PID: String(process.pid),
        OPENSCIENCE_DESKTOP_PARENT_TOKEN: "d".repeat(48),
      },
    })
    child.stderr!.once("data", () => {
      child.stderr!.destroy()
      child.stdout!.destroy()
    })
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve))
    expect(code).toBe(0)
    expect(await readFile(marker, "utf8")).toBe("exited 0")
  }, 15_000)

  test.skipIf(process.platform === "darwin")("refuses the macOS-only runtime receipt on other platforms", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "openscience-desktop-parent-"))
    roots.push(root)
    const token = "e".repeat(48)
    const receipt = path.join(root, `runtime-${token}.json`)
    expect(() =>
      DesktopParent.watch({
        env: {
          OPENSCIENCE_DESKTOP_PARENT_PID: "42",
          OPENSCIENCE_DESKTOP_PARENT_TOKEN: "f".repeat(48),
          OPENSCIENCE_DESKTOP_PARENT_RUNTIME_RECEIPT: receipt,
          OPENSCIENCE_DESKTOP_PARENT_UPDATE_TOKEN: token,
          OPENSCIENCE_DESKTOP_PARENT_UPDATE_VERSION: "9.8.7",
        },
        parent: () => 42,
        intervalMs: 1,
      }),
    ).toThrow("only supported on macOS")
    expect(await Bun.file(receipt).exists()).toBe(false)
  })

  test.skipIf(process.platform !== "darwin")(
    "writes a durable update runtime receipt before the full CLI adopts the parent guard",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "openscience-desktop-parent-"))
      roots.push(root)
      const token = "c".repeat(48)
      const receipt = path.join(root, `runtime-${token}.json`)
      const env = {
        OPENSCIENCE_DESKTOP_PARENT_PID: "42",
        OPENSCIENCE_DESKTOP_PARENT_TOKEN: "d".repeat(48),
        OPENSCIENCE_DESKTOP_PARENT_RUNTIME_RECEIPT: receipt,
        OPENSCIENCE_DESKTOP_PARENT_UPDATE_TOKEN: token,
        OPENSCIENCE_DESKTOP_PARENT_UPDATE_VERSION: "9.8.7",
      }
      DesktopParent.bootstrap({
        env,
        parent: () => 42,
        intervalMs: 1,
        identity: () => ({
          pid: process.pid,
          started: "Fri Aug 29 09:00:00 2026",
          executable: path.resolve(process.execPath),
          command: path.resolve(process.execPath),
        }),
      })
      using watcher = DesktopParent.watch({ env, parent: () => 42, intervalMs: 1 })
      expect(await Bun.file(receipt).json()).toMatchObject({
        schema: 1,
        token,
        version: "9.8.7",
        parent: 42,
        service_identity: { pid: process.pid, executable: path.resolve(process.execPath) },
      })
      expect(watcher?.pid).toBe(42)
    },
  )
})
