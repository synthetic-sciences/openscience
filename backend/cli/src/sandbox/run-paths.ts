import fs from "fs"
import path from "path"
import { HostPrograms } from "../process/host-programs"
import { Filesystem } from "../util/filesystem"
import { EgressRules } from "./egress-rules"
import { Sandbox } from "./sandbox"

/**
 * The sandbox flags of one `openscience run`: what its commands and file tools
 * may read or write beyond the project, what they must not see, the only hosts
 * its commands may reach, the permissions it does not have, and the variables
 * and program folders that its commands get.
 *
 * The run command sets them from its flags and they last as long as the
 * process. Nothing in config, the HTTP API or the environment reaches them, and
 * they are never stored: a session resumed later must not keep access that
 * nobody gave it.
 */
export namespace RunPaths {
  /** The options that set the limits of one run, for messages that name them. */
  export const OPTIONS =
    "--sandbox-read, --sandbox-read-write, --sandbox-hide, --sandbox-allow-host, --sandbox-env, --sandbox-path and --deny"

  export const RULES = ["read", "read-write", "hide"] as const
  export type Rule = (typeof RULES)[number]

  export interface Entry {
    rule: Rule
    /** The path with its symlinks resolved. */
    path: string
    /** The absolute path as it was typed. Commands may use this spelling. */
    typed: string
  }

  /** A flag that cannot be used as given. The run must not start. */
  export class InvalidError extends Error {
    constructor(message: string) {
      super(message)
      this.name = "RunPathInvalidError"
    }
  }

  /** The agent, or code acting for it, tried to use a path against its rule. */
  export class RefusedError extends Error {
    constructor(
      readonly path: string,
      readonly rule: "read" | "hide",
    ) {
      super(
        rule === "hide"
          ? `${path} is hidden in this run (--sandbox-hide).`
          : `${path} is read-only in this run (--sandbox-read).`,
      )
      this.name = "RunPathRefusedError"
    }
  }

  const state: {
    entries?: readonly Entry[]
    hosts?: readonly EgressRules.Entry[]
    denied?: ReadonlySet<string>
    variables?: readonly string[]
    folders?: readonly string[]
    own: readonly string[]
  } = {
    own: [],
  }

  /** Whether this user could put something else at `link`: by writing in a folder
   * above it, or by first making one that they own writable. Whether commands
   * may write there now does not matter, as a folder can be approved later. */
  function replaceable(link: string): boolean {
    const folder = path.dirname(link)
    if (fs.statSync(folder).uid === process.getuid?.()) return true
    try {
      fs.accessSync(folder, fs.constants.W_OK)
      return true
    } catch {
      return folder !== path.dirname(folder) && replaceable(folder)
    }
  }

  /** What a caller may not set: what the sandbox and OpenScience set themselves,
   * what loads other code into every program, and where a login or a
   * certificate is found. */
  const RESERVED =
    /^(HOME|SHELL|ENV|BASH_ENV|ZDOTDIR|IFS|TMP|TEMP|TMPDIR|TMPPREFIX|(LD|DYLD|GIT|OPENSCIENCE)_.*|(.*_)?PROXY|SSL_CERT_(FILE|DIR)|.*_CA_(BUNDLE|CERTS))$/i
  /** Other users of the computer can read the arguments of a process. */
  const SECRET = /(^|_)(KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)(_|$)/i

  function variable(value: string, index: number, all: string[]) {
    const [name = ""] = value.split("=", 1)
    const flag = `--sandbox-env ${name}`
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !value.includes("="))
      throw new InvalidError(`${flag}: use the form NAME=VALUE.`)
    if (name.toUpperCase() === "PATH") throw new InvalidError(`${flag}: use --sandbox-path <folder> instead.`)
    if (RESERVED.test(name)) throw new InvalidError(`${flag}: a run cannot set this variable.`)
    if (SECRET.test(name))
      throw new InvalidError(`${flag}: the name looks like a secret, and other programs can read a command line.`)
    if (all.findIndex((other) => other.startsWith(`${name}=`)) !== index)
      throw new InvalidError(`${flag}: the variable is given twice.`)
    return value
  }

  function folder(value: string, cwd: string) {
    const typed = path.resolve(cwd, value)
    const flag = `--sandbox-path ${value}`
    if (!value || !fs.statSync(typed, { throwIfNoEntry: false })?.isDirectory())
      throw new InvalidError(`${flag}: there is no such folder.`)
    if (typed.includes(path.delimiter)) throw new InvalidError(`${flag}: PATH cannot hold a "${path.delimiter}".`)
    return typed
  }

  /** Record the flags. Call it once, before project config or plugins load.
   * A list of `hosts` without a host means that commands reach none. */
  export function set(
    input: Partial<Record<Rule, string[]>> & {
      hosts?: string[]
      deny?: string[]
      env?: string[]
      path?: string[]
    },
    cwd = process.cwd(),
  ) {
    if (flagged()) throw new Error("The sandbox paths of this run are already set")
    const seen = new Map<string, Rule>()
    const entries = RULES.flatMap((rule) =>
      (input[rule] ?? []).map((value) => {
        const flag = `--sandbox-${rule} ${value}`
        const typed = path.resolve(cwd, value)
        if (!value || !fs.existsSync(typed)) throw new InvalidError(`${flag}: the path does not exist.`)
        const resolved = Sandbox.writableGrant(typed)
        if (!resolved) throw new InvalidError(`${flag}: the path is too broad. Name a folder or file inside it.`)
        const other = seen.get(resolved)
        if (other && other !== rule) throw new InvalidError(`${flag}: --sandbox-${other} names the same path.`)
        const link = rule !== "read-write" && Sandbox.symlinks([typed]).find((item) => replaceable(item.path))
        if (link) {
          throw new InvalidError(
            `${flag}: ${link.path} is a link that a command could replace. Use the real path instead: ${resolved}`,
          )
        }
        seen.set(resolved, rule)
        return Object.freeze({ rule, path: resolved, typed })
      }),
    )
    const hosts = input.hosts?.map((value) => {
      try {
        return Object.freeze(EgressRules.parse(value))
      } catch (error) {
        throw new InvalidError(
          `--sandbox-allow-host ${value}: ${error instanceof Error ? error.message : String(error)}.`,
        )
      }
    })
    const variables = input.env?.map(variable)
    const folders = input.path?.map((value) => folder(value, cwd))
    if (entries.length) state.entries = Object.freeze(entries)
    if (hosts) state.hosts = Object.freeze(hosts)
    if (input.deny?.length) state.denied = new Set(input.deny)
    if (variables?.length) state.variables = Object.freeze(variables)
    if (folders?.length) state.folders = Object.freeze(folders)
    // Another run may already have written there: start no program from it, from now on.
    HostPrograms.exclude(...entries.filter((entry) => entry.rule === "read-write").map((entry) => entry.typed))
  }

  /** Name the folders the run itself works in: the project, its git directory
   * and the session scratch. They stay writable inside a `read` path. Until
   * this is called they do not, so a missed call stops work, not a rule. */
  export function own(paths: string[]) {
    if (!state.entries) return
    const resolved = paths.map((value) => Sandbox.writableGrant(value) ?? path.resolve(value))
    for (const entry of state.entries) {
      const hit = resolved.find((value) =>
        entry.rule === "hide" ? Filesystem.contains(entry.path, value) : entry.rule === "read" && entry.path === value,
      )
      if (hit) throw new InvalidError(`--sandbox-${entry.rule} ${entry.typed}: the run itself must write in ${hit}.`)
    }
    state.own = Object.freeze(resolved)
  }

  /** Whether this run has any such path. */
  export function active() {
    return state.entries !== undefined
  }

  /** The hosts that commands may reach, when the run has a list of its own. */
  export function hosts(): readonly EgressRules.Entry[] | undefined {
    return state.hosts
  }

  /** Whether the run was started without a permission. No setting, agent or
   * approval gives it back. */
  export function denied(permission: string) {
    return state.denied?.has(permission) ?? false
  }

  /** Whether the commands of this run have no network, whatever is approved. */
  export function offline() {
    return state.hosts?.length === 0 || denied("network")
  }

  /** The variables that the agent's commands get, each as NAME=VALUE. */
  export function variables(): readonly string[] {
    return state.variables ?? []
  }

  /** The folders that come first in the PATH of the agent's commands. */
  export function folders(): readonly string[] {
    return state.folders ?? []
  }

  /** Whether the run has any such flag at all. Only the sandbox can apply them, a
   * session that had them needs them again, and folders that were approved
   * before do not count in such a run. */
  export function flagged() {
    return Object.entries(state).some(([key, value]) => key !== "own" && value !== undefined)
  }

  export function entries(rule: Rule): readonly Entry[] {
    return state.entries?.filter((entry) => entry.rule === rule) ?? []
  }

  /** The rule that forbids `access` to a resolved path, if one does. `hide`
   * always wins; otherwise the most specific path decides. A folder approved
   * during the run is not asked about, so it cannot lift a `read` rule. */
  export function refuses(target: string, access: "read" | "write"): "read" | "hide" | undefined {
    if (!state.entries) return
    const within = (entry: Entry) => Filesystem.contains(entry.path, target) || Filesystem.contains(entry.typed, target)
    if (entries("hide").some(within)) return "hide"
    if (access === "read") return
    const depth = (paths: string[]) => Math.max(-1, ...paths.map((value) => value.length))
    const limited = depth(
      entries("read")
        .filter(within)
        .map((entry) => entry.path),
    )
    const open = depth([
      ...entries("read-write")
        .filter(within)
        .map((entry) => entry.path),
      ...state.own.filter((value) => Filesystem.contains(value, target)),
    ])
    return limited > open ? "read" : undefined
  }

  export function assert(target: string, access: "read" | "write") {
    const rule = refuses(target, access)
    if (rule) throw new RefusedError(target, rule)
  }

  /** Tests only. */
  export function reset() {
    state.entries = undefined
    state.hosts = undefined
    state.denied = undefined
    state.variables = undefined
    state.folders = undefined
    state.own = []
  }
}
