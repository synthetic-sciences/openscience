import fs from "fs"
import path from "path"
import { Filesystem } from "../util/filesystem"
import { Sandbox } from "./sandbox"

/**
 * Extra sandbox paths for one `openscience run`: what its commands and file
 * tools may read or write beyond the project, and what they must not see.
 *
 * The run command sets them from its flags and they last as long as the
 * process. Nothing in config, the HTTP API or the environment reaches them, and
 * they are never stored: a session resumed later must not keep access that
 * nobody gave it.
 */
export namespace RunPaths {
  export const RULES = ["read", "read-write", "hide"] as const
  export type Rule = (typeof RULES)[number]

  export interface Entry {
    rule: Rule
    /** The path with its symlinks resolved. */
    path: string
    /** The absolute path as it was typed. Commands may use this spelling. */
    typed: string
    /** Whether it was a folder at launch. A sandbox decides by this, not by a
     * new look at the disk, which a command can make fail. */
    folder: boolean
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

  const state: { entries?: readonly Entry[]; own: readonly string[] } = { own: [] }

  /** Record the flags. Call it once, before project config or plugins load. */
  export function set(input: Partial<Record<Rule, string[]>>, cwd = process.cwd()) {
    if (state.entries) throw new Error("The sandbox paths of this run are already set")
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
        seen.set(resolved, rule)
        return Object.freeze({ rule, path: resolved, typed, folder: fs.statSync(resolved).isDirectory() })
      }),
    )
    if (entries.length) state.entries = Object.freeze(entries)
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
    // A command could point such a link at a file of its own, and whoever reads
    // the typed path after that would trust it.
    const writable = [...entries("read-write").map((entry) => entry.path), ...resolved]
    for (const entry of [...entries("read"), ...entries("hide")]) {
      const link = Sandbox.symlinks([entry.typed]).find(
        (item) => writable.some((root) => Filesystem.contains(root, item.path)) && !refuses(item.path, "write"),
      )
      if (!link) continue
      throw new InvalidError(
        `--sandbox-${entry.rule} ${entry.typed}: ${link.path} is a link that the run can change. Name the real path, ${entry.path}.`,
      )
    }
  }

  /** Whether this run has any such path. */
  export function active() {
    return state.entries !== undefined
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
    state.own = []
  }
}
