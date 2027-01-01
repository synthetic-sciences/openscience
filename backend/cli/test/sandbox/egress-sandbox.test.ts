import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { spawn, spawnSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { HostPrograms } from "../../src/process/host-programs"
import { EgressRules } from "../../src/sandbox/egress-rules"
import { EgressRuntime } from "../../src/sandbox/egress-runtime"
import { Sandbox } from "../../src/sandbox/sandbox"

const socket: EgressRuntime.Route = { kind: "socket", folder: "/private/egress" }
const port: EgressRuntime.Route = { kind: "port", port: 45678, secret: "s3cret" }

describe("the way out of the sandbox", () => {
  const policy = { writable: ["/work/project"], network: false }

  test("bubblewrap keeps the network closed and mounts only the way to the proxy", () => {
    const plain = Sandbox.bubblewrapArgs(policy)
    const args = Sandbox.bubblewrapArgs({ ...policy, egress: socket })
    const added = [
      ["--ro-bind", "/private/egress", "/run/openscience/egress"],
      ["--ro-bind", process.execPath, "/run/openscience/bun"],
    ].flat()
    const at = args.indexOf("/private/egress") - 1
    expect(args.slice(at, at + added.length)).toEqual(added)
    expect(args.toSpliced(at, added.length)).toEqual(plain)
    expect(args).toContain("--unshare-net")
    // Nothing is mounted over them.
    expect(args.indexOf("--remount-ro", at)).toBe(at + added.length)
  })

  test("Seatbelt opens the port of the proxy and nothing else", () => {
    const plain = Sandbox.seatbeltProfile(policy).split("\n")
    const profile = Sandbox.seatbeltProfile({ ...policy, egress: port })
    const added = profile.split("\n").filter((line) => !plain.includes(line))
    expect(added).toEqual(['(allow network-outbound (remote tcp "localhost:45678"))'])
    expect(profile).not.toContain("s3cret")
  })
})

const backend = Sandbox.backend()

describe.skipIf(backend === "none")("sandboxed commands with a list of hosts", () => {
  const opened: Array<() => void> = []
  const state = { work: "", port: 0 }

  // `host.example` is on the list, and leads to a server in this process.
  beforeEach(() => {
    EgressRuntime.stop()
    state.work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "egress-work-")))
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("from the host") })
    state.port = server.port!
    const check = spyOn(EgressRules, "check").mockImplementation(async (host) =>
      host === "host.example"
        ? { addresses: ["127.0.0.1"] }
        : { refused: `${host} is not on the list of allowed hosts` },
    )
    opened.push(
      () => server.stop(true),
      () => check.mockRestore(),
      () => EgressRuntime.stop(),
      () => fs.rmSync(state.work, { recursive: true, force: true }),
    )
  })

  afterEach(() => {
    for (const close of opened.splice(0)) close()
  })

  const plan = (command: string, network: "allowlist" | "deny" = "allowlist", escalateNetwork = false) =>
    Sandbox.plan({
      command,
      shell: "/bin/sh",
      cwd: state.work,
      workspace: [state.work],
      options: { enabled: true, network },
      escalateNetwork,
    })

  async function run(command: string, env: Record<string, string> = {}, network: "allowlist" | "deny" = "allowlist") {
    const planned = plan(command, network)
    try {
      const child = spawn(planned.file, planned.args!, {
        cwd: state.work,
        env: { PATH: process.env.PATH, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      })
      const out = { stdout: "", stderr: "" }
      child.stdout.on("data", (chunk) => (out.stdout += chunk))
      child.stderr.on("data", (chunk) => (out.stderr += chunk))
      const code = await new Promise<number | null>((resolve) => child.once("close", resolve))
      return { code, ...out }
    } finally {
      Sandbox.cleanup(planned)
    }
  }

  const url = (host: string) => `http://${host}:${state.port}/`

  test("reach a listed host, and are told about any other", async () => {
    expect(await run(`curl -sS -m 10 ${url("host.example")}`)).toMatchObject({ code: 0, stdout: "from the host" })
    const other = await run(`curl -sS -m 10 ${url("other.example")}`)
    expect(other.stdout).toContain("other.example is not on the list of allowed hosts")
  })

  test("have no network without the proxy, also not to this computer", async () => {
    for (const target of [url("127.0.0.1"), "http://169.254.169.254/", "https://1.1.1.1/"]) {
      const result = await run(`curl -sS -m 3 --noproxy '*' ${target}`)
      expect(result.code, target).not.toBe(0)
      expect(result.stdout).toBe("")
    }
  })

  test("keep their exit code, their arguments and their output", async () => {
    expect(await run(`printf '%s|' "a b" '$HOME'; echo oops >&2; exit 7`)).toEqual({
      code: 7,
      stdout: "a b|$HOME|",
      stderr: "oops\n",
    })
  })

  test.skipIf(backend === "mxc")("do not have the helper as a child", async () => {
    // A program that waits for any child would otherwise wait for the helper.
    const result = await run(`python3 -c 'import os
try: os.wait()
except ChildProcessError: print("no child")'`)
    expect(result.stdout).toBe("no child\n")
  })

  test("use this proxy whatever the user's own proxy settings are", async () => {
    const mine = {
      HTTPS_PROXY: "http://other:1",
      https_proxy: "http://other:1",
      NO_PROXY: "*",
      ALL_PROXY: "socks5://x:1",
    }
    const result = await run("env", mine)
    const env = Object.fromEntries(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    )
    // MXC sets the proxy itself, and Windows knows one spelling of a name only.
    const names = backend === "mxc" ? [] : ["http_proxy", "https_proxy"]
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", ...names])
      expect(env[name]).toMatch(/^http:\/\/(os:[\w-]+@)?127\.0\.0\.1:\d+\/?$/)
    if (backend === "mxc") return expect(env.NO_PROXY ?? "").toBe("")
    expect([env.ALL_PROXY, env.all_proxy]).toEqual(["", ""])
    // A server that the command starts itself stays reachable for it.
    expect([env.NO_PROXY, env.no_proxy]).toEqual(["localhost,127.0.0.1,::1", "localhost,127.0.0.1,::1"])
    expect(env.NODE_USE_ENV_PROXY).toBe("1")
    expect((await run("echo $HTTPS_PROXY", mine, "deny")).stdout).toBe("http://other:1\n")
  })

  test("do not start the proxy when they have no network, or all of it", () => {
    const route = spyOn(EgressRuntime, "route")
    try {
      Sandbox.cleanup(plan("true", "deny"))
      Sandbox.cleanup(plan("true", "allowlist", true))
      expect(route).not.toHaveBeenCalled()
    } finally {
      route.mockRestore()
    }
  })

  test.skipIf(backend !== "bubblewrap")("get a new proxy when its folder was deleted", async () => {
    const route = EgressRuntime.route("bubblewrap")
    if (route.kind !== "socket") throw new Error("expected a socket")
    fs.rmSync(route.folder, { recursive: true })
    expect(await run(`curl -sS -m 10 ${url("host.example")}`)).toMatchObject({ code: 0, stdout: "from the host" })
  })

  test.skipIf(backend !== "bubblewrap")("never get a folder that was put in place of the proxy's", () => {
    const route = EgressRuntime.route("bubblewrap")
    if (route.kind !== "socket") throw new Error("expected a socket")
    fs.rmSync(route.folder, { recursive: true })
    fs.symlinkSync(state.work, route.folder)
    try {
      expect(EgressRuntime.route("bubblewrap")).not.toEqual(route)
    } finally {
      fs.rmSync(route.folder)
    }
  })

  test.skipIf(backend !== "bubblewrap")("get another proxy when commands can now write around its folder", async () => {
    const route = EgressRuntime.route("bubblewrap")
    if (route.kind !== "socket") throw new Error("expected a socket")
    const writable = spyOn(HostPrograms, "writable").mockImplementation((value) => value === path.dirname(route.folder))
    try {
      // Where the temp folder's path is long too, there is no other place: then nothing may start.
      const next = (() => {
        try {
          return EgressRuntime.route("bubblewrap")
        } catch (error) {
          expect(String(error)).toContain("no private folder")
        }
      })()
      if (next?.kind === "socket") expect(path.dirname(next.folder)).not.toBe(path.dirname(route.folder))
    } finally {
      writable.mockRestore()
    }
  })

  test.skipIf(backend !== "bubblewrap")("get another proxy when its socket or helper was replaced", () => {
    for (const name of ["proxy.sock", "shim.js"]) {
      const route = EgressRuntime.route("bubblewrap")
      if (route.kind !== "socket") throw new Error("expected a socket")
      const file = path.join(route.folder, name)
      fs.renameSync(file, `${file}.old`)
      fs.writeFileSync(file, "")
      expect(EgressRuntime.route("bubblewrap"), name).not.toEqual(route)
      fs.rmSync(route.folder, { recursive: true })
    }
  })

  test("do not show the secret of the proxy in their arguments", () => {
    const route = spyOn(EgressRuntime, "route").mockReturnValue(port)
    const planned = plan("true")
    try {
      expect(planned.args!.join("\n")).not.toContain("s3cret")
      const files = fs.readdirSync(planned.temporary!).map((name) => path.join(planned.temporary!, name))
      const holder = files.find(
        (file) => fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes("s3cret"),
      )
      expect(planned.args).toContain(holder)
      if (backend !== "mxc") expect(fs.statSync(holder!).mode & 0o777).toBe(0o600)
    } finally {
      route.mockRestore()
      Sandbox.cleanup(planned)
    }
  })

  test("do not start when the proxy cannot start", () => {
    const listen = spyOn(Bun, "listen").mockImplementation(() => {
      throw new Error("no room")
    })
    try {
      expect(() => plan("true")).toThrow(/could not start the proxy.*no room/i)
    } finally {
      listen.mockRestore()
    }
  })

  test.skipIf(backend !== "bubblewrap")("leave no helper behind when they are stopped", async () => {
    const planned = plan("sleep 60")
    const child = spawn(planned.file, planned.args!, { cwd: state.work, stdio: "ignore", detached: true })
    const helpers = () => spawnSync("pgrep", ["-f", "/run/openscience/egress/shim.js"]).stdout.toString().split("\n")
    await Bun.sleep(400)
    // Other test files can have helpers too; those that go with this command are ours.
    const before = helpers().filter(Boolean)
    expect(before).not.toEqual([])
    process.kill(-child.pid!, "SIGKILL")
    await Bun.sleep(400)
    Sandbox.cleanup(planned)
    expect(helpers()).not.toContain(before.at(-1)!)
  })
})

test.skipIf(process.platform === "win32")(
  "the proxy does not keep OpenScience running, and leaves no folder",
  async () => {
    const script = `import { EgressRuntime } from "./src/sandbox/egress-runtime"
console.log(EgressRuntime.route("bubblewrap").folder)`
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: path.resolve(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "inherit",
    })
    const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "still running")])
    child.kill()
    expect(code).toBe(0)
    const folder = (await new Response(child.stdout).text()).trim()
    expect(folder).not.toBe("")
    expect(fs.existsSync(folder)).toBe(false)
  },
  15_000,
)

test.skipIf(!Sandbox.available() || !Bun.which("curl"))(
  "the self-test proves the list of hosts",
  async () => {
    const result = await Sandbox.selfTest()
    for (const name of [
      "a listed host is reached through the proxy",
      "a host that is not listed is refused",
      "a connection past the proxy is refused",
    ])
      expect(result.checks.find((check) => check.name === name)).toEqual({ name, pass: true, detail: undefined })
    expect(result.ok).toBe(true)
  },
  30_000,
)
