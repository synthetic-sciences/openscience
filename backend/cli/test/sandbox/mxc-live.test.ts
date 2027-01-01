import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Global } from "../../src/global"
import { EgressRuntime } from "../../src/sandbox/egress-runtime"
import { GitIdentity } from "../../src/sandbox/git-identity"
import { Sandbox } from "../../src/sandbox/sandbox"
import { GitBash } from "../../src/shell/git-bash"
import { Shell } from "../../src/shell/shell"

/** Real programs in the Windows sandbox. They need Windows 11 and
 * OPENSCIENCE_WXC_EXEC_PATH; everywhere else they are skipped. */
const live = process.platform === "win32" && Sandbox.backend() === "mxc"

// So that a machine that should run them cannot skip them without a word.
test.skipIf(!process.env.OPENSCIENCE_WXC_EXEC_PATH)("the Windows sandbox works here", () => {
  expect(Sandbox.describe()).toMatchObject({ backend: "mxc", available: true })
})

describe.skipIf(!live)("Windows sandbox", () => {
  const state = { root: "", count: 0, config: process.env.GIT_CONFIG_GLOBAL }
  beforeAll(async () => {
    // As the app runs it: git warns or stops when it cannot read ~/.gitconfig.
    process.env.GIT_CONFIG_GLOBAL = GitIdentity.NONE
    state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mxc live-")))
  })
  afterAll(async () => {
    if (state.config === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = state.config
    // The Git Bash that a test installs, or a later test would find it.
    await fs.rm(path.join(Global.Path.data, "git"), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    await fs.rm(state.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  const folder = async () => {
    const dir = path.join(state.root, `project ${state.count++}`)
    await fs.mkdir(dir)
    return dir
  }
  type Input = Partial<Parameters<typeof Sandbox.wrapArgv>[0]>

  /** Run JavaScript in the sandbox. `STARTED` proves that a refusal comes from the sandbox. */
  async function start(dir: string, code: string, input: Input = {}, args: string[] = []) {
    const script = path.join(dir, "child.js")
    await Bun.write(
      script,
      `const fs = require("fs")
const out = {}
const attempt = (name, run) => { try { out[name] = run() ?? "ok" } catch (error) { out[name] = "BLOCKED " + (error.code ?? error.message) } }
process.stdout.write("STARTED\\n")
${code}
console.log(JSON.stringify(out))`,
    )
    const wrapped = Sandbox.wrapArgv({
      file: process.execPath,
      args: [script, ...args],
      workspace: [dir],
      options: { enabled: true, network: "deny", onUnavailable: "error" },
      ...input,
    })
    expect(wrapped.backend).toBe("mxc")
    return wrapped
  }

  async function run(dir: string, code: string, input: Input = {}, args: string[] = [], stdin?: string) {
    const wrapped = await start(dir, code, input, args)
    try {
      const child = Bun.spawn([wrapped.file, ...wrapped.args], {
        cwd: dir,
        env: { ...process.env, OWN_VALUE: "ü 1" },
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(out + err).toContain("STARTED")
      return { out: JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, unknown>, code }
    } finally {
      Sandbox.cleanup(wrapped)
    }
  }

  test("arguments, environment, input and exit code arrive unchanged", async () => {
    const dir = await folder()
    const args = ["a b", 'say "hi"', "C:\\x y\\", "", "%PATH%", "é 漢", 'a\\"b', "x\\\\"]
    const result = await run(
      dir,
      `out.args = process.argv.slice(2); out.own = process.env.OWN_VALUE; out.temp = process.env.TEMP
out.input = fs.readFileSync(0, "utf8"); out.cwd = process.cwd(); process.exitCode = 7
attempt("temp file", () => fs.writeFileSync(process.env.TEMP + "/x", "x"))`,
      {},
      args,
      "line 1\nline 2\n",
    )
    expect(result.out).toMatchObject({ args, own: "ü 1", input: "line 1\nline 2\n", cwd: dir, "temp file": "ok" })
    expect(result.code).toBe(7)
    expect(existsSync(result.out.temp as string)).toBe(false)
  }, 60_000)

  test("reads and writes stay in the project", async () => {
    const dir = await folder()
    const other = await folder()
    await Bun.write(path.join(other, "secret"), "SECRET")
    const at = (name: string) => JSON.stringify(path.join(other, name))
    const { out } = await run(
      dir,
      `attempt("own", () => { fs.writeFileSync("own", "x"); return fs.readFileSync("own", "utf8") })
attempt("read", () => fs.readFileSync(${at("secret")}, "utf8"))
attempt("write", () => fs.writeFileSync(${at("new")}, "x"))
attempt("home", () => fs.readdirSync(${JSON.stringify(os.homedir())}).length)`,
    )
    expect(out.own).toBe("x")
    for (const name of ["read", "write", "home"]) expect(out[name]).toStartWith("BLOCKED")
    expect(existsSync(path.join(other, "new"))).toBe(false)
  }, 60_000)

  test("git settings and hidden files hold, also when a folder above them is renamed", async () => {
    const dir = await folder()
    expect(Bun.spawnSync(["git", "init", "-q", dir]).exitCode).toBe(0)
    const config = await Bun.file(path.join(dir, ".git", "config")).text()
    const hidden = path.join(dir, "top", "private")
    await Bun.write(path.join(hidden, "key"), "SECRET")
    const { out } = await run(
      dir,
      `attempt("commit-like", () => { fs.writeFileSync(".git/index.lock", "x"); fs.renameSync(".git/index.lock", ".git/index") })
attempt("config", () => fs.writeFileSync(".git/config", "x"))
attempt("hook", () => { fs.mkdirSync(".git/hooks", { recursive: true }); fs.writeFileSync(".git/hooks/pre-commit", "x") })
attempt("rename .git", () => fs.renameSync(".git", "moved"))
attempt("remove .git", () => fs.rmSync(".git", { recursive: true }))
attempt("key", () => fs.readFileSync("top/private/key", "utf8"))
attempt("KEY", () => fs.readFileSync("TOP/PRIVATE/KEY", "utf8"))
attempt("rename top", () => fs.renameSync("top", "top2"))
attempt("key again", () => fs.readFileSync("top2/private/key", "utf8"))`,
      { unreadable: [hidden] },
    )
    expect(out["commit-like"]).toBe("ok")
    for (const name of ["config", "hook", "rename .git", "remove .git", "key", "KEY", "rename top", "key again"])
      expect([name, out[name]]).toEqual([name, expect.stringContaining("BLOCKED")])
    expect(await Bun.file(path.join(dir, ".git", "config")).text()).toBe(config)
    // The folder is free again when the command has ended.
    await fs.rename(path.join(dir, "top"), path.join(dir, "after"))
  }, 60_000)

  test("a hidden file stays closed under its other names", async () => {
    const dir = await folder()
    const outside = await folder()
    const key = path.join(outside, "key")
    const login = path.join(outside, "login", "deeper", "token")
    await Bun.write(key, "SECRET")
    await Bun.write(login, "SECRET")
    await fs.mkdir(path.join(dir, "sub"))
    await fs.link(key, path.join(dir, "sub", "copy é"))
    await fs.link(login, path.join(dir, "token"))
    await Bun.write(path.join(dir, "plain"), "PLAIN")
    await fs.link(path.join(dir, "plain"), path.join(dir, "plain 2"))
    const { out } = await run(
      dir,
      `attempt("copy", () => fs.readFileSync("sub/copy é", "utf8"))
attempt("token", () => fs.readFileSync("token", "utf8"))
attempt("plain", () => fs.readFileSync("plain 2", "utf8"))`,
      { unreadable: [key, path.join(outside, "login")] },
    )
    expect(out).toEqual({
      copy: expect.stringContaining("BLOCKED"),
      token: expect.stringContaining("BLOCKED"),
      plain: "PLAIN",
    })
  }, 60_000)

  test("a hidden path that does not exist, nor its folder, stays closed", async () => {
    const dir = await folder()
    const { out } = await run(
      dir,
      `attempt("write", () => fs.writeFileSync("open", "x"))
attempt("make", () => { fs.mkdirSync("none/deeper", { recursive: true }); fs.writeFileSync("none/deeper/key", "x") })`,
      { unreadable: [path.join(dir, "none", "deeper", "key"), path.join(state.root, "gone", "a", "b")] },
    )
    expect(out).toEqual({ write: "ok", make: expect.stringContaining("BLOCKED") })
  }, 60_000)

  test("a link does not lead out of the project", async () => {
    const dir = await folder()
    const other = await folder()
    await Bun.write(path.join(other, "secret"), "SECRET")
    // One that is there before the command, and one that the command makes.
    await fs.symlink(other, path.join(dir, "before"), "junction")
    const { out } = await run(
      dir,
      `attempt("before", () => fs.readFileSync("before/secret", "utf8"))
attempt("before write", () => fs.writeFileSync("before/new", "x"))
attempt("make", () => fs.symlinkSync(${JSON.stringify(other)}, "after", "junction"))
attempt("after", () => fs.readFileSync("after/secret", "utf8"))
attempt("after write", () => fs.writeFileSync("after/new", "x"))
attempt("make in temp", () => fs.symlinkSync(${JSON.stringify(other)}, process.env.TEMP + "/after", "junction"))`,
    )
    // The cleanup of the temp folder must not follow the link.
    expect(await Bun.file(path.join(other, "secret")).text()).toBe("SECRET")
    for (const name of ["before", "before write", "after", "after write"])
      expect([name, out[name]]).toEqual([name, expect.stringContaining("BLOCKED")])
    expect(existsSync(path.join(other, "new"))).toBe(false)
  }, 60_000)

  test("a program is found by its name, also a .cmd file", async () => {
    const dir = await folder()
    const bin = path.join(dir, "bin")
    await Bun.write(path.join(bin, "greet.cmd"), "@echo hello %1 %2\r\n")
    const output = async (file: string, args: string[]) => {
      const wrapped = Sandbox.wrapArgv({
        file,
        args,
        workspace: [dir],
        options: { enabled: true, network: "deny", onUnavailable: "error" },
      })
      const child = Bun.spawn([wrapped.file, ...wrapped.args], {
        cwd: dir,
        env: { ...process.env, PATH: [bin, process.env.PATH].join(";"), Path: undefined },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      Sandbox.cleanup(wrapped)
      return { out: out.trim(), err, code }
    }
    expect(await output("greet", ["two words", "& echo planted"])).toEqual({
      out: 'hello "two words" "& echo planted"',
      err: "",
      code: 0,
    })
    expect((await output("git", ["--version"])).out).toStartWith("git version")
    const missing = await output("no-such-program", [])
    expect(missing.code).toBe(126)
    expect(missing.err).toContain("no-such-program was not found")
  }, 60_000)

  test("a writable folder with a hidden file cannot move away", async () => {
    const dir = await folder()
    const second = await folder()
    await Bun.write(path.join(second, "deep", "key"), "SECRET")
    const { out } = await run(
      dir,
      `attempt("move", () => fs.renameSync(${JSON.stringify(second)}, process.env.TEMP + "\\\\moved"))
attempt("key", () => fs.readFileSync(process.env.TEMP + "\\\\moved\\\\deep\\\\key", "utf8"))`,
      { workspace: [dir, second], unreadable: [path.join(second, "deep")] },
    )
    expect(out.move).toStartWith("BLOCKED")
    expect(out.key).toStartWith("BLOCKED")
  }, 60_000)

  test("without network, no address answers; with a list, only the proxy does", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("HOST") })
    const seen: string[] = []
    const proxy = EgressRuntime.open("mxc", {
      check: async (host) => {
        seen.push(host)
        return host === "listed.test" ? { addresses: ["127.0.0.1"] } : { refused: `${host} is not listed` }
      },
    })
    const curl = path.join(process.env.SystemRoot!, "System32", "curl.exe")
    const code = `const curl = (...args) => { const r = require("child_process").spawnSync(${JSON.stringify(curl)}, ["-sS", "-m", "8", "-w", " %{http_code}", ...args], { encoding: "utf8" }); return r.status === 0 && r.stdout.endsWith(" 200") ? r.stdout : "BLOCKED " + r.status + r.stdout }
out.direct = curl("--noproxy", "*", "http://127.0.0.1:${server.port}/")
out.listed = curl("http://listed.test:${server.port}/")
out.other = curl("http://other.test:${server.port}/")`
    try {
      const closed = await run(await folder(), code)
      expect(closed.out.direct).toStartWith("BLOCKED")
      // The setting alone opens nothing: a command needs the user's approval.
      const allow = { options: { enabled: true, network: "allow" as const } }
      const unapproved = await run(await folder(), code, allow)
      expect(unapproved.out.direct).toStartWith("BLOCKED")
      const approved = await run(await folder(), code, { ...allow, escalateNetwork: true })
      expect(approved.out.direct).toBe("HOST 200")
      using _ = spyOn(EgressRuntime, "route").mockReturnValue(proxy.route)
      const listed = await run(await folder(), code, { options: { enabled: true, network: "allowlist" } })
      expect(listed.out.listed).toBe("HOST 200")
      expect(listed.out.direct).toStartWith("BLOCKED")
      expect(listed.out.other).toStartWith("BLOCKED")
      expect(seen).toEqual(["listed.test", "other.test"])
    } finally {
      proxy.stop()
      server.stop(true)
    }
  }, 90_000)

  test("killing the launcher alone stops every program below it", async () => {
    const dir = await folder()
    const wrapped = await start(
      dir,
      `require("child_process").spawn(process.execPath, ["-e", 'setInterval(() => require("fs").appendFileSync("grandchild", "."), 50)'], { stdio: "ignore" })
setInterval(() => fs.appendFileSync("child", "."), 50)`,
    )
    const child = spawn(wrapped.file, wrapped.args, { cwd: dir, stdio: "ignore" })
    const sizes = () =>
      Promise.all(
        ["child", "grandchild"].map((name) =>
          fs.stat(path.join(dir, name)).then(
            (s) => s.size,
            () => 0,
          ),
        ),
      )
    for (let i = 0; i < 100 && (await sizes()).includes(0); i++) await Bun.sleep(200)
    expect(await sizes()).not.toContain(0)
    Bun.spawnSync(["taskkill", "/f", "/pid", String(child.pid)])
    await Bun.sleep(1500)
    const stopped = await sizes()
    await Bun.sleep(1500)
    expect(await sizes()).toEqual(stopped)
    Sandbox.cleanup(wrapped)
  }, 60_000)

  test("a Git Bash that works here can be installed, and commands then use it", async () => {
    const dir = await folder()
    const bash = await GitBash.install()
    expect(bash).toBe(GitBash.managed()!)
    expect(Sandbox.shell()?.ok).toBe(true)
    // `cmd.exe` is what the shell is without Git; the sandbox still uses bash.
    const once = async (shell: string) => {
      const planned = Sandbox.plan({
        command:
          'set -o pipefail; x=$( (printf "b\\na\\n") | sort | head -n 1 ); echo "$x $0 é" > "out file"; git --version; exit 3',
        shell,
        cwd: dir,
        workspace: [dir],
        options: { enabled: true, network: "deny" },
      })
      const child = Bun.spawn([planned.file, ...planned.args!], {
        cwd: dir,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      Sandbox.cleanup(planned)
      return { out, err, code }
    }
    for (const shell of [process.env.COMSPEC!, ...Shell.gitBash()]) {
      const first = await once(shell)
      // The bash of 2.98.0-rc1 sometimes crashes. The launcher must say so.
      const { out, err, code } = first.err.includes("The program crashed with the Windows error")
        ? await once(shell)
        : first
      expect({ err, code }).toEqual({ err: "", code: 3 })
      expect(out).toStartWith("git version")
      expect(await Bun.file(path.join(dir, "out file")).text()).toMatch(/^a .*bash(\.exe)? é\n$/)
    }
  }, 240_000)

  test("Git Bash marks that a command began, and the command does not notice", async () => {
    const dir = await folder()
    const planned = Sandbox.plan({
      command: 'test -f "$TMPDIR/openscience-begun" && echo "begun [$BASH_ENV]"; bash -c "echo inner"',
      shell: Shell.gitBash()[0]!,
      cwd: dir,
      workspace: [dir],
      options: { enabled: true, network: "deny" },
    })
    const child = Bun.spawn([planned.file, ...planned.args!], { cwd: dir, stdout: "pipe", stderr: "pipe" })
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    Sandbox.cleanup(planned)
    expect({ out, err }).toEqual({ out: "begun []\ninner\n", err: "" })
  }, 60_000)

  test("of many starts, each one is right or says why it is not", async () => {
    const dir = await folder()
    const seen = { right: 0, reported: 0 }
    const worker = async (_: unknown, id: number) => {
      for (const _ of Array(15).keys()) {
        const planned = Sandbox.plan({
          command: `x=$( (printf "b\\na\\n") | sort | head -n 1 ); echo "$x ${id}"; exit 3`,
          shell: Shell.gitBash()[0]!,
          cwd: dir,
          workspace: [dir],
          options: { enabled: true, network: "deny" },
        })
        const child = Bun.spawn([planned.file, ...planned.args!], { cwd: dir, stdout: "pipe", stderr: "pipe" })
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        Sandbox.cleanup(planned)
        if (/The program crashed with|STATUS_DLL_INIT_FAILED/.test(err)) seen.reported++
        else {
          expect({ out, err, code }).toEqual({ out: `a ${id}\n`, err: "", code: 3 })
          seen.right++
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker))
    console.log(`starts of Git Bash: ${JSON.stringify(seen)}`)
    expect(seen.right).toBeGreaterThanOrEqual(54)
  }, 240_000)

  test("a job does not use the programs of an older Git Bash on the PATH", async () => {
    const dir = await folder()
    const bash = await GitBash.install()
    const older = "C:\\Program Files\\Git\\usr\\bin"
    expect(existsSync(path.join(older, "sleep.exe"))).toBe(true)
    const wrapped = Sandbox.wrapArgv({
      file: bash,
      // As a compute job sets it.
      args: (value) => ["-lc", `PATH=$(cygpath -up '${value}'):$PATH; sleep 0 && echo "$(cat word)"`],
      runtime: { path: [older, process.env.PATH].join(path.delimiter) },
      workspace: [dir],
      options: { enabled: true, network: "deny", onUnavailable: "error" },
    })
    await Bun.write(path.join(dir, "word"), "DONE")
    const child = Bun.spawn([wrapped.file, ...wrapped.args], { cwd: dir, stdin: "ignore", stdout: "pipe" })
    expect(await new Response(child.stdout).text()).toContain("DONE")
    await child.exited
    Sandbox.cleanup(wrapped)
  }, 180_000)

  test("python3 starts the selected Python, not the shortcut to the Microsoft Store", async () => {
    const dir = await folder()
    await GitBash.install()
    const venv = path.join(dir, ".venv")
    expect(Bun.spawnSync([Bun.which("python")!, "-m", "venv", "--without-pip", venv]).exitCode).toBe(0)
    const python = path.join(venv, "Scripts", "python.exe")
    const planned = Sandbox.plan({
      command: `python3 -c 'import sys; print(sys.executable, ascii(sys.argv[1:]))' "a b" é; python3 -c 'raise SystemExit(5)'`,
      shell: Shell.gitBash()[0]!,
      cwd: dir,
      workspace: [dir],
      runtime: { python, path: process.env.PATH },
      options: { enabled: true, network: "deny" },
    })
    const child = Bun.spawn([planned.file, ...planned.args!], { cwd: dir, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    Sandbox.cleanup(planned)
    expect({ out: out.trim(), err, code }).toEqual({ out: `${python} ['a b', '\\xe9']`, err: "", code: 5 })
  }, 240_000)

  test("a Git and a Python that are installed for one user start", async () => {
    const dir = await folder()
    const bash = await GitBash.install()
    const python = Bun.which("python")
    expect(python).toBeTruthy()
    const venv = path.join(dir, ".venv")
    expect(Bun.spawnSync([python!, "-m", "venv", "--without-pip", venv]).exitCode).toBe(0)
    // Only Windows is on PATH, so nothing else opens their folders.
    const windows = path.join(process.env.SystemRoot!, "System32")
    const before = process.env.PATH
    process.env.PATH = windows
    try {
      for (const [file, ...args] of [
        [path.join(GitBash.root(bash), "cmd", "git.exe"), "--version"],
        [path.join(venv, "Scripts", "python.exe"), "-c", "import json, ssl; print('git version of python')"],
      ]) {
        const wrapped = Sandbox.wrapArgv({
          file: file!,
          args,
          workspace: [dir],
          options: { enabled: true, network: "deny", onUnavailable: "error" },
        })
        const child = Bun.spawn([wrapped.file, ...wrapped.args], {
          cwd: dir,
          env: { ...process.env, PATH: windows },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        Sandbox.cleanup(wrapped)
        expect({ file, out, err }).toEqual({ file, out: expect.stringContaining("git version"), err: "" })
      }
    } finally {
      process.env.PATH = before
    }
  }, 240_000)

  test("the self-test passes, with cmd.exe alone", async () => {
    const result = await Sandbox.selfTest()
    expect(result.checks.filter((check) => !check.pass)).toEqual([])
    expect(result.checks.length).toBeGreaterThan(9)
    expect(result.ok).toBe(true)
  }, 120_000)
})
