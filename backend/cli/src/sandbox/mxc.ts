import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * The Windows sandbox: Microsoft MXC, through its `wxc-exec.exe`.
 *
 * `wxc-exec` gives a program only the environment that its request names, and
 * OpenScience knows that environment only when it spawns. So a sandboxed
 * process starts as OpenScience itself with a hidden argument ({@link run}),
 * which adds the environment it was given and starts `wxc-exec`.
 *
 * This file loads before the CLI does, so it imports nothing of OpenScience.
 */
export namespace Mxc {
  export const LAUNCHER_ARG = "__openscience_mxc_launcher__"
  const REQUEST_VERSION = "1.0.0"
  /** Windows refuses a longer command line. */
  const COMMAND_LIMIT = 32_766
  const win = path.win32

  /** What a sandboxed process may do, from the strongest rule to the weakest. */
  export interface Policy {
    hidden: string[]
    /** Stays unwritable inside a writable folder. */
    readOnly: string[]
    writable: string[]
    readable: string[]
    /** The private temp folder. No rule applies to it. */
    temporary: string
    network: boolean
    /** The local address of the proxy, when the process may reach listed hosts
     * only. MXC sets it as HTTP_PROXY and HTTPS_PROXY, and removes NO_PROXY. */
    proxy?: string
  }

  export interface Launch {
    program: string
    argv: string[]
    /** Set over the environment of the launcher. */
    environment: Record<string, string>
    /** Folders to put first on PATH. */
    folders: string[]
    policy: Policy
  }

  const inside = (parent: string, child: string) => {
    const value = win.relative(parent, child)
    return value !== ".." && !value.startsWith(`..${win.sep}`) && !win.isAbsolute(value)
  }
  const covered = (folders: string[], file: string) => folders.some((folder) => inside(folder, file))

  /** Windows compares names without regard to capitals, so one spelling is enough. */
  const unique = (paths: string[]) => [
    ...new Map(paths.map((value) => [win.normalize(value).toLowerCase(), value])).values(),
  ]

  /**
   * MXC lets the most specific path decide, also when it opens something in a
   * hidden folder. So what a stronger rule covers is left out here.
   */
  export function filesystem(policy: Policy) {
    const free = (value: string) => value === policy.temporary || !covered(policy.hidden, value)
    const readOnly = policy.readOnly.filter(free)
    const same = new Set(readOnly.map((value) => win.normalize(value).toLowerCase()))
    const writable = [...policy.writable, policy.temporary].filter(
      (value) => free(value) && !same.has(win.normalize(value).toLowerCase()),
    )
    return {
      readwritePaths: unique(writable),
      // A folder that is only readable must not close a part of a writable one.
      readonlyPaths: unique([
        ...readOnly,
        ...policy.readable.filter((value) => free(value) && !covered(writable, value)),
      ]),
      deniedPaths: unique(policy.hidden),
    }
  }

  /**
   * The folders above each hidden or read-only path that a program could
   * rename. MXC goes by the name of a path: after a rename, the rule would
   * protect a name that leads to nothing.
   */
  export function pinned(policy: Policy): string[] {
    const rules = filesystem(policy)
    const guarded = [...rules.deniedPaths, ...policy.readOnly]
    return unique(
      guarded.flatMap((value) => {
        const root = rules.readwritePaths
          .filter((folder) => inside(folder, value))
          .toSorted((a, b) => a.length - b.length)[0]
        if (!root) return []
        const parts = win.relative(root, win.dirname(value)).split(win.sep).filter(Boolean)
        if (parts[0] === "..") return []
        // The writable folder itself can move as well, into another writable one.
        return [root, ...parts.map((_, index) => win.join(root, ...parts.slice(0, index + 1)))]
      }),
    ).toSorted((a, b) => a.length - b.length)
  }

  /** MXC refuses to start when the folder above a hidden path is missing. Then
   * the highest missing folder is hidden, so nothing can appear there either. */
  export function deniable(file: string): string {
    const parent = path.dirname(file)
    return parent === file || fs.existsSync(parent) ? file : deniable(parent)
  }

  /** One argument, as most programs read it. */
  function quoted(value: string) {
    if (value !== "" && !/[\s"]/.test(value)) return value
    // A backslash is special only before a quote, the closing one included.
    return `"${value.replace(/(\\*)("|$)/g, (_, slashes: string, quote: string) => slashes + slashes + (quote ? '\\"' : ""))}"`
  }

  /** `cmd.exe` runs these files, and it reads quotes in another way. Inside
   * quotes only these characters keep a meaning, and nothing takes it away. */
  function batch(argv: string[]) {
    if (argv.some((value) => /["%\r\n]/.test(value)))
      throw new Error(`${argv[0]} is a script of cmd.exe, which cannot take an argument with ", % or a line break`)
    const shell = win.join(system()[0]!, "System32", "cmd.exe")
    return `${quoted(shell)} /d /v:off /s /c "${argv.map((value) => `"${value}"`).join(" ")}"`
  }

  /** One Windows command line that a program splits back into `argv`. */
  export function commandLine(argv: string[]): string {
    if (argv.some((value) => value.includes("\0"))) throw new Error("A command cannot contain a NUL character")
    const line = (/\.(cmd|bat)$/i.test(argv[0] ?? "") ? [batch(argv)] : argv.map(quoted)).join(" ")
    if (line.length > COMMAND_LIMIT)
      throw new Error(
        `The command is too long for Windows: ${line.length} characters, and ${COMMAND_LIMIT} are possible`,
      )
    return line
  }

  /** The environment of the program. Names count without regard to capitals:
   * with both `Path` and `PATH`, it is not defined which one a program gets. */
  export function environment(base: NodeJS.ProcessEnv, launch: Pick<Launch, "environment" | "folders">) {
    const result = new Map<string, { name: string; value: string }>()
    const set = (name: string, value: string | undefined) => {
      // Windows keeps the current folder of each drive in names such as `=C:`.
      if (value === undefined || name === "" || name.startsWith("=")) return
      result.set(name.toUpperCase(), { name, value })
    }
    for (const [name, value] of Object.entries(base)) set(name, value)
    for (const [name, value] of Object.entries(launch.environment)) set(name, value)
    if (launch.folders.length) {
      const current = result.get("PATH")
      set(current?.name ?? "PATH", [...launch.folders, ...(current?.value ? [current.value] : [])].join(win.delimiter))
    }
    // MXC refuses a request without these two.
    if (!result.has("SYSTEMROOT")) set("SystemRoot", "C:\\Windows")
    if (!result.has("LOCALAPPDATA")) set("LOCALAPPDATA", win.join(os.homedir(), "AppData", "Local"))
    return [...result.values()].map(({ name, value }) => `${name}=${value}`)
  }

  /** The file of a program given by name. MXC starts files only, and looks for
   * neither `npx.cmd` nor the PATH of the new environment. */
  export function locate(argv: string[], env: string[]): string[] {
    const [name = "", ...args] = argv
    if (/[\\/]/.test(name)) return argv
    const PATH = env.find((line) => /^path=/i.test(line))?.slice(5) ?? ""
    const file = Bun.which(name, { PATH })
    if (!file) throw new Error(`the program ${name} was not found`)
    return [file, ...args]
  }

  export function request(launch: Launch, cwd: string, base: NodeJS.ProcessEnv) {
    const { network, proxy } = launch.policy
    const open = network && proxy === undefined
    const env = environment(base, launch)
    return {
      version: REQUEST_VERSION,
      containment: "processcontainer",
      process: {
        commandLine: commandLine(locate(launch.argv, env)),
        cwd,
        env,
        inheritDefaultEnv: false,
      },
      filesystem: filesystem(launch.policy),
      network: {
        egress: { default: open ? "allow" : "deny" },
        // With a proxy, MXC demands both and still closes every other local port.
        ingress: {
          default: open || proxy !== undefined ? "allow" : "deny",
          hostLoopback: open || proxy !== undefined ? "allow" : "deny",
        },
      },
      ...(proxy === undefined ? {} : { runtimeConfig: { networkProxy: proxy } }),
      // PowerShell and many programs do not start without a desktop.
      ui: { disable: false },
      processContainer: { capabilities: ["registryRead"], ui: { isolation: "desktop" } },
    }
  }

  /** What every program needs to read. */
  export function system(env: NodeJS.ProcessEnv = process.env) {
    return unique(
      [
        env.SystemRoot ?? "C:\\Windows",
        env.ProgramFiles ?? "C:\\Program Files",
        env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
        env.ProgramData ?? "C:\\ProgramData",
      ].filter((value) => win.isAbsolute(value)),
    )
  }

  /** The `wxc-exec.exe` of this installation. */
  export function executable(): string | undefined {
    const file = process.env.OPENSCIENCE_WXC_EXEC_PATH || path.join(path.dirname(process.execPath), "wxc-exec.exe")
    return path.isAbsolute(file) && fs.existsSync(file) ? file : undefined
  }

  /** Whether MXC works here. An old Windows cannot run it. */
  export function works(program: string): boolean {
    return problem(program, [win.join(system()[0]!, "System32", "cmd.exe"), "/d", "/c", "exit 0"]) === undefined
  }

  /** Whether the Windows service that opens files on web servers runs. */
  export function webClient(): boolean {
    const program = win.join(system()[0]!, "System32", "sc.exe")
    const result = spawnSync(program, ["query", "WebClient"], { encoding: "utf8", timeout: 5_000, windowsHide: true })
    return running(result.stdout ?? "")
  }

  /** The state of a service in the answer of `sc.exe`: 4 is running, in every language. */
  export function running(answer: string): boolean {
    return /:\s+4\s+\S+\s*$/m.test(answer)
  }

  /** Why a command that changes nothing fails in the sandbox. Undefined when it works. */
  export function problem(program: string, argv: string[], readable: string[] = [], tries = 3): string | undefined {
    const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "openscience-mxc-"))
    try {
      const launch: Launch = {
        program,
        argv,
        environment: {},
        folders: [],
        policy: {
          hidden: [],
          readOnly: [],
          writable: [],
          readable: [...system(), ...readable.map((folder) => fs.realpathSync.native(folder))],
          temporary,
          network: false,
        },
      }
      const file = path.join(temporary, "request.json")
      fs.writeFileSync(file, JSON.stringify(request(launch, temporary, process.env)), { flag: "wx", mode: 0o600 })
      const result = spawnSync(program, ["--config", file], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true,
      })
      if (result.status === 0) return
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
      // The first start of new programs can be slow, and about 1 of 100 starts
      // of the bash in Git 2.98.0-rc1 crashes without a word.
      if ((result.status === null || !output || output.startsWith(NOT_STARTED)) && tries > 1)
        return problem(program, argv, readable, tries - 1)
      const reason = result.status === null ? (result.error?.message ?? "it was stopped") : `exit code ${result.status}`
      return `${reason} ${output}`.trim().slice(0, 1000)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }

  /** Write what {@link run} needs into the private temp folder. */
  export function prepare(launch: Launch): string {
    const file = path.join(launch.policy.temporary, "openscience-launch.json")
    fs.writeFileSync(file, JSON.stringify(launch), { flag: "wx", mode: 0o600 })
    return file
  }

  /**
   * Keep these folders open without permission to delete them. While they are
   * open, Windows refuses to rename or remove them; what is in them can change
   * as usual.
   */
  export async function hold(folders: string[]) {
    const existing = folders.filter((folder) => fs.existsSync(folder))
    if (!existing.length) return { release() {} }
    const { dlopen, FFIType } = await import("bun:ffi")
    const library = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64],
        returns: FFIType.i64_fast,
      },
      CloseHandle: { args: [FFIType.i64_fast], returns: FFIType.i32 },
    })
    const FILE_READ_ATTRIBUTES = 0x80
    const FILE_LIST_DIRECTORY = 0x1
    const SHARE_READ_WRITE = 0x3
    const OPEN_EXISTING = 3
    const OPEN_A_FOLDER = 0x02000000
    const handles: (number | bigint)[] = []
    const release = () => {
      for (const handle of handles.splice(0)) library.symbols.CloseHandle(handle)
      library.close()
    }
    for (const folder of existing) {
      const name = Buffer.from(`${win.toNamespacedPath(folder)}\0`, "utf16le")
      const handle = library.symbols.CreateFileW(
        name,
        // Windows ignores the share mode of a handle that only reads attributes.
        FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY,
        SHARE_READ_WRITE,
        null,
        OPEN_EXISTING,
        OPEN_A_FOLDER,
        0,
      )
      if (Number(handle) === -1) {
        release()
        throw new Error(`cannot keep ${folder} in place, so its protected files would not be safe`)
      }
      handles.push(handle)
    }
    return { release }
  }

  /** What `wxc-exec` writes, with exit code 66, when Windows could not load the program. */
  const NOT_STARTED = "The target executable exited with STATUS_DLL_INIT_FAILED"

  /** What to tell when Windows ended the program because of a fault. */
  export function crashed(code: number): string | undefined {
    const status = code >>> 0
    // Ctrl+C ends a program with 0xC000013A.
    if (status < 0xc0000000 || status === 0xc000013a) return
    return `The program crashed with the Windows error 0x${status.toString(16).toUpperCase()}. A part of the command may have run.\n`
  }

  /** Read exit codes as Windows has them. Bun keeps only their last part, so
   * that the crash 0xC0000005 looks like an ordinary 5. */
  async function exitCodes() {
    if (process.platform !== "win32") return
    const { dlopen, FFIType } = await import("bun:ffi")
    const library = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      GetExitCodeProcess: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    }).symbols
    const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    return (pid: number) => {
      const handle = library.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      return () => {
        const code = Buffer.alloc(4)
        const known = handle && library.GetExitCodeProcess(handle, code)
        if (handle) library.CloseHandle(handle)
        return known ? code.readUInt32LE() : undefined
      }
    }
  }

  /**
   * Let a bash create `file` just before it runs its command. Undefined when that
   * is not possible: the user has a BASH_ENV, or bash would change the path.
   */
  export function mark(file: string, base: NodeJS.ProcessEnv): Record<string, string> | undefined {
    if (base.BASH_ENV !== undefined || /[$`'"]/.test(file)) return
    const script = `${file}.sh`
    const slashed = (value: string) => value.replaceAll("\\", "/")
    fs.writeFileSync(script, `unset BASH_ENV\n: > '${slashed(file)}'\n`, { flag: "wx", mode: 0o600 })
    return { BASH_ENV: slashed(script) }
  }

  /**
   * Run `wxc-exec` for a bash, and run it once more when the bash did not start.
   * About 1 of 400 starts of the bash in Git 2.98.0-rc1 ends with a message of
   * `wxc-exec`. On ARM, about 1 of 100 crashes without a word (microsoft/mxc#1991).
   * Then only a missing `begun` proves that nothing of the command ran.
   */
  export async function start(command: string[], begun?: string, tries = 2): Promise<number> {
    const codes = await exitCodes()
    const child = spawn(command[0]!, command.slice(1), { stdio: ["inherit", "inherit", "pipe"], windowsHide: true })
    const status = child.pid === undefined ? undefined : codes?.(child.pid)
    // Written at once, so nothing is lost when the launcher exits.
    const write = (chunk: Buffer) => {
      try {
        for (let rest = chunk; rest.length;) rest = rest.subarray(fs.writeSync(2, rest))
      } catch {
        // Nobody reads the errors any more.
      }
    }
    const state: { held?: Buffer } = { held: Buffer.alloc(0) }
    child.stderr!.on("data", (chunk: Buffer) => {
      if (!state.held) return write(chunk)
      state.held = Buffer.concat([state.held, chunk])
      const text = state.held.toString().trimStart()
      if (text.startsWith(NOT_STARTED) || NOT_STARTED.startsWith(text)) return
      write(state.held)
      state.held = undefined
    })
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (value) => resolve(value ?? 1))
    })
    const crash = crashed(status?.() ?? code)
    const refused = code === 66 && state.held?.toString().trimStart().startsWith(NOT_STARTED)
    if (tries > 1 && (refused || (crash && begun !== undefined && !fs.existsSync(begun))))
      return start(command, begun, tries - 1)
    if (state.held) write(state.held)
    if (crash) write(Buffer.from(crash))
    return code
  }

  /** The hidden launcher: start the program of a launch file in the sandbox and
   * return its exit code. It never starts the program in another way. */
  export async function run(file: string): Promise<number> {
    const launch = JSON.parse(fs.readFileSync(file, "utf8")) as Launch
    // A terminal must stay the terminal of the program, so its errors cannot be read here.
    const bash = win.basename(launch.argv[0] ?? "").toLowerCase() === "bash.exe" && !process.stderr.isTTY
    const begun = path.join(path.dirname(file), "openscience-begun")
    const marked = bash ? mark(begun, { ...process.env, ...launch.environment }) : undefined
    Object.assign(launch.environment, marked)
    const target = path.join(path.dirname(file), "openscience-request.json")
    fs.writeFileSync(target, JSON.stringify(request(launch, process.cwd(), process.env)), { flag: "wx", mode: 0o600 })
    const held = await hold(pinned(launch.policy))
    try {
      // In a terminal, Ctrl+C is for the program. The launcher stays until it ends.
      process.on("SIGINT", () => {})
      const command = [launch.program, "--config", target]
      if (bash) return await start(command, marked && begun)
      const child = spawn(command[0]!, command.slice(1), { stdio: "inherit", windowsHide: true })
      return await new Promise<number>((resolve, reject) => {
        child.once("error", reject)
        child.once("exit", (code) => resolve(code ?? 1))
      })
    } finally {
      held.release()
      // It holds the environment, which can have secrets.
      fs.rmSync(target, { force: true })
    }
  }
}
