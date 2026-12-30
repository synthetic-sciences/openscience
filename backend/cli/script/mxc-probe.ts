/** Throwaway: questions about MXC that decide steps of the Windows sandbox. Usage: bun mxc-probe.ts <wxc-exec.exe> */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const wxc = process.argv[2]!
if (process.argv[3] === "launcher") {
  const child = spawn(wxc, ["--config", process.argv[4]!], { stdio: "inherit", windowsHide: true })
  child.once("exit", (code) => process.exit(code ?? 1))
  await new Promise(() => {})
}

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mxc-probe-")))
const system = process.env.SystemRoot ?? "C:\\Windows"
const runtime = path.dirname(process.execPath)
const j = path.join
const state = { count: 0 }

interface Options {
  rw?: string[]
  ro?: string[]
  deny?: string[]
  net?: "deny" | "allow" | "proxy"
  proxy?: string
  env?: string[]
  inherit?: boolean
}

/** A folder, its script and the MXC request to run it. */
async function make(code: string, options: Options = {}) {
  const dir = j(root, `case-${state.count++}`)
  await fs.mkdir(j(dir, "tmp"), { recursive: true })
  await Bun.write(j(dir, "child.js"), `console.log("STARTED")\n${code}`)
  const open = options.net === "allow" ? "allow" : "deny"
  const request = {
    version: "1.0.0",
    containment: "processcontainer",
    process: {
      commandLine: `"${process.execPath}" "${j(dir, "child.js")}"`,
      cwd: dir,
      env: options.env ?? [`TEMP=${j(dir, "tmp")}`, `TMP=${j(dir, "tmp")}`],
      inheritDefaultEnv: options.inherit ?? true,
      timeout: 40_000,
    },
    filesystem: {
      readwritePaths: [dir, ...(options.rw ?? [])],
      readonlyPaths: [
        system,
        "C:\\Program Files",
        "C:\\ProgramData",
        runtime,
        ...(options.ro ?? []).map((p) => p.replace("$DIR", dir)),
      ],
      deniedPaths: (options.deny ?? []).map((p) => p.replace("$DIR", dir)),
    },
    network: {
      egress: { default: open },
      ingress: {
        default: options.net === "proxy" ? "allow" : open,
        hostLoopback: options.net === "allow" || options.net === "proxy" ? "allow" : "deny",
      },
    },
    ...(options.proxy ? { runtimeConfig: { networkProxy: options.proxy } } : {}),
    ui: { disable: false },
    processContainer: { capabilities: ["registryRead"], ui: { isolation: "desktop" } },
  }
  const config = j(root, `${path.basename(dir)}.json`)
  await Bun.write(config, JSON.stringify(request))
  return { dir, config }
}

async function exec(argv: string[]) {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => child.kill(), 50_000)
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { code, text: `${out}${err}`.trim().replaceAll("\r", "").split("\n").join(" | ").slice(0, 700) }
}

async function sandbox(code: string, options: Options = {}, prepare?: (dir: string) => Promise<unknown>) {
  const made = await make(code, options)
  await prepare?.(made.dir)
  return { ...made, ...(await exec([wxc, "--config", made.config])) }
}

const attempt = `const fs = require("fs")
const attempt = (name, run) => { try { const v = run(); console.log(name, "OK", v ?? "") } catch (e) { console.log(name, "BLOCKED", e.code ?? e.message) } }
`
const read = async (file: string) => fs.readFile(file, "utf8").catch((e) => `<${e.code}>`)
const say = (name: string, value: unknown) =>
  console.log(`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
const show = (run: { code: number; text: string }) => `exit ${run.code} ${run.text}`

async function question(name: string, run: () => Promise<void>) {
  if (!["a", "g", "j"].includes(name[0]!)) return
  console.log(`\n## ${name}`)
  await run().catch((error) => say("PROBE ERROR", String(error)))
}

say("windows", os.release())
say("ubr", (await exec(["reg", "query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "/v", "UBR"])).text)
say("probe", (await exec([wxc, "--probe"])).text)

await question("a: a command starts", async () => {
  say("run", show(await sandbox(`console.log(6 * 7)`)))
})

await question("b: rules for paths that do not exist yet", async () => {
  const run = await sandbox(
    `${attempt}
attempt("write read-only later.txt", () => fs.writeFileSync("later.txt", "x"))
attempt("make read-only folder", () => { fs.mkdirSync("later"); fs.writeFileSync("later/a", "x") })
attempt("write denied hidden.txt", () => fs.writeFileSync("hidden.txt", "x"))
attempt("control: write other.txt", () => fs.writeFileSync("other.txt", "x"))`,
    { ro: ["$DIR\\later.txt", "$DIR\\later"], deny: ["$DIR\\hidden.txt"] },
  )
  say("run", show(run))
  say("host sees", {
    later: existsSync(j(run.dir, "later.txt")),
    folder: existsSync(j(run.dir, "later", "a")),
    hidden: existsSync(j(run.dir, "hidden.txt")),
  })
})

await question("c: a read-only file in a writable folder", async () => {
  const run = await sandbox(
    `${attempt}
attempt("write", () => fs.writeFileSync("git/config", "changed"))
attempt("delete", () => fs.unlinkSync("git/config"))
attempt("rename file", () => fs.renameSync("git/config", "git/config2"))
attempt("rename parent", () => fs.renameSync("git", "moved"))
attempt("replace parent", () => { fs.mkdirSync("git", { recursive: true }); fs.writeFileSync("git/config", "planted") })
attempt("read", () => fs.readFileSync(fs.existsSync("git/config") ? "git/config" : "moved/config", "utf8"))`,
    { ro: ["$DIR\\git\\config"] },
    (dir) => Bun.write(j(dir, "git", "config"), "original"),
  )
  say("run", show(run))
  say("host sees git/config", await read(j(run.dir, "git", "config")))
  const hidden = await sandbox(
    `${attempt}
attempt("read denied", () => fs.readFileSync("private/key", "utf8"))
attempt("rename parent of denied", () => fs.renameSync("top", "top2"))
attempt("read after rename", () => fs.readFileSync("top2/private/key", "utf8"))`,
    { deny: ["$DIR\\private", "$DIR\\top\\private"] },
    async (dir) => {
      await Bun.write(j(dir, "private", "key"), "SECRET")
      await Bun.write(j(dir, "top", "private", "key"), "SECRET")
    },
  )
  say("denied", show(hidden))
})

await question("d: only our own environment", async () => {
  const keep = ["SYSTEMROOT", "LOCALAPPDATA", "PATH", "USERPROFILE"].map((name) => `${name}=${process.env[name]}`)
  const code = `console.log("NAMES", Object.keys(process.env).sort().join(","), "MINE", process.env.MINE, "LAD", process.env.LOCALAPPDATA === ${JSON.stringify(process.env.LOCALAPPDATA)})`
  say("ours only", show(await sandbox(code, { env: [...keep, "MINE=1"], inherit: false })))
  say("inherit", show(await sandbox(code, { env: ["MINE=1"], inherit: true })))
})

await question("e: the process above wxc-exec is killed hard", async () => {
  const made = await make(`const fs = require("fs")
require("child_process").spawn(process.execPath, ["-e", 'setInterval(() => require("fs").appendFileSync("grandchild.txt", "."), 50)'], { stdio: "ignore" })
setInterval(() => fs.appendFileSync("child.txt", "."), 50)`)
  const launcher = spawn(process.execPath, [import.meta.path, wxc, "launcher", made.config], { stdio: "ignore" })
  const sizes = async () => ({
    child: (await read(j(made.dir, "child.txt"))).length,
    grandchild: (await read(j(made.dir, "grandchild.txt"))).length,
  })
  await Bun.sleep(5000)
  const running = await sizes()
  await exec(["taskkill", "/f", "/pid", String(launcher.pid)])
  await Bun.sleep(1500)
  const stopped = await sizes()
  await Bun.sleep(1500)
  say("sizes", { running, stopped, later: await sizes() })
})

await question("f: two sandboxes write in one shared folder", async () => {
  const shared = j(root, "shared")
  const sibling = j(root, "sibling")
  await fs.mkdir(shared)
  await Bun.write(j(sibling, "secret"), "SECRET")
  const code = (name: string) => `${attempt}
attempt("many files", () => { for (let i = 0; i < 300; i++) { fs.writeFileSync(${JSON.stringify(shared)} + "/${name}-" + i, "x"); fs.appendFileSync(${JSON.stringify(shared)} + "/log", "${name}\\n") } })
attempt("read hidden sibling", () => fs.readFileSync(${JSON.stringify(j(sibling, "secret"))}, "utf8"))`
  const runs = await Promise.all(["one", "two"].map((name) => sandbox(code(name), { rw: [shared], deny: [sibling] })))
  runs.forEach((run) => say("run", show(run)))
  say("files", (await fs.readdir(shared)).length)
  say("log lines (600 expected)", (await read(j(shared, "log"))).trim().split("\n").length)
})

await question("g: a proxy with a secret", async () => {
  const want = `Basic ${btoa("os:secret-1")}`
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.headers.get("proxy-authorization") === want
        ? new Response("THROUGH-PROXY")
        : new Response("no", { status: 407, headers: { "Proxy-Authenticate": "Basic" } }),
  })
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("OTHER") })
  const curl = (args: string) =>
    `{ const r = require("child_process").spawnSync(${JSON.stringify(j(system, "System32", "curl.exe"))}, ${args}, { encoding: "utf8" }); console.log("curl", r.status, r.stdout, (r.stderr || "").slice(0, 120)) }`
  say(
    "run",
    show(
      await sandbox(
        `${curl(`["-sS", "-m", "8", "-x", "http://os:secret-1@127.0.0.1:${proxy.port}", "http://listed.test/"]`)}
${curl(`["-sS", "-m", "8", "-x", "http://127.0.0.1:${proxy.port}", "http://listed.test/"]`)}
${curl(`["-sS", "-m", "8", "--noproxy", "*", "http://127.0.0.1:${other.port}/"]`)}`,
        { net: "proxy", proxy: `http://127.0.0.1:${proxy.port}` },
      ),
    ),
  )
  proxy.stop(true)
  other.stop(true)
})

await question("h: WebDAV through the WebClient service", async () => {
  const service = async () => (await exec(["sc", "query", "WebClient"])).text
  say("before", await service())
  const seen: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seen.push(`${request.method} ${new URL(request.url).pathname}`)
      return new Response("", { status: 404 })
    },
  })
  const code = `${attempt}
const target = "\\\\\\\\localhost@${server.port}\\\\x\\\\probe-token\\\\y"
attempt("open " + target, () => fs.readFileSync(target))
const r = require("child_process").spawnSync("sc", ["start", "WebClient"], { encoding: "utf8" }); console.log("sc start", r.status, (r.stdout || "").trim().slice(0, 100))
attempt("open again", () => fs.readFileSync(target))`
  say("block all", show(await sandbox(code)))
  say("after", await service())
  say("requests that arrived with block all", seen)
  await exec(["sc", "start", "WebClient"])
  await Bun.sleep(3000)
  say("started by the host", await service())
  say("block all, service on", show(await sandbox(code)))
  say("requests that arrived", seen)
  server.stop(true)
})

await question("i: second names and capitals", async () => {
  const run = await sandbox(
    `${attempt}
attempt("hidden name", () => fs.readFileSync("hidden.txt", "utf8"))
attempt("second name", () => fs.readFileSync("second.txt", "utf8"))
attempt("make a second name", () => { fs.linkSync("hidden.txt", "third.txt"); return fs.readFileSync("third.txt", "utf8") })
attempt("hidden with capitals", () => fs.readFileSync("CAPS.txt", "utf8"))
attempt("extended path", () => fs.readFileSync("\\\\\\\\?\\\\" + process.cwd() + "\\\\hidden.txt", "utf8"))
attempt("read-only: make a second name and write", () => { fs.linkSync("fixed.txt", "fixed2.txt"); fs.writeFileSync("fixed2.txt", "changed") })`,
    { deny: ["$DIR\\hidden.txt", "$DIR\\caps.TXT"], ro: ["$DIR\\fixed.txt"] },
    async (dir) => {
      await Bun.write(j(dir, "hidden.txt"), "SECRET")
      await fs.link(j(dir, "hidden.txt"), j(dir, "second.txt"))
      await Bun.write(j(dir, "CAPS.txt"), "SECRET")
      await Bun.write(j(dir, "fixed.txt"), "original")
    },
  )
  say("run", show(run))
  say("host sees fixed.txt", await read(j(run.dir, "fixed.txt")))
})

await question("j: hold the folder above a protected path", async () => {
  const { dlopen, FFIType, ptr } = await import("bun:ffi")
  const kernel = (() => {
    try {
      return dlopen("kernel32.dll", {
        CreateFileW: {
          args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
          returns: FFIType.i64,
        },
        CloseHandle: { args: [FFIType.i64], returns: FFIType.bool },
      })
    } catch (error) {
      say("ffi", String(error))
    }
  })()
  // Read attributes only; others may read and write in it, but not rename or delete it. Flag: open a folder.
  const hold = (folder: string) =>
    kernel?.symbols.CreateFileW(ptr(Buffer.from(folder + "\0", "utf16le")), 0x80, 3, null, 3, 0x02000000, null)
  const code = `${attempt}
attempt("commit-like writes", () => { fs.writeFileSync("git/index.lock", "x"); fs.renameSync("git/index.lock", "git/index"); fs.mkdirSync("git/objects/ab", { recursive: true }); fs.writeFileSync("git/objects/ab/c", "x"); fs.rmSync("git/objects", { recursive: true }) })
attempt("rename parent", () => fs.renameSync("git", "moved"))
attempt("rename grandparent", () => fs.renameSync("top", "top2"))
attempt("remove parent", () => fs.rmSync("git", { recursive: true, force: true }))
attempt("read hidden", () => fs.readFileSync((fs.existsSync("top2") ? "top2" : "top") + "/mid/private/key", "utf8"))`
  const prepare = async (dir: string) => {
    await Bun.write(j(dir, "git", "config"), "original")
    await Bun.write(j(dir, "top", "mid", "private", "key"), "SECRET")
  }
  const rules = { ro: ["$DIR\\git\\config"], deny: ["$DIR\\top\\mid\\private"] }
  for (const access of ["attributes", "cwd"]) {
    const held: { handles: (number | bigint | undefined)[]; stop: () => void } = { handles: [], stop: () => {} }
    const run = await sandbox(code, rules, async (dir) => {
      await prepare(dir)
      const folders = [j(dir, "git"), j(dir, "top"), j(dir, "top", "mid")]
      if (access === "attributes") held.handles = folders.map(hold)
      else {
        const sleepers = folders.map((cwd) =>
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { cwd, stdio: "ignore" }),
        )
        held.stop = () => sleepers.forEach((child) => child.kill())
        await Bun.sleep(1000)
      }
    })
    say(`held by ${access}`, `${held.handles.join(",")} ${show(run)}`)
    say("host sees", {
      config: await read(j(run.dir, "git", "config")),
      key: existsSync(j(run.dir, "top", "mid", "private", "key")),
    })
    held.stop()
    held.handles.forEach((handle) => handle !== undefined && kernel?.symbols.CloseHandle(handle as never))
    await fs.rename(j(run.dir, "git"), j(run.dir, "after")).then(
      () => say("after release", "rename works"),
      (e) => say("after release", e.code),
    )
  }
})

console.log("\nFINISHED")
process.exit(0)
