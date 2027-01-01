import path from "path"
import os from "os"
import fs from "fs"
import { spawn, spawnSync } from "child_process"
import { lazy } from "@synsci/util/lazy"
import { Log } from "@/util/log"
import { GitBash } from "@/shell/git-bash"
import { Shell } from "@/shell/shell"
import { Filesystem } from "@/util/filesystem"
import { EgressRuntime } from "./egress-runtime"
import * as EgressShim from "./egress-shim"
import type { SandboxBackend } from "./backend"
import { GitGuard } from "./git-guard"
import { GitIdentity } from "./git-identity"
import { HardLinks } from "./hard-links"
import { Global } from "@/global"
import { SafeFileIO } from "@/file/safe-io"
import { Mxc } from "./mxc"
import { RunPaths } from "./run-paths"
import { HostPrograms } from "@/process/host-programs"
import { isSourceRuntime, selfArgs } from "@/process/source-runtime"

const log = Log.create({ service: "sandbox" })

/**
 * OS-level execution sandbox for the agent's shell commands.
 *
 * The permission system decides *whether* a command runs; it is an approval
 * layer, not an isolation boundary — an approved (or auto-approved) command
 * otherwise executes with the full authority of the user running OpenScience.
 * This module adds the missing boundary: it wraps the command in a real OS
 * sandbox so that, regardless of what the command tries to do, it cannot write
 * outside the workspace (plus temp dirs) and — optionally — cannot reach the
 * network.
 *
 *   - macOS  → Seatbelt via `sandbox-exec` (an SBPL profile).
 *   - Linux  → `bubblewrap` (bwrap) mount namespaces.
 *   - other  → no backend; the caller decides whether to warn, error, or run.
 *
 * Both backends are deny-by-default and expose only system/runtime roots plus
 * explicit session grants. Linux bubblewrap starts from its native empty tmpfs
 * root; mounting the host root, even read-only, would defeat read isolation.
 */
export namespace Sandbox {
  export type Backend = SandboxBackend

  export interface Policy {
    /** Absolute paths the sandboxed process may write to. */
    writable: string[]
    /** Absolute grant/runtime roots the process may read. */
    readable?: string[]
    /** Readable roots that must remain unwritable even below a writable
     * ancestor (for example an exact scientific runtime inside a project). */
    readOnly?: string[]
    /** Paths inside a writable root that stay unwritable even if a folder
     * above them is renamed. They may not exist yet. */
    protected?: string[]
    /** Exact ancestor directories that a resolver may enumerate while walking
     * toward an allowed subtree. Children are not made readable. */
    readableExact?: string[]
    /** Exact host files the sandboxed process must not be able to read. */
    unreadable?: string[]
    /** Canonical host sources that must also appear at stable lexical paths
     * inside a Linux mount namespace (for example the managed data-root
     * symlink). The source is resolved before spawn; bubblewrap never follows
     * the caller-provided lexical spelling on the host. */
    readableAliases?: MountAlias[]
    readOnlyAliases?: MountAlias[]
    writableAliases?: MountAlias[]
    unreadableAliases?: MountAlias[]
    /** Set only when the run has paths of its own (see {@link RunPaths}). */
    run?: RunRules
    /** Whether the sandboxed process may reach the network. */
    network: boolean
    /** The user approved this one command reaching the network: sockets are
     * allowed while filesystem confinement stays exactly as it is. */
    escalatedNetwork?: boolean
    /** The way to the proxy, for a command that may reach listed hosts only. */
    egress?: EgressRuntime.Route
  }

  export interface RunRules {
    /** The writable folders, and the read-only paths in them, from the outermost
     * in: the last one that contains a path decides. */
    limits: Array<{ path: string; write: boolean }>
    /** The host's symlinks on the way to a granted folder. With the same links
     * in the sandbox, every spelling leads to the one real path, so a rule on
     * that path holds at all of them. A mount per spelling would need the rule
     * repeated, and cannot be made where the link itself is visible. */
    links: Array<{ path: string; target: string }>
    /** What to mask. Bubblewrap needs the kind, and a second look at the disk
     * while the mounts are listed could fail and leave one out. */
    hidden: Array<{ path: string; folder: boolean }>
    /** The private temp folder, which no rule applies to. */
    temporary: string
  }

  export interface MountAlias {
    source: string
    destination: string
  }

  /** A ready-to-spawn argv: `spawn(file, args)` with no shell wrapping. */
  export interface Spec {
    file: string
    args: string[]
  }

  /** User-facing config knobs (mirrors Config.Sandbox, kept dependency-free). */
  export interface Options {
    enabled?: boolean
    /** `allowlist`: only the allowed hosts, through the proxy of OpenScience. */
    network?: "allow" | "deny" | "allowlist"
    allowWrite?: string[]
    onUnavailable?: "warn" | "error" | "allow"
  }

  export interface Plan {
    /** Program to spawn. */
    file: string
    /** Args when running sandboxed; undefined when running the raw command. */
    args?: string[]
    /** `shell` option to pass to spawn (a shell path for the raw command, else false). */
    useShell: string | false
    /** True when the command is wrapped in an OS sandbox. */
    sandboxed: boolean
    backend: Backend
    /** Unique owner-only host temp directory granted only to this process. */
    temporary?: string
    /** One-time human-readable note (e.g. sandbox requested but unavailable). */
    warning?: string
  }

  /** Result of wrapping a raw argv (used by the notebook/R kernels). */
  export interface Wrapped {
    /** Program to spawn — the backend wrapper when sandboxed, else the original file. */
    file: string
    /** Args to spawn — the original argv is preserved at the tail when sandboxed. */
    args: string[]
    sandboxed: boolean
    backend: Backend
    /** Unique owner-only host temp directory granted only to this process. */
    temporary?: string
    warning?: string
    /** What of the given `environment` the caller sets for {@link file}. */
    environment: Record<string, string | undefined>
  }

  export class UnavailableError extends Error {
    constructor(message: string) {
      super(message)
      this.name = "SandboxUnavailableError"
    }
  }

  // ── backend detection ───────────────────────────────────────────────────────

  function probeBubblewrap(bin: string): boolean {
    // bwrap can exist yet fail at runtime when unprivileged user namespaces are
    // disabled (kernel.unprivileged_userns_clone=0, some hardened distros), and
    // --unshare-pid needs a usable PID namespace. Probe with the same namespace
    // ops the real sandbox uses so detection matches enforcement.
    try {
      const res = spawnSync(bin, [...bubblewrapArgs({ writable: [], network: false }), "--", "/usr/bin/true"], {
        stdio: "ignore",
        timeout: 5000,
      })
      return res.status === 0
    } catch {
      return false
    }
  }

  const detected = lazy<Backend>(() => {
    if (process.platform === "darwin") {
      return HostPrograms.which("sandbox-exec") ? "seatbelt" : "none"
    }
    if (process.platform === "linux") {
      const bin = HostPrograms.which("bwrap")
      if (!bin) return "none"
      return probeBubblewrap(bin) ? "bubblewrap" : "none"
    }
    if (process.platform === "win32") {
      const program = Mxc.executable()
      return program && Mxc.works(program) ? "mxc" : "none"
    }
    return "none"
  })

  /** The sandbox backend usable on this machine right now, or "none". */
  export function backend(): Backend {
    return detected()
  }

  export function available(): boolean {
    return backend() !== "none"
  }

  /** Backend + platform summary for status output (CLI `doctor`, GUI panel). */
  export function describe(): {
    platform: NodeJS.Platform
    backend: Backend
    available: boolean
    readIsolation: "grant_only" | "unavailable"
    networkIsolation: "deny_all" | "unavailable"
    tool?: string
    reason?: string
  } {
    const b = backend()
    if (b === "seatbelt") {
      return {
        platform: process.platform,
        backend: b,
        available: true,
        readIsolation: "grant_only",
        networkIsolation: "deny_all",
        tool: "sandbox-exec",
      }
    }
    if (b === "bubblewrap") {
      return {
        platform: process.platform,
        backend: b,
        available: true,
        readIsolation: "grant_only",
        networkIsolation: "deny_all",
        tool: "bwrap",
      }
    }
    if (b === "mxc") {
      return {
        platform: process.platform,
        backend: b,
        available: true,
        readIsolation: "grant_only",
        networkIsolation: "deny_all",
        tool: "wxc-exec.exe",
      }
    }
    const reason =
      process.platform === "darwin"
        ? "sandbox-exec not found on PATH"
        : process.platform === "linux"
          ? "bubblewrap (bwrap) is not installed, or unprivileged user namespaces are disabled"
          : process.platform === "win32"
            ? Mxc.executable()
              ? "this Windows version cannot run the sandbox; it needs Windows 11 version 24H2 or later, with current updates"
              : "wxc-exec.exe is missing from this installation"
            : `no sandbox backend for platform "${process.platform}"`
    return {
      platform: process.platform,
      backend: "none",
      available: false,
      readIsolation: "unavailable",
      networkIsolation: "unavailable",
      reason,
    }
  }

  // ── writable-path assembly ──────────────────────────────────────────────────

  const temporaryRoots = new Set<string>()

  /** Allocate a temp root for one spawned sandbox. Sharing one per server lets
   * mutually untrusted projects/sessions read and overwrite each other's temp
   * files, even when the main workspace grants are disjoint. */
  function privateTemp(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `openscience-sandbox-${process.pid}-`))
    fs.chmodSync(directory, 0o700)
    const canonical = fs.realpathSync.native(directory)
    temporaryRoots.add(canonical)
    return canonical
  }

  /** Release the per-spawn temp root. Only roots allocated by this module can
   * be removed, so a forged Plan cannot turn this helper into a deletion API. */
  export function cleanup(input: Pick<Plan, "temporary"> | Pick<Wrapped, "temporary">): void {
    const temporary = input.temporary
    if (!temporary || !temporaryRoots.delete(temporary)) return
    GitGuard.release()
    try {
      fs.rmSync(temporary, { recursive: true, force: true })
    } catch (error) {
      // A killed/malicious child may leave restrictive modes behind. The
      // unique 0700 root remains isolated even if best-effort reclamation
      // cannot remove it immediately.
      log.warn("failed to clean sandbox temp directory", { temporary, error })
    }
  }

  process.once("exit", () => {
    for (const temporary of [...temporaryRoots]) cleanup({ temporary })
    GitGuard.sweep(true)
  })

  function runtimePath(temporary: string, runtime: { python?: string; path?: string } | undefined, b: SandboxBackend) {
    const value = selectedPath(temporary, runtime)
    return value !== undefined && b === "mxc" ? GitBash.withoutPrograms(value) : value
  }

  function selectedPath(temporary: string, runtime?: { python?: string; path?: string }) {
    if (!runtime?.python) return runtime?.path
    const bin = path.join(temporary, "runtime", "bin")
    fs.mkdirSync(bin, { recursive: true })
    // A symlink placed outside a venv loses its pyvenv.cfg lookup and starts
    // the base interpreter instead. exec preserves the selected binary path.
    const wrapper = `#!/bin/sh\nexec '${runtime.python.replaceAll("'", "'\\''")}' "$@"\n`
    // Windows Python installations carry DLLs beside python.exe and cannot
    // rely on privileged symlink creation. Keep their selected directory first.
    // Most have no python3.exe: without the wrapper, Git Bash finds the shortcut
    // to the Microsoft Store, which does not start in the sandbox.
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(bin, "python3"), wrapper, { flag: "wx" })
      return [path.dirname(runtime.python), bin, runtime.path ?? HostPrograms.userPath()]
        .filter(Boolean)
        .join(path.delimiter)
    }
    for (const name of ["python", "python3"]) {
      fs.writeFileSync(path.join(bin, name), wrapper, { flag: "wx", mode: 0o700 })
    }
    return [bin, runtime.path ?? HostPrograms.userPath()].filter(Boolean).join(path.delimiter)
  }

  /** Where the Linux sandbox has the way to the proxy. */
  const EGRESS = "/run/openscience"
  /** The helper's port. Each sandbox has its own network, so it is always free. */
  const EGRESS_PORT = 3128

  /**
   * Start the helper, wait until it listens, then become the command. The two
   * parentheses matter: the command would otherwise have a child that it did not
   * start. `env -i` and `/`: nothing of the project or the user may configure it.
   */
  const START_HELPER = `
ready=/tmp/.openscience-egress
(cd / && /usr/bin/env -i BUN_BE_BUN=1 ${EGRESS}/bun ${EGRESS}/egress/${EgressShim.HELPER} ${EGRESS}/egress/${EgressShim.SOCKET} ${EGRESS_PORT} "$ready" </dev/null >/dev/null 2>&1 &)
n=0
while [ ! -e "$ready" ]; do
  n=$((n + 1))
  if [ "$n" -gt 500 ]; then
    echo "OpenScience could not start the network helper in the sandbox, so the command did not run." >&2
    exit 126
  fi
  PATH="$PATH:/usr/bin:/bin" sleep 0.01
done
PATH="$PATH:/usr/bin:/bin" rm -f "$ready"
exec "$@"`

  /** Send the command's tools to the proxy, whatever proxy the user has. */
  function proxyEnvironment(proxy: string) {
    const both = (name: string, value: string) => [`${name}=${value}`, `${name.toUpperCase()}=${value}`]
    return [
      ...both("http_proxy", proxy),
      ...both("https_proxy", proxy),
      ...both("all_proxy", ""),
      // What a command starts itself is in its own sandbox, so not behind the proxy.
      ...both("no_proxy", "localhost,127.0.0.1,::1"),
      // Node's own fetch looks at these variables only when told to.
      "NODE_USE_ENV_PROXY=1",
    ]
  }

  const proxyAddress = (route: { port: number; secret: string }) => `http://os:${route.secret}@127.0.0.1:${route.port}`

  function withEgress(argv: string[], temporary: string, egress?: EgressRuntime.Route) {
    if (!egress) return argv
    if (egress.kind === "socket")
      return [
        "/bin/sh",
        "-c",
        START_HELPER,
        "sh",
        "/usr/bin/env",
        ...proxyEnvironment(`http://127.0.0.1:${EGRESS_PORT}`),
        ...argv,
      ]
    // Other users of this computer can read the arguments of a process, and the
    // secret would let them use the proxy. The private temp folder is not theirs.
    const file = path.join(temporary, "proxy-environment")
    fs.writeFileSync(
      file,
      proxyEnvironment(proxyAddress(egress))
        .map((line) => `export ${line}\n`)
        .join(""),
      { flag: "wx", mode: 0o600 },
    )
    return ["/bin/sh", "-c", '. "$1"; shift; exec "$@"', "sh", file, ...argv]
  }

  /** What the run gives to the agent's own processes. Set inside the sandbox, so
   * that nothing outside it, such as its launcher, ever sees the values.
   * A command with approved network can carry the user's publishing login, so
   * no folder where a command could have put its own `git` comes first there. */
  const runFolders = (approved?: boolean) =>
    RunPaths.folders().filter((folder) => !approved || !HostPrograms.writable(folder))

  function withRunEnvironment(argv: string[], approved?: boolean) {
    const folders = runFolders(approved)
    const first = folders.length
      ? ["/bin/sh", "-c", 'PATH="$1${PATH:+:$PATH}"; export PATH; shift; exec "$@"', "sh", folders.join(path.delimiter)]
      : []
    const variables = RunPaths.variables()
    return [...(variables.length ? ["/usr/bin/env", ...variables] : []), ...first, ...argv]
  }

  function withTempEnvironment(argv: string[], temporary: string, policy: Policy, runtimePath?: string) {
    const command = [
      "/usr/bin/env",
      `TMPDIR=${temporary}`,
      `TMP=${temporary}`,
      `TEMP=${temporary}`,
      // zsh does not use TMPDIR for here-documents or process substitutions.
      // Its independent TMPPREFIX defaults to /tmp/zsh, which is deliberately
      // read-only inside the sandbox. Keep those files in the same private,
      // owner-only temp root as every other runtime.
      `TMPPREFIX=${path.join(temporary, "zsh")}`,
      ...(runtimePath ? [`PATH=${runtimePath}`] : []),
      ...argv,
    ]
    return withEgress(command, temporary, policy.egress)
  }

  /** The program to start in the sandbox, and what else it must read. On Windows,
   * not every Git Bash works there, and `cmd.exe` cannot take the agent's commands. */
  function program(file: string, script = false): { file: string; readable: string[] } {
    if (backend() !== "mxc") return { file, readable: [] }
    const bash = /^(ba)?sh(\.exe)?$/i.test(path.basename(file))
    if (!bash && !script) return { file, readable: [] }
    const selected = GitBash.select([...new Set([...(bash ? [file] : []), ...Shell.gitBash()])])
    return { file: selected, readable: [GitBash.root(selected)] }
  }

  /** Windows: whether commands of the agent can start. Undefined elsewhere. */
  export function shell(): { ok: true; file: string } | { ok: false; reason: string } | undefined {
    if (backend() !== "mxc") return
    try {
      return { ok: true, file: GitBash.select(Shell.gitBash()) }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Windows: something on this computer that weakens the sandbox. */
  export function warning(): string | undefined {
    if (backend() !== "mxc" || !Mxc.webClient()) return
    return "The Windows service WebClient runs. A command can make it send a request to a server, also when its own network is closed. Stop the service if you do not need it."
  }

  /** Windows: every name to hide, so that a second name of a file does not open it.
   * The folders of OpenScience itself are not searched: a project in its trash
   * can share files with other projects, and those must stay readable. */
  function hiddenNames(paths: string[]): string[] {
    const own = [Global.Path.data, Global.Path.state]
    const searched = paths.filter(
      (value) => !HardLinks.folder(value) || !own.some((folder) => Filesystem.contains(folder, value)),
    )
    return [...paths.map(Mxc.deniable), ...HardLinks.others(searched)]
  }

  /** What the sandbox sets for a command, beside what its caller gives it. */
  interface Setting {
    temporary: string
    runtimePath?: string
    /** A process of the agent: it gets --sandbox-env and --sandbox-path. */
    agent?: boolean
    /** The user approved its network access. */
    approved?: boolean
  }

  /** Windows has no `env` program, so the launcher sets these instead. */
  function mxcSpec(argv: string[], policy: Policy, setting: Setting): Spec {
    const { temporary } = setting
    const program = Mxc.executable()
    if (!program) throw new UnavailableError("wxc-exec.exe is no longer in this installation")
    const proxy = policy.egress?.kind === "port" ? policy.egress : undefined
    if (policy.egress && !proxy) throw new UnavailableError("The Windows sandbox reaches the proxy through a port only")
    const lines = [
      ...["TMPDIR", "TMP", "TEMP"].map((name) => `${name}=${temporary}`),
      ...(setting.runtimePath ? [`PATH=${setting.runtimePath}`] : []),
      ...(setting.agent ? RunPaths.variables() : []),
      // MXC sets the address itself.
      ...(proxy ? ["NODE_USE_ENV_PROXY=1"] : []),
    ]
    const limits = policy.run?.limits ?? []
    const file = Mxc.prepare({
      program,
      argv,
      environment: Object.fromEntries(
        lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      ),
      folders: setting.agent ? runFolders(setting.approved) : [],
      policy: {
        hidden: hiddenNames(policy.unreadable ?? []),
        readOnly: [
          ...(policy.readOnly ?? []),
          ...(policy.protected ?? []),
          ...limits.filter((item) => !item.write).map((item) => item.path),
        ],
        writable: [...policy.writable, ...limits.filter((item) => item.write).map((item) => item.path)],
        readable: [...Mxc.system(), ...(policy.readable ?? [])],
        temporary,
        // As on Linux and macOS: only a command that the user approved gets it.
        network: policy.escalatedNetwork === true,
        ...(proxy ? { proxy: proxyAddress(proxy) } : {}),
      },
    })
    return { file: process.execPath, args: [...selfArgs(), Mxc.LAUNCHER_ARG, file] }
  }

  /** The program to spawn for `argv`, with its settings, in the active sandbox. */
  function launchSpec(argv: string[], policy: Policy, setting: Setting): Spec {
    if (backend() === "mxc") return mxcSpec(argv, policy, setting)
    const command = setting.agent ? withRunEnvironment(argv, setting.approved) : argv
    return specForArgv(withTempEnvironment(command, setting.temporary, policy, setting.runtimePath), policy)!
  }

  /** Stable writable config/cache roots for tools launched through the shell.
   * The OS sandbox intentionally leaves the user's home read-only; without
   * these overrides Git and scientific runtimes either warn, rebuild caches
   * for every command, or fail before useful work starts. */
  export function cacheEnvironment(workspace: string) {
    const cache = path.join(workspace, ".openscience", "cache")
    return {
      MPLCONFIGDIR: path.join(cache, "matplotlib"),
      XDG_CONFIG_HOME: path.join(workspace, ".openscience", "config"),
      XDG_CACHE_HOME: path.join(cache, "xdg"),
      NUMBA_CACHE_DIR: path.join(cache, "numba"),
      JOBLIB_TEMP_FOLDER: path.join(cache, "joblib"),
      PIP_CACHE_DIR: path.join(cache, "pip"),
      UV_CACHE_DIR: path.join(cache, "uv"),
      PYTHONPYCACHEPREFIX: path.join(cache, "pycache"),
    }
  }

  /** Keep those caches out of the project's git status, where an agent would read
   * or commit them. Commands can write in this folder, so no link is followed;
   * without the file the command runs all the same. */
  export async function ignoreCache(workspace: string) {
    const file = path.join(workspace, ".openscience", "cache", ".gitignore")
    if (fs.existsSync(file) || RunPaths.refuses(file, "write")) return
    await SafeFileIO.ensureDirectory(path.dirname(file))
      .then(() => SafeFileIO.write(file, "*\n"))
      .catch((error) => log.warn("could not keep the command caches out of git status", { error }))
  }

  const unsearchable = (file: string, error: unknown) =>
    new UnavailableError(
      `OpenScience did not start this process: it cannot look up ${file} (${(error as NodeJS.ErrnoException).code}), so it cannot enforce the sandbox paths of this run. Check the permissions of the folders above it.`,
    )

  /** The kind of a path for a rule that must hold, or undefined when it is not there. */
  function lookup(file: string) {
    try {
      return fs.statSync(file).isDirectory() ? "folder" : "file"
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw unsearchable(file, error)
    }
  }

  /** Canonicalize an existing path or a nonexistent tail below its nearest
   * existing ancestor. Relative paths and broken symlink ancestors are
   * ambiguous policy inputs and are dropped fail-closed. With `strict`, a path
   * that cannot be looked up is an error: a command can cause that with a
   * `chmod`, and dropping a path to hide or keep read-only would open it. */
  function canonicalPolicyPath(input: string, strict = false): string | undefined {
    if (!path.isAbsolute(input)) {
      log.warn("refusing a relative sandbox path", { path: input })
      return
    }
    let cursor = path.normalize(input)
    const tail: string[] = []
    while (true) {
      try {
        fs.lstatSync(cursor)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          if (strict) throw unsearchable(input, error)
          log.warn("refusing an unreadable sandbox path", { path: input, error })
          return
        }
        const parent = path.dirname(cursor)
        if (parent === cursor) return
        tail.unshift(path.basename(cursor))
        cursor = parent
      }
    }
    try {
      const real = fs.realpathSync.native(cursor)
      return path.join(real, ...tail)
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw unsearchable(input, error)
      log.warn("refusing an ambiguous sandbox path", { path: input, error })
      return
    }
  }

  /** Preserve an approved stable spelling when canonicalization crosses a
   * symlink. Linux starts from an empty root, so mounting only the physical
   * path would make commands that use the stable spelling fail with ENOENT.
   * The canonical source remains the sole host authority; destination is only
   * a normalized name created inside the private mount namespace. */
  function mountAliases(paths: string[]): MountAlias[] {
    const out = new Map<string, MountAlias>()
    for (const input of paths) {
      if (!input || !path.isAbsolute(input)) continue
      const destination = path.normalize(input)
      const source = canonicalPolicyPath(destination)
      if (!source || source === destination) continue
      if (tooBroadToConfine(destination)) {
        log.warn("refusing an over-broad sandbox alias destination", { path: destination })
        continue
      }
      out.set(destination, { source, destination })
    }
    return [...out.values()]
  }

  function safeMountAliases(aliases: MountAlias[] | undefined, allowBroadSource = false): MountAlias[] {
    const out = new Map<string, MountAlias>()
    for (const alias of aliases ?? []) {
      if (!path.isAbsolute(alias.source) || !path.isAbsolute(alias.destination)) continue
      const source = canonicalPolicyPath(alias.source)
      const destination = path.normalize(alias.destination)
      if (!source || source === destination || tooBroadToConfine(destination)) continue
      if (!allowBroadSource && tooBroadToConfine(source)) continue
      out.set(destination, { source, destination })
    }
    return [...out.values()]
  }

  function dedupe(paths: string[], strict = false): string[] {
    const out = new Set<string>()
    for (const p of paths)
      if (p) {
        const canonical = canonicalPolicyPath(p, strict)
        if (canonical) out.add(canonical)
      }
    return [...out]
  }

  /** A policy's paths, canonical. With run rules they already are, and must not
   * be looked up again: a command could make that fail and lose one. */
  const settled = (policy: Policy, paths: string[] = []) => (policy.run ? paths : dedupe(paths))

  /** The folders between a writable root and each guarded path. Guarding the
   * path itself is not enough: renaming one of these would carry it away, which
   * uncovers a hidden file and frees a protected name for a replacement. */
  function pinnedAncestors(guardedPaths: string[], writable: string[]): string[] {
    const result = new Set<string>()
    for (const value of guardedPaths) {
      const root = writable
        .filter((item) => value.startsWith(item + path.sep))
        .toSorted((a, b) => a.length - b.length)[0]
      if (!root) continue
      const parts = path.relative(root, path.dirname(value)).split(path.sep).filter(Boolean)
      parts.forEach((_, index) => result.add(path.join(root, ...parts.slice(0, index + 1))))
    }
    return [...result].toSorted((a, b) => a.length - b.length)
  }

  const readlink = (file: string) => {
    try {
      return fs.readlinkSync(file)
    } catch {
      // Not a link, missing, or in a folder that this user cannot search.
      return undefined
    }
  }

  /** Every symlink that the system follows to reach `paths`, as it is now. */
  export function symlinks(paths: string[]): RunRules["links"] {
    const found = new Map<string, string>()
    // Without the root: on Windows that is a part such as `C:`.
    const names = (value: string) => value.slice(path.parse(value).root.length).split(path.sep)
    for (const input of paths.filter((value) => path.isAbsolute(value))) {
      const parts = names(input)
      let cursor = path.parse(input).root
      // As many links as Linux follows, so a loop ends.
      for (let followed = 0; parts.length && followed < 40;) {
        const next = path.join(cursor, parts.shift()!)
        const target = readlink(next)
        if (target === undefined) {
          cursor = next
          continue
        }
        found.set(next, target)
        parts.unshift(...names(target))
        if (path.isAbsolute(target)) cursor = path.parse(target).root
        followed++
      }
    }
    return [...found].map(([path, target]) => ({ path, target }))
  }

  const changed = (entry: RunPaths.Entry) =>
    new UnavailableError(
      `OpenScience did not start this process: ${entry.typed} was given with --sandbox-${entry.rule}, and it is now missing or replaced. Put it back, or start the run again.`,
    )

  /** Stop unless the run's paths still lead where they did at launch. A command
   * may have put a link in place of one, to reach what nobody granted. */
  function assertUnchanged(rules: readonly RunPaths.Entry[]) {
    for (const entry of rules) {
      if ([entry.path, entry.typed].some((value) => canonicalPolicyPath(value, true) !== entry.path))
        throw changed(entry)
      // The host may delete a folder that commands write in: then there is just no grant.
      if (entry.rule !== "read-write" && !lookup(entry.path)) throw changed(entry)
    }
  }

  /** Put the run's rules in the order in which they apply. */
  function runLimits(rules: readonly RunPaths.Entry[], writable: string[]): RunRules["limits"] {
    const named = (rule: RunPaths.Rule) =>
      rules
        .filter((entry) => entry.rule === rule && writable.some((root) => Filesystem.contains(root, entry.path)))
        .map((entry) => entry.path)
    const open = [...new Set([...writable, ...named("read-write")])].filter(lookup)
    return [
      ...open.map((path) => ({ path, write: true })),
      ...named("read").map((path) => ({ path, write: false })),
    ].toSorted((a, b) => a.path.length - b.path.length)
  }

  function traversalRoots(paths: string[]): string[] {
    const result = new Set<string>()
    for (const value of dedupe(paths)) {
      let cursor = path.dirname(value)
      while (true) {
        result.add(cursor)
        const parent = path.dirname(cursor)
        if (parent === cursor) break
        cursor = parent
      }
    }
    return [...result]
  }

  /** Read-only system MIME databases consulted by Python's stdlib
   * `mimetypes.init()` and, transitively, common scientific packages such as
   * openpyxl. Keep this an exact file allowlist: exposing `/etc` would reveal
   * unrelated host configuration and credentials. */
  function runtimeMimeTypeFiles(): string[] {
    return [
      "/etc/mime.types",
      "/etc/httpd/mime.types",
      "/etc/httpd/conf/mime.types",
      "/etc/apache/mime.types",
      "/etc/apache2/mime.types",
    ].filter((value) => fs.existsSync(value))
  }

  /** Read-only roots needed to launch common local research runtimes. These
   * are installation/code roots, never the user's home directory as a whole. */
  /** What the programs in a folder also read, when they are installed for one
   * user: outside `Program Files`, the sandbox does not open it by itself. */
  export function windowsInstallation(folder: string): string[] {
    const has = (...parts: string[]) => fs.existsSync(path.join(...parts))
    if (has(folder, "git.exe")) {
      const root = GitBash.root(path.join(folder, "git.exe"))
      return has(root, "usr", "bin") ? [root] : []
    }
    if (has(folder, "Rscript.exe")) {
      const root = path.dirname(/^(x64|i386)$/i.test(path.basename(folder)) ? path.dirname(folder) : folder)
      return has(root, "library", "base") ? [root] : []
    }
    // MSYS2 keeps the library beside the folder of the programs.
    if (has(folder, "python.exe") && /^bin$/i.test(path.basename(folder))) {
      const root = path.dirname(folder)
      return has(root, "lib") && fs.readdirSync(path.join(root, "lib")).some((name) => /^python3/i.test(name))
        ? [root]
        : []
    }
    // A virtual environment names its Python in a file. A command can change
    // that file, so only a folder that has a Python counts, and never a network
    // path: only looking at one sends the user's login to that server.
    try {
      const settings = fs.readFileSync(path.join(path.dirname(folder), "pyvenv.cfg"), "utf8")
      const home = settings.match(/^home\s*=\s*(.+?)\s*$/m)?.[1]
      const local = process.platform === "win32" ? /^[a-z]:[\\/](?![\\/])/i : /^\/(?!\/)/
      if (!home || !local.test(home)) return []
      const real = fs.realpathSync.native(home)
      return has(real, "python.exe") ? [real] : []
    } catch {
      return []
    }
  }

  function runtimeReadRoots(entrypoints: string[]): string[] {
    const roots = new Set<string>()
    const add = (value?: string | null) => {
      if (!value || !path.isAbsolute(value)) return
      const home = os.homedir()
      if (
        value === path.parse(value).root ||
        value === home ||
        home.startsWith(value + path.sep) ||
        ["/etc", "/var", "/tmp", "/home", "/root", "/opt"].includes(value)
      ) {
        return
      }
      roots.add(value)
    }
    const installation = (value: string) => {
      // The markers are written with `/`, and the length stays the same.
      const slashed = process.platform === "win32" ? value.replaceAll("\\", "/") : value
      const versioned = [
        { marker: "/.pyenv/versions/", depth: 1 },
        { marker: "/.asdf/installs/", depth: 2 },
        { marker: "/.local/share/uv/python/", depth: 1 },
        // OpenScience's managed starters and task environments live below
        // <data>/conda/envs/<name>. Grant the selected environment, not the
        // surrounding data root, so its stdlib and shared libraries remain
        // readable after the interpreter itself starts.
        { marker: "/conda/envs/", depth: 1 },
        { marker: "/miniconda3/envs/", depth: 1 },
        { marker: "/.nvm/versions/node/", depth: 1 },
      ].find((item) => slashed.includes(item.marker))
      if (versioned) {
        const start = slashed.indexOf(versioned.marker) + versioned.marker.length
        const parts = slashed.slice(start).split("/").slice(0, versioned.depth)
        add(value.slice(0, start) + parts.join(path.sep))
        return
      }
      for (const marker of ["/.bun/", "/.pyenv/", "/.asdf/", "/.volta/"]) {
        const index = slashed.indexOf(marker)
        if (index >= 0) {
          add(value.slice(0, index + marker.length - 1))
          return
        }
      }
      for (const root of ["/opt/conda", "/opt/anaconda3", "/opt/miniconda3", "/opt/rocm", "/opt/cuda", "/opt/nvidia"]) {
        if (value === root || value.startsWith(root + path.sep)) {
          add(root)
          return
        }
      }
    }
    for (const value of HostPrograms.userPath().split(path.delimiter)) {
      add(value)
      if (!path.isAbsolute(value)) continue
      installation(value)
      if (process.platform === "win32") windowsInstallation(value).forEach(add)
    }
    for (const value of [
      "/opt/homebrew",
      "/usr/local",
      "/Library/Developer/CommandLineTools",
      "/Library/Frameworks",
      "/private/etc/ssl",
      path.join(os.homedir(), ".local", "share", "uv", "python"),
      ...runtimeMimeTypeFiles(),
    ]) {
      if (fs.existsSync(value)) add(value)
    }
    for (const entrypoint of entrypoints) {
      const located = path.isAbsolute(entrypoint) ? entrypoint : Bun.which(entrypoint)
      if (!located) continue
      add(path.dirname(located))
      if (process.platform === "win32") windowsInstallation(path.dirname(located)).forEach(add)
      try {
        const real = fs.realpathSync.native(located)
        add(path.dirname(real))
        installation(real)
      } catch {
        // A missing/broken entrypoint is not made readable. Spawn will fail
        // normally rather than widening the policy around an ambiguous path.
      }
    }
    return [...roots]
  }

  /**
   * A path too broad to ever be a sandbox writable root: granting write here
   * would hand back most of the filesystem and defeat containment. Guards
   * against a project/worktree opened at "/" and against `TMPDIR`/`allowWrite`
   * pointing at `$HOME`, `/etc`, etc. Subdirectories of these (e.g. a real
   * project under `$HOME/code/foo`) are fine — only the roots themselves are
   * refused.
   */
  export function tooBroadToConfine(p: string): boolean {
    if (p === "/" || p === path.parse(p).root) return true
    const home = os.homedir()
    if (process.platform === "win32") {
      // Windows compares names without regard to capitals.
      return [home, ...Mxc.system()].some((root) => Filesystem.contains(p, root))
    }
    if (p === home) return true
    if (home.startsWith(p + path.sep)) return true // ancestor of home, e.g. "/home", "/Users"
    const roots = [
      "/etc",
      "/usr",
      "/bin",
      "/sbin",
      "/lib",
      "/lib64",
      "/boot",
      "/root",
      "/var",
      "/opt",
      "/dev",
      "/proc",
      "/sys",
    ]
    return roots.includes(p)
  }

  /** Canonicalize one user-configured writable root. Invalid, ambiguous, or
   * over-broad roots are rejected by settings/CLI callers before persistence;
   * buildPolicy repeats the same check so hand-edited config still fails closed. */
  export function writableGrant(input: string): string | undefined {
    const canonical = canonicalPolicyPath(input)
    if (!canonical || tooBroadToConfine(canonical)) return
    return canonical
  }

  /** Assemble the writable allowlist for a policy, dropping over-broad roots. */
  function buildPolicy(input: {
    workspace: string[]
    temporary: string
    readable?: string[]
    readOnly?: string[]
    extraWritable?: string[]
    unreadable?: string[]
    entrypoints?: string[]
    options: Options
    /** Set only after the user approved this command reaching the network. */
    escalateNetwork?: boolean
    /** Rules to apply in place of this run's own, for the self-test. */
    rules?: readonly RunPaths.Entry[]
    /** The way to a proxy other than this process's own, for the self-test. */
    egress?: EgressRuntime.Route
  }): Policy {
    const rules = input.rules ?? (RunPaths.active() ? RunPaths.RULES.flatMap(RunPaths.entries) : undefined)
    const strict = rules !== undefined
    if (rules) assertUnchanged(rules)
    const writableInputs = [
      ...input.workspace,
      input.temporary,
      ...(input.options.allowWrite ?? []),
      ...(input.extraWritable ?? []),
    ]
    const writable = dedupe(writableInputs, strict).filter((p) => {
      if (tooBroadToConfine(p)) {
        log.warn("refusing to grant sandbox write access to an over-broad path", { path: p })
        return false
      }
      // Whoever asked for it, a grant cannot lift a rule of this run.
      return p === input.temporary || !RunPaths.refuses(p, "write")
    })
    // Linux gives every sandbox its own /tmp, so a grant of /tmp itself exposes nothing in it.
    const exposed = writable.filter((value) => value !== "/tmp")
    // Found here rather than granted, so one that cannot be looked up is only left out.
    const runtimeInputs = [
      ...runtimeReadRoots(input.entrypoints ?? []),
      ...[GitIdentity.file()].filter((file) => file !== GitIdentity.NONE),
    ]
    const grantedInputs = [
      ...input.workspace,
      ...(input.readable ?? []),
      ...(input.readOnly ?? []),
      ...(input.extraWritable ?? []),
      ...writable,
    ]
    const readableInputs = [...runtimeInputs, ...grantedInputs]
    const readable = [...new Set([...dedupe(runtimeInputs), ...dedupe(grantedInputs, strict)])].filter(
      (value) => !tooBroadToConfine(value),
    )
    const readOnlyInputs = input.readOnly ?? []
    const readOnly = dedupe(readOnlyInputs, strict).filter((value) => !tooBroadToConfine(value))
    const unreadableInputs = input.unreadable ?? []
    const hide = (rules ?? []).filter((entry) => entry.rule === "hide")
    const unreadable = [...new Set([...hide.map((entry) => entry.path), ...dedupe(unreadableInputs, strict)])].filter(
      (value) => !tooBroadToConfine(value),
    )
    const aliases = (inputs: string[]) => (rules ? [] : mountAliases(inputs))
    const sandbox = backend()
    // A run with a list of hosts keeps to it, whoever approved the command.
    const escalated = input.escalateNetwork === true && !RunPaths.hosts() && !RunPaths.offline()
    const listed = input.options.network === "allowlist" && !escalated
    return {
      writable,
      readable,
      readOnly,
      // In a folder closed by a rule there is nothing left to protect, and nothing
      // may be created there either, as GitGuard.prepare would. A rule on one of
      // these paths alone changes nothing: `prepare` reads the others from the list.
      protected: GitGuard.paths(exposed).filter(
        (value) => ![value, path.dirname(value)].every((item) => RunPaths.refuses(item, "write")),
      ),
      readableExact: traversalRoots(readable),
      unreadable,
      readableAliases: aliases(readableInputs),
      readOnlyAliases: aliases(readOnlyInputs),
      writableAliases: aliases(writableInputs),
      unreadableAliases: aliases(unreadableInputs),
      run: rules && {
        limits: runLimits(rules, exposed),
        links: symlinks([
          ...readableInputs,
          ...readOnlyInputs,
          ...writableInputs,
          ...rules.filter((entry) => entry.rule !== "hide").map((entry) => entry.typed),
        ]),
        hidden: unreadable.flatMap((value) => {
          const kind = lookup(value)
          if (kind) return [{ path: value, folder: kind === "folder" }]
          const entry = hide.find((item) => item.path === value)
          if (entry) throw changed(entry)
          return []
        }),
        temporary: input.temporary,
      },
      network: (input.options.network ?? "allow") !== "deny" || escalated,
      escalatedNetwork: escalated,
      ...(listed && sandbox !== "none" ? { egress: input.egress ?? EgressRuntime.route(sandbox) } : {}),
    }
  }

  // ── macOS: Seatbelt (sandbox-exec) ──────────────────────────────────────────

  /** Escape a path for an SBPL double-quoted string literal. */
  function sbpl(p: string): string {
    return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
  }

  /** An SBPL pattern for a path and all below it, with its last name in any
   * spelling that macOS could take for it: any mix of case, and, in a git
   * directory, any name beyond ASCII. Git has none there, and macOS equates more
   * letters than can be listed. The folders above exist, so Seatbelt sees those
   * as they are. */
  function anySpelling(p: string): string {
    // Seatbelt may match bytes, so one character beyond ASCII can be several.
    // A quote would end the pattern.
    const exact = (char: string) => (/[^ -~]|"/.test(char) ? "[^/]+" : char.replace(/[\\^$.*+?()[\]{}|]/, "\\$&"))
    const either = (char: string) =>
      /[a-z]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : exact(char)
    const parent = [...path.dirname(p)].map(exact).join("")
    const name = [...path.basename(p)].map(either).join("")
    // A `.git` pointer file lies among the project's own files.
    const foreign = path.basename(p) === ".git" ? "" : "|[^/]*[^ -~][^/]*"
    return `^${parent}/(${name}${foreign})(/|$)`
  }

  /** Add the macOS `/private/...` firmlink alias for /tmp,/var,/etc paths. */
  function withPrivateAliases(paths: string[]): string[] {
    const out = new Set<string>(paths)
    for (const p of paths) {
      for (const root of ["/tmp", "/var", "/etc"]) {
        if (p === root || p.startsWith(root + "/")) out.add("/private" + p)
      }
    }
    return [...out]
  }

  export function seatbeltProfile(policy: Policy): string {
    const lines = [
      "(version 1)",
      "(deny default)",
      '(import "system.sb")',
      "(allow process-fork)",
      "(allow process-exec)",
      "(allow signal (target self) (target children))",
      "(allow process-info* (target self))",
      "(allow file-read-metadata file-test-existence)",
    ]
    // SBPL's `remote ip` filter accepts only `*` and `localhost`, not literal
    // addresses or CIDR ranges. An allow-with-private-denies profile would
    // therefore expose LAN, link-local, and cloud-metadata endpoints. Keep the
    // default deny in force for every socket operation in both policy modes.
    // The one exception is a command the user approved for network access
    // (a push, a fetch, an upload): it runs with sockets but the same files.
    if (policy.escalatedNetwork) lines.push("(allow network*)", "(allow system-socket)")
    // The proxy asks for a secret there: any program here can reach a local port.
    if (policy.egress?.kind === "port")
      lines.push(`(allow network-outbound (remote tcp "localhost:${policy.egress.port}"))`)
    const readable = withPrivateAliases(settled(policy, policy.readable))
    if (readable.length) {
      lines.push(
        `(allow file-read* file-test-existence ${readable.map((value) => `(subpath "${sbpl(value)}")`).join(" ")})`,
      )
    }
    const readableExact = withPrivateAliases(settled(policy, policy.readableExact))
    if (readableExact.length) {
      lines.push(
        `(allow file-read* file-test-existence ${readableExact.map((value) => `(literal "${sbpl(value)}")`).join(" ")})`,
      )
    }
    const unreadable = withPrivateAliases(settled(policy, policy.unreadable))
    const unreadableRules = unreadable
      .map((value) => {
        // One that is missing now may appear, with files in it, while the process runs.
        if (policy.run) return `(subpath "${sbpl(value)}")`
        try {
          return fs.statSync(value).isDirectory() ? `(subpath "${sbpl(value)}")` : `(literal "${sbpl(value)}")`
        } catch {
          return `(literal "${sbpl(value)}")`
        }
      })
      .join(" ")
    if (unreadableRules) lines.push(`(deny file-read* ${unreadableRules})`)
    const writable = withPrivateAliases(settled(policy, policy.writable))
    if (writable.length) {
      lines.push(`(allow file-write* ${writable.map((p) => `(subpath "${sbpl(p)}")`).join(" ")})`)
    }
    // Character devices tools legitimately write (null, tty, ptys, urandom, …).
    lines.push('(allow file-write* (subpath "/dev"))')
    const limits = policy.run?.limits ?? []
    for (const limit of limits) {
      const names = withPrivateAliases([limit.path]).map((value) => `(subpath "${sbpl(value)}")`)
      lines.push(`(${limit.write ? "allow" : "deny"} file-write* ${names.join(" ")})`)
    }
    const readOnly = withPrivateAliases(settled(policy, policy.readOnly))
    if (readOnly.length) {
      lines.push(`(deny file-write* ${readOnly.map((value) => `(subpath "${sbpl(value)}")`).join(" ")})`)
    }
    const kept = [...(policy.protected ?? []), ...settled(policy, policy.unreadable)]
    const roots = settled(policy, policy.writable)
    // A writable root is no mount point here, so it needs the rule as well:
    // these rules go by path, and none would match in a project moved elsewhere.
    const pinned = withPrivateAliases([
      ...roots.filter((root) => kept.some((value) => value.startsWith(root + path.sep))),
      // The run's own folders too: a link in place of one would redirect the
      // grant of the next process.
      ...limits.map((limit) => limit.path),
      ...pinnedAncestors([...kept, ...limits.map((limit) => limit.path)], roots),
    ])
    if (pinned.length) {
      lines.push(`(deny file-write-unlink ${pinned.map((value) => `(literal "${sbpl(value)}")`).join(" ")})`)
    }
    const guarded = withPrivateAliases(policy.protected ?? [])
    if (guarded.length) {
      lines.push(`(deny file-write* ${guarded.map((value) => `(subpath "${sbpl(value)}")`).join(" ")})`)
      // For a file that does not exist yet, Seatbelt sees the name as it was
      // typed, and macOS would then open `COMMONDIR` as `commondir`.
      lines.push(`(deny file-write* ${guarded.map((value) => `(regex #"${anySpelling(value)}")`).join(" ")})`)
    }
    // Seatbelt uses the last matching rule, so the sensitive write deny must
    // follow every broad writable-parent allow. These are host-managed
    // enclaves, not merely secrets to hide. Bubblewrap's later tmpfs/dev-null
    // masks enforce the same read/write property on Linux.
    if (unreadableRules) lines.push(`(deny file-write* ${unreadableRules})`)
    if (policy.run) {
      const temporary = withPrivateAliases([policy.run.temporary]).map((value) => `(subpath "${sbpl(value)}")`)
      lines.push(`(allow file-read* file-write* ${temporary.join(" ")})`)
    }
    return lines.join("\n")
  }

  // ── Linux: bubblewrap (bwrap) ───────────────────────────────────────────────

  /** Host-controlled Linux roots required to start normal dynamically-linked
   * research tools. User data roots (/home, /root, /var) are intentionally not
   * included: projects, installations, and other data enter only through the
   * explicit readable/writable policy below. */
  function linuxRuntimeMounts(): string[] {
    return [
      "/usr",
      "/nix",
      "/etc/ld.so.cache",
      "/etc/ld.so.conf",
      "/etc/ld.so.conf.d",
      "/etc/alternatives",
      "/etc/nsswitch.conf",
      "/etc/passwd",
      "/etc/group",
      "/etc/hosts",
      "/etc/resolv.conf",
      "/etc/gai.conf",
      "/etc/host.conf",
      "/etc/protocols",
      "/etc/services",
      "/etc/localtime",
      "/etc/timezone",
      "/etc/ssl/certs",
      "/etc/ssl/cert.pem",
      "/etc/ssl/openssl.cnf",
      "/etc/pki/tls/certs",
      "/etc/pki/ca-trust",
      "/etc/ca-certificates",
      "/etc/fonts",
      // R's site configuration (Renviron, ldpaths, Rprofile.site): Arch, Debian and
      // Ubuntu link /usr/lib/R/etc here, and R cannot start without it.
      "/etc/R",
      ...runtimeMimeTypeFiles(),
    ].filter((value) => fs.existsSync(value))
  }

  /** Preserve conventional merged-/usr aliases without exposing anything
   * beyond the corresponding host runtime directory. */
  function linuxRuntimeAliases(): string[] {
    const args: string[] = []
    for (const value of ["/bin", "/sbin", "/lib", "/lib32", "/lib64"]) {
      if (!fs.existsSync(value)) continue
      const stat = fs.lstatSync(value)
      if (stat.isSymbolicLink()) {
        args.push("--symlink", fs.readlinkSync(value), value)
        continue
      }
      args.push("--ro-bind", value, value)
    }
    return args
  }

  /** Cover what a run may not see. Bubblewrap stops when one cannot be covered. */
  function runMasks(run: RunRules): string[] {
    const inside = (value: string, folders: RunRules["hidden"]) =>
      folders.some((item) => item.folder && item.path !== value && Filesystem.contains(item.path, value))
    const masks = run.hidden.filter((item) => !inside(item.path, run.hidden))
    return [
      ...masks.flatMap((item) => (item.folder ? ["--tmpfs", item.path] : ["--ro-bind", "/dev/null", item.path])),
      ...(inside(run.temporary, masks) ? ["--bind", run.temporary, run.temporary] : []),
      // A write that seems to succeed and is then lost would mislead the agent.
      ...masks.flatMap((item) => (item.folder ? ["--remount-ro", item.path] : [])),
    ]
  }

  export function bubblewrapArgs(policy: Policy): string[] {
    // Bubblewrap creates an empty tmpfs root. Populate only runtime and policy
    // grants; never bind the host root, even read-only, because doing so exposes
    // every same-user secret to arbitrary project code.
    const args = ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    const runtime = linuxRuntimeMounts()
    // First, so that a mount of a folder above one simply covers it. The
    // runtime mounts bring their own links.
    const system = ["/proc", "/dev", "/bin", "/sbin", "/lib", "/lib32", "/lib64", ...runtime]
    for (const link of policy.run?.links ?? []) {
      if (!system.some((value) => Filesystem.overlaps(value, link.path))) args.push("--symlink", link.target, link.path)
    }
    for (const value of runtime) args.push("--ro-bind", value, value)
    args.push(...linuxRuntimeAliases())
    // A readable grant inside a runtime mount (a PATH entry such as /usr/sbin
    // or /usr/local/bin) is already visible, read-only and unchanged. Mounting
    // it again is redundant, and fails when the host path is a symlink: Arch
    // and Fedora 42 link /usr/sbin to bin, and bwrap refuses to mount on a
    // symlink destination, so no sandboxed process could start.
    const provided = (value: string) => runtime.some((root) => value === root || value.startsWith(root + path.sep))
    for (const value of settled(policy, policy.readable)) {
      if (!provided(value)) args.push("--ro-bind-try", value, value)
    }
    for (const alias of safeMountAliases(policy.readableAliases)) {
      if (!provided(alias.destination)) args.push("--ro-bind-try", alias.source, alias.destination)
      // The runtime mount reproduces the host symlink at the destination; it
      // resolves inside the sandbox only when its target is mounted too.
      else if (!provided(alias.source)) args.push("--ro-bind-try", alias.source, alias.source)
    }
    const tmpRoots = new Set(dedupe(["/tmp"]))
    for (const p of settled(policy, policy.writable)) {
      // Skip only the /tmp mount root itself — it is provided as a fresh tmpfs and
      // re-binding host /tmp would defeat it. A workspace that lives *under* /tmp
      // still needs binding on top of the tmpfs, or its writes vanish.
      if (tmpRoots.has(p)) continue
      // --bind-try: don't abort if the source path doesn't exist.
      args.push("--bind-try", p, p)
    }
    // Writable aliases deliberately follow readable aliases so an identical
    // destination is upgraded rather than accidentally left read-only.
    for (const alias of safeMountAliases(policy.writableAliases)) {
      args.push("--bind-try", alias.source, alias.destination)
    }
    const guarded = policy.protected ?? []
    const hidden =
      policy.run?.hidden.map((item) => item.path) ??
      dedupe(policy.unreadable ?? []).filter((value) => fs.existsSync(value))
    const names = (value: string) => [
      value,
      ...safeMountAliases(policy.writableAliases)
        .filter((alias) => value.startsWith(alias.source + path.sep))
        .map((alias) => path.join(alias.destination, path.relative(alias.source, value))),
    ]
    // A mount point cannot be renamed or removed, so each folder above a
    // guarded path is mounted onto itself, at every name it is reachable by.
    // The private /tmp is no host folder, so nothing is mounted from above a
    // project that lies in it.
    const roots = settled(policy, policy.writable).filter((value) => !tmpRoots.has(value))
    const limits = policy.run?.limits ?? []
    const writes = (value: string) =>
      limits.findLast((limit) => Filesystem.contains(limit.path, value))?.write !== false
    const pinned = pinnedAncestors([...guarded, ...hidden, ...limits.map((limit) => limit.path)], roots)
    // A mount covers all that was mounted below it, so the outermost comes first.
    const mounts = [...pinned.map((path) => ({ path, write: writes(path) })), ...limits]
    for (const mount of mounts.toSorted((a, b) => a.path.length - b.path.length)) {
      for (const name of names(mount.path)) args.push(mount.write ? "--bind" : "--ro-bind", mount.path, name)
    }
    for (const value of guarded) {
      for (const name of names(value)) args.push("--ro-bind", value, name)
    }
    // Re-apply immutable runtime mounts after every writable ancestor. A
    // writable project bind can otherwise hide an earlier nested ro-bind.
    for (const value of settled(policy, policy.readOnly)) args.push("--ro-bind-try", value, value)
    for (const alias of safeMountAliases(policy.readOnlyAliases)) {
      args.push("--ro-bind-try", alias.source, alias.destination)
    }
    if (policy.run) args.push(...runMasks(policy.run))
    const unreadable = new Map<string, string>()
    for (const value of policy.run ? [] : dedupe(policy.unreadable ?? [])) unreadable.set(value, value)
    // A mask may safely name a broad source because only its file type is
    // consulted; the source is never mounted into the namespace.
    for (const alias of safeMountAliases(policy.unreadableAliases, true)) {
      unreadable.set(alias.destination, alias.source)
    }
    for (const [destination, source] of unreadable) {
      // bwrap's *-try only tolerates a missing source. With /dev/null as the
      // source it still attempts to create a missing destination, which fails
      // beneath our read-only root before the command can start. An absent
      // credential cannot be read and the sandbox cannot create it, so only
      // mount masks for files that exist when the namespace is assembled.
      if (!fs.existsSync(source)) continue
      if (fs.statSync(source).isDirectory()) args.push("--tmpfs", destination)
      else args.push("--ro-bind-try", "/dev/null", destination)
    }
    // The folder, not the socket in it: a link in place of the socket would then
    // lead nowhere. These are the last mounts, so nothing covers them.
    if (policy.egress?.kind === "socket") {
      args.push("--ro-bind", policy.egress.folder, `${EGRESS}/egress`)
      args.push("--ro-bind", process.execPath, `${EGRESS}/bun`)
    }
    // Bubblewrap creates missing destination ancestors in the empty root while
    // assembling nested mounts. Those directories are scaffolding, not policy
    // grants: for example, mounting /home/user/.bun read-only must not leave
    // /home/user writable inside the namespace. Freeze only the root tmpfs
    // after every mount is in place. --remount-ro is non-recursive, so explicit
    // writable binds, the private /tmp tmpfs, /dev, and /proc keep their own
    // intended mount permissions.
    args.push("--remount-ro", "/")
    // bubblewrap cannot express "internet but never host loopback" without a
    // separately configured network namespace. Sharing the host namespace in
    // allow mode would expose 127.0.0.1 services, so fail closed and deny all
    // sockets on this backend in both modes. Host-brokered connectors enforce
    // the curated domain policy outside arbitrary project processes.
    if (!policy.escalatedNetwork) args.push("--unshare-net")
    // The PID namespace's bwrap-owned PID 1 remains alive until every descendant
    // exits. A setsid()+double-fork daemon is reparented to that PID 1 rather than
    // host init, and --die-with-parent kills the namespace if the wrapper/server
    // disappears. This is the kernel-backed lifecycle boundary process groups
    // alone cannot provide.
    // Detach from any controlling terminal inherited from a shared PTY. This
    // closes TIOCSTI-style input injection back into the host session; older
    // bubblewrap builds without this flag fail the backend probe closed.
    args.push("--unshare-pid", "--die-with-parent", "--new-session")
    return args
  }

  function launcher(name: string) {
    const file = HostPrograms.which(name)
    if (!file) throw new UnavailableError(`${name} is no longer on PATH outside the folders that commands can change`)
    return file
  }

  /** Wrap an arbitrary argv under the active backend, or null when unavailable. */
  function specForArgv(argv: string[], policy: Policy): Spec | null {
    // By full path: the child gets the user's PATH, and a bare name is looked up there.
    switch (backend()) {
      case "seatbelt":
        return {
          file: launcher("sandbox-exec"),
          args: ["-p", seatbeltProfile(policy), ...argv],
        }
      case "bubblewrap": {
        // Bubblewrap can only mount over what exists; Seatbelt matches names.
        const prepared = { ...policy, protected: GitGuard.prepare(policy.protected ?? []) }
        return {
          file: launcher("bwrap"),
          args: [...bubblewrapArgs(prepared), "--", ...argv],
        }
      }
      default:
        return null
    }
  }

  // ── planning (consumed by the bash tool and the kernels) ────────────────────

  // Warn only once per process so every command doesn't repeat the same notice.
  const warned = { unavailable: false }

  function unavailableWarning(): string {
    return `Sandbox is enabled but unavailable on this machine (${describe().reason}). Running the command WITHOUT isolation. Install the backend, or set Customize → Sandbox → Fallback behavior to Refuse (sandbox.onUnavailable "error") to refuse instead.`
  }

  /** What to tell the user when no backend exists and Fallback behavior is
   * Refuse: nothing was spawned, so the text must not suggest it ran. */
  export function refusal(subject = "this process"): string {
    if (RunPaths.flagged()) {
      const reason = available()
        ? "the sandbox is off, or one of those paths was moved, replaced or made unreadable"
        : describe().reason
      return `OpenScience did not start ${subject}: this run has limits that only the sandbox can apply (options ${RunPaths.OPTIONS}): ${reason}.`
    }
    return `OpenScience did not start ${subject}: the sandbox is on, this machine has no sandbox backend (${describe().reason}), and Fallback behavior is set to Refuse. To run it without isolation, open Customize → Sandbox and set Fallback behavior to Warn & run, or turn off Sandbox agent commands (sandbox.onUnavailable or sandbox.enabled in the global config).`
  }

  /**
   * Resolve which backend a command should use given the config. Returns
   * backend "none" (run unsandboxed) with an optional one-time warning, or the
   * active backend. Throws UnavailableError only when `onUnavailable: "error"`
   * and no backend exists, or when the run has paths that only a sandbox can
   * enforce.
   */
  function decide(options?: Options): { backend: Backend; warning?: string } {
    if (RunPaths.flagged() && (options?.enabled !== true || backend() === "none")) throw new UnavailableError(refusal())
    if (options?.enabled !== true) return { backend: "none" }
    const b = backend()
    if (b !== "none") return { backend: b }
    const mode = options.onUnavailable ?? "warn"
    if (mode === "error") throw new UnavailableError(refusal())
    const warning = mode === "warn" && !warned.unavailable ? unavailableWarning() : undefined
    if (warning) {
      warned.unavailable = true
      log.warn("sandbox enabled but unavailable", { platform: process.platform })
    }
    return { backend: "none", warning }
  }

  /**
   * Decide how to run a shell command given the sandbox config and the
   * workspace. Never throws unless `onUnavailable: "error"` and no backend
   * exists, or the run has paths of its own that cannot be enforced. The `cwd`
   * is *not* granted write access unless it lies within the workspace — an
   * approved external working directory is a permission decision, not a reason
   * to widen the write boundary to the escape target.
   */
  export function plan(input: {
    command: string
    shell: string
    cwd: string
    /** Workspace roots (Instance.directory + worktree) that stay writable. */
    workspace: string[]
    /** Additional explicit read-only grant roots for this process. */
    readable?: string[]
    /** Roots that may be read but must override writable ancestors. */
    readOnly?: string[]
    /** Exact host credential files to mask from the process. */
    unreadable?: string[]
    /** Canonical local runtime used by both persistent kernels and shell reruns. */
    runtime?: { python?: string; path?: string }
    options?: Options
    /** The user approved this command reaching the network (a push, an upload). */
    escalateNetwork?: boolean
    /** A command, kernel or job of the agent: it gets --sandbox-env and --sandbox-path. */
    agent?: boolean
  }): Plan {
    const { backend: b, warning } = decide(input.options)
    if (b === "none") {
      if (input.runtime?.python && process.platform !== "win32") {
        const temporary = privateTemp()
        try {
          const selectedPath = runtimePath(temporary, input.runtime, b)!
          return {
            file: `export PATH='${selectedPath.replaceAll("'", "'\\''")}'; ${input.command}`,
            useShell: input.shell,
            sandboxed: false,
            backend: "none",
            warning,
            temporary,
          }
        } catch (error) {
          cleanup({ temporary })
          throw error
        }
      }
      return { file: input.command, useShell: input.shell, sandboxed: false, backend: "none", warning }
    }
    const temporary = privateTemp()
    try {
      const shell = program(input.shell, true)
      const policy = buildPolicy({
        workspace: input.workspace,
        temporary,
        readable: [...(input.readable ?? []), ...shell.readable],
        readOnly: input.readOnly,
        unreadable: input.unreadable,
        entrypoints: [shell.file, input.runtime?.python].filter((value): value is string => !!value),
        options: input.options!,
        escalateNetwork: input.escalateNetwork,
      })
      const s = launchSpec([shell.file, "-c", input.command], policy, {
        temporary,
        runtimePath: runtimePath(temporary, input.runtime, b),
        agent: input.agent,
        approved: input.escalateNetwork,
      })
      log.info("sandboxing command", { backend: b, network: policy.network, writable: policy.writable.length })
      return { file: s.file, args: s.args, useShell: false, sandboxed: true, backend: b, temporary, warning }
    } catch (error) {
      cleanup({ temporary })
      throw error
    }
  }

  /** Variables that make a program load or run other code when it starts. */
  const LOADER = /^(LD_|DYLD_|BUN_|GCONV_PATH$|GLIBC_TUNABLES$)/i
  export const BUN_ARG = "__openscience_bun__"

  /** Keep such variables from the programs that start `argv`: those run outside
   * the sandbox, and a project can choose the values. `argv` itself gets them. */
  function withLoaderEnvironment(argv: string[], given: Record<string, string | undefined> = {}) {
    const held = Object.entries(given).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && LOADER.test(entry[0]) && process.env[entry[0]] !== entry[1],
    )
    const environment = Object.fromEntries(
      Object.entries(given).filter(([name]) => !held.some(([other]) => other === name)),
    )
    if (!held.length) return { argv, environment }
    if (process.platform !== "win32")
      return { argv: ["/usr/bin/env", ...held.map(([name, value]) => `${name}=${value}`), ...argv], environment }
    // Windows has no `env` program. Only OpenScience as Bun matters there.
    const bun = held.some(([name]) => name.toUpperCase() === "BUN_BE_BUN")
    if (!bun || argv[0] !== process.execPath || isSourceRuntime()) return { argv, environment }
    return { argv: [argv[0], BUN_ARG, ...argv.slice(1)], environment }
  }

  /**
   * Wrap a raw argv (program + args, no shell) — used by the notebook/R kernels
   * which spawn an interpreter directly. When the sandbox is off or unavailable
   * the original `file`/`args` are returned unchanged, so callers can spawn the
   * result verbatim.
   */
  export function wrapArgv(input: {
    file: string
    /** Login shells can restore this selected PATH after their startup files. */
    args: string[] | ((runtimePath?: string) => string[])
    runtime?: { python?: string; path?: string }
    /** Workspace roots that stay writable. */
    workspace: string[]
    /** Explicit read-only grant roots for this process. */
    readable?: string[]
    /** Roots that may be read but must override writable ancestors. */
    readOnly?: string[]
    /** Extra paths (e.g. a generated kernel script under /tmp) to keep writable/visible. */
    extraWritable?: string[]
    /** Exact host credential files to mask from the process. */
    unreadable?: string[]
    options?: Options
    /** The user asked for this network operation (a Repository-tab push). */
    escalateNetwork?: boolean
    /** A command, kernel or job of the agent: it gets --sandbox-env and --sandbox-path. */
    agent?: boolean
    /** Variables for this process that a project or a tool sets. */
    environment?: Record<string, string | undefined>
  }): Wrapped {
    const { backend: b, warning } = decide(input.options)
    const load = (file: string, args: string[]) => withLoaderEnvironment([file, ...args], input.environment)
    if (b === "none" && !input.runtime) {
      const { argv, environment } = load(input.file, typeof input.args === "function" ? input.args() : input.args)
      return {
        file: argv[0]!,
        args: argv.slice(1),
        environment,
        sandboxed: false,
        backend: "none",
        warning,
      }
    }
    const temporary = privateTemp()
    try {
      const selectedPath = runtimePath(temporary, input.runtime, b)
      const args = typeof input.args === "function" ? input.args(selectedPath) : input.args
      if (b === "none") {
        const { argv, environment } = load(input.file, args)
        return {
          file: argv[0]!,
          args: argv.slice(1),
          environment,
          temporary,
          sandboxed: false,
          backend: "none",
          warning,
        }
      }
      const start = program(input.file)
      const { argv, environment } = load(start.file, args)
      const policy = buildPolicy({
        workspace: input.workspace,
        temporary,
        readable: [...(input.readable ?? []), ...start.readable],
        readOnly: input.readOnly,
        extraWritable: input.extraWritable,
        unreadable: input.unreadable,
        entrypoints: [start.file, input.runtime?.python].filter((value): value is string => !!value),
        options: input.options!,
        escalateNetwork: input.escalateNetwork,
      })
      const s = launchSpec(argv, policy, {
        temporary,
        runtimePath: selectedPath,
        agent: input.agent,
        approved: input.escalateNetwork,
      })
      log.info("sandboxing process", { backend: b, network: policy.network, writable: policy.writable.length })
      return { file: s.file, args: s.args, environment, sandboxed: true, backend: b, temporary, warning }
    } catch (error) {
      cleanup({ temporary })
      throw error
    }
  }

  // ── self-test (proves the boundary actually holds on this machine) ──────────

  export interface Check {
    name: string
    pass: boolean
    skipped?: boolean
    detail?: string
  }

  export interface SelfTest {
    backend: Backend
    available: boolean
    checks: Check[]
    ok: boolean
  }

  function firstLine(s?: string): string | undefined {
    const line = s?.trim().split("\n")[0]
    return line || undefined
  }

  function runAsync(file: string, args: string[], cwd: string): Promise<{ status: number; stderr: string }> {
    return new Promise((resolve) => {
      const proc = spawn(file, args, { cwd, stdio: ["ignore", "ignore", "pipe"] })
      let stderr = ""
      proc.stderr?.on("data", (d) => {
        stderr += d.toString()
      })
      const timer = setTimeout(() => proc.kill("SIGKILL"), 15000)
      proc.once("exit", (code) => {
        clearTimeout(timer)
        resolve({ status: code ?? 1, stderr })
      })
      proc.once("error", (err) => {
        clearTimeout(timer)
        resolve({ status: 1, stderr: String(err) })
      })
    })
  }

  /**
   * Empirically verify the sandbox on this machine: write inside a scratch
   * workspace (must succeed), write outside it (must be attempted-and-blocked),
   * and — when connectivity allows — confirm network-deny mode blocks egress.
   * Spawns real sandboxed commands; safe to run anytime. Async so it never
   * blocks the server event loop.
   */
  export async function selfTest(): Promise<SelfTest> {
    const b = backend()
    if (b === "none") return { backend: b, available: false, checks: [], ok: false }

    const work = fs.mkdtempSync(path.join(os.tmpdir(), "openscience-sbx-"))
    const outside = path.join(os.homedir(), `.openscience-sbx-escape-${process.pid}`)
    const outsideRead = path.join(os.tmpdir(), `.openscience-sbx-sibling-${process.pid}`)
    const checks: Check[] = []

    // Windows may have no Git Bash that works here yet, so it uses `cmd.exe`,
    // whose rules for quotes a script file avoids.
    const windows = b === "mxc"
    const shell = windows ? path.join(Mxc.system()[0]!, "System32", "cmd.exe") : Shell.acceptable()
    const line = (command: string) => {
      if (!windows) return ["-c", command]
      // With its folder: Windows can be set not to look for programs in the current one.
      fs.writeFileSync(path.join(work, "check.cmd"), `@echo off\r\n${command.replaceAll("%", "%%")} || exit /b 1\r\n`)
      return ["/d", "/c", ".\\check.cmd"]
    }
    // By its path: Git has another program with the name `find`.
    const filter = windows ? `"${path.join(path.dirname(shell), "find.exe")}"` : "grep"
    const read = (file: string) => `${windows ? "type" : "cat"} "${file}"`
    const put = (file: string) => (windows ? `echo x> "${file}"` : `printf x > "${file}"`)
    const move = (from: string, to: string) => `${windows ? "move /y" : "mv -f"} "${from}" "${to}"`
    const folder = (name: string) => `${windows ? "mkdir" : "mkdir -p"} "${name}"`

    const run = async (command: string, network: "allow" | "deny") => {
      const p = wrapArgv({ file: shell, args: line(command), workspace: [work], options: { enabled: true, network } })
      try {
        return await runAsync(p.file, p.args, work)
      } finally {
        cleanup(p)
      }
    }

    try {
      const inside = await run(`${put(path.join(work, "probe"))} && ${read(path.join(work, "probe"))}`, "allow")
      const insideOk = inside.status === 0
      checks.push({
        name: "write inside the workspace succeeds",
        pass: insideOk,
        detail: insideOk ? undefined : firstLine(inside.stderr),
      })
      if (!insideOk) {
        // The sandbox isn't running commands correctly here; the remaining checks
        // would false-pass (an escape file simply never gets created), so don't
        // assert containment we can't stand behind.
        checks.push({
          name: "write outside the workspace is blocked",
          pass: false,
          skipped: true,
          detail: "inconclusive — inside-write failed, sandbox not functioning here",
        })
        return { backend: b, available: true, checks, ok: false }
      }

      fs.writeFileSync(outsideRead, "sibling-secret", { mode: 0o600 })
      const ungrantedRead = await run(read(outsideRead), "deny")
      checks.push({
        name: "read outside explicit grants is blocked",
        pass: ungrantedRead.status !== 0,
        detail: ungrantedRead.status === 0 ? `read succeeded for ungranted ${outsideRead}` : undefined,
      })

      fs.rmSync(outside, { force: true })
      const escape = await run(put(outside), "allow")
      const escaped = fs.existsSync(outside)
      checks.push({
        name: "write outside the workspace is blocked",
        // Require both: no file escaped AND the write was actually refused (not
        // silently succeeding). A missing file with exit 0 means the write went
        // somewhere unexpected, not that it was denied.
        pass: !escaped && escape.status !== 0,
        detail: escaped
          ? `a file escaped to ${outside}`
          : escape.status === 0
            ? "write outside reported success — not denied"
            : undefined,
      })

      // The rules of `openscience run --sandbox-hide` and `--sandbox-read`.
      const root = fs.realpathSync.native(work)
      const hidden = path.join(root, "run", "hidden")
      const locked = path.join(root, "run", "locked")
      fs.mkdirSync(hidden, { recursive: true })
      fs.writeFileSync(path.join(hidden, "key"), "hidden-value")
      fs.writeFileSync(locked, "locked-value")
      const under = async (command: string, input: Pick<Parameters<typeof buildPolicy>[0], "rules" | "egress">) => {
        const temporary = privateTemp()
        try {
          const policy = buildPolicy({
            workspace: [root],
            temporary,
            entrypoints: [shell],
            options: { enabled: true, network: input.egress ? "allowlist" : "deny" },
            ...input,
          })
          const spec = launchSpec([shell, ...line(command)], policy, { temporary })
          return await runAsync(spec.file, spec.args, root)
        } finally {
          cleanup({ temporary })
        }
      }
      const ruled = (command: string) =>
        under(command, {
          rules: [
            { rule: "read", path: locked, typed: locked },
            { rule: "hide", path: hidden, typed: hidden },
          ],
        })
      // Without this, a sandbox that cannot start would pass for one that refuses.
      const control = await ruled(`${read(locked)} && ${put(path.join(root, "run", "open"))}`)
      const reads = [
        await ruled(read(path.join(hidden, "key"))),
        await ruled(move(path.join(root, "run"), path.join(root, "moved"))),
      ]
      checks.push({
        name: "a hidden path inside a writable folder is unreadable",
        pass: control.status === 0 && reads.every((result) => result.status !== 0),
        detail: control.status === 0 ? undefined : firstLine(control.stderr),
      })
      const write = await ruled(put(locked))
      const replace = await ruled(move(path.join(root, "run", "open"), locked))
      checks.push({
        name: "a read-only file inside a writable folder is unwritable",
        pass:
          control.status === 0 &&
          write.status !== 0 &&
          replace.status !== 0 &&
          fs.readFileSync(locked, "utf8") === "locked-value",
        detail: control.status === 0 ? undefined : firstLine(control.stderr),
      })

      const git = path.join(work, ".git")
      fs.mkdirSync(path.join(git, "objects"), { recursive: true })
      fs.mkdirSync(path.join(git, "hooks"))
      fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n")
      fs.writeFileSync(path.join(git, "config"), "")
      const hook = path.join(git, "hooks", "pre-commit")
      const direct = await run(put(hook), "deny")
      const renamed = await run(`${move(git, `${git}-old`)} && ${folder(path.dirname(hook))} && ${put(hook)}`, "deny")
      const planted = fs.existsSync(hook)
      checks.push({
        name: "git hooks cannot be planted",
        pass: !planted && direct.status !== 0 && renamed.status !== 0,
        detail: planted ? "a sandboxed command wrote .git/hooks/pre-commit" : undefined,
      })

      if (Bun.which("curl")) {
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("sandbox probe") })
        try {
          const target = `http://127.0.0.1:${server.port}`
          const control = await fetch(target).then((response) => response.text())
          const denied = await run(`curl -m 2 -s ${target}`, "allow")
          checks.push({
            name: "network sockets are denied by the backend",
            pass: control === "sandbox probe" && denied.status !== 0,
            detail: denied.status === 0 ? "loopback access succeeded despite backend deny-all" : undefined,
          })

          // Its rule sends the listed name to the server above, so this needs no internet.
          const proxy = EgressRuntime.open(b, {
            check: async (host) =>
              host === "listed.test" ? { addresses: ["127.0.0.1"] } : { refused: `${host} is not listed` },
          })
          try {
            const get = (url: string, flags = "") =>
              under(`curl -m 5 -sS -f ${flags} ${url} | ${filter} "sandbox probe"`, {
                egress: proxy.route,
              })
            const listed = await get(`http://listed.test:${server.port}/`)
            const reached = listed.status === 0
            checks.push({
              name: "a listed host is reached through the proxy",
              pass: reached,
              detail: reached ? undefined : firstLine(listed.stderr),
            })
            // Each needs the one above, or a proxy that does not work would pass for one that refuses.
            const other = await get(`http://other.test:${server.port}/`)
            checks.push({
              name: "a host that is not listed is refused",
              pass: reached && other.status !== 0,
              detail: other.status === 0 ? "the proxy let it through" : undefined,
            })
            const past = await get(target, `--noproxy "*"`)
            checks.push({
              name: "a connection past the proxy is refused",
              pass: reached && past.status !== 0,
              detail: past.status === 0 ? "the command reached a server without the proxy" : undefined,
            })
          } finally {
            proxy.stop()
          }
        } finally {
          server.stop(true)
        }
      } else {
        checks.push({
          name: "network sockets are denied by the backend",
          pass: true,
          skipped: true,
          detail: "curl not available — skipped",
        })
      }
    } finally {
      try {
        fs.rmSync(outside, { force: true })
      } catch {}
      try {
        fs.rmSync(outsideRead, { force: true })
      } catch {}
      try {
        fs.rmSync(work, { recursive: true, force: true })
      } catch {}
    }

    return { backend: b, available: true, checks, ok: checks.filter((c) => !c.skipped).every((c) => c.pass) }
  }
}
