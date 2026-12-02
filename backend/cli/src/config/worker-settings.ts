import z from "zod"
import path from "path"
import fs from "fs/promises"
import { parse as parseJsonc } from "jsonc-parser"
import { Global } from "@/global"
import { SubagentBudget } from "@/session/subagent-budget"

/**
 * Worker settings live in worker.json beside the global config. Released
 * clients validate openscience.json(c) strictly and refuse to start on an
 * unknown top-level key, so nothing here is ever written into that file.
 * The file keeps keys this build does not know, and a file saved by a newer
 * version is read but never written over.
 */
export namespace WorkerSettings {
  export const VERSION = 1
  export const Route = z.enum(["chatgpt", "subscription", "byok", "managed", "local", "custom"])
  export type Route = z.infer<typeof Route>
  export const Entry = z.object({ providerID: z.string(), modelID: z.string(), route: Route.nullable() }).passthrough()
  export type Entry = z.infer<typeof Entry>

  const KNOWN = [
    "version",
    "enabled",
    "usd",
    "tokens",
    "deadlineMs",
    "usdIncrease",
    "tokenIncrease",
    "deep",
    "fast",
    "walletCap",
  ]
  const MIGRATED = ["enabled", "usd", "tokens", "deadlineMs", "usdIncrease", "tokenIncrease"]

  export class NewerError extends Error {
    constructor() {
      super("worker.json was saved by a newer version of OpenScience; update before changing worker settings")
      this.name = "WorkerSettingsNewerError"
    }
  }

  export function file() {
    return path.join(Global.Path.config, "worker.json")
  }
  function legacyFile() {
    return path.join(Global.Path.config, "subagents.json")
  }

  type Raw = { exists: false } | { exists: true; raw: Record<string, unknown> } | { exists: true; error: string }

  async function load(): Promise<Raw> {
    const text = await Bun.file(file())
      .text()
      .catch((err) => (err.code === "ENOENT" ? undefined : Promise.reject(err)))
    if (text === undefined) return { exists: false }
    const errors: unknown[] = []
    const value = parseJsonc(text, errors as never[], { allowTrailingComma: true })
    if (errors.length || value === null || typeof value !== "object" || Array.isArray(value))
      return { exists: true, error: "worker.json is not valid JSON" }
    return { exists: true, raw: value as Record<string, unknown> }
  }

  const versionOf = (raw: Record<string, unknown>) => (typeof raw.version === "number" ? raw.version : VERSION)

  /** Model names that mark a small, quick model; such a model is a Fast worker, anything else Deep. */
  const FAST_NAME = /(?:^|[-_./:])(?:flash|flashx|mini|nano|haiku|lite|air|turbo|small|fast|instant)(?=$|[-_./:\d])/i

  /** Convert the pre-worker.json shape (single "p/m" model) into the current one. The single model joins the
   * Fast list when its name marks a small, quick model, else the Deep list; an empty list borrows the other. */
  export function fromLegacy(old: Record<string, unknown>): Record<string, unknown> {
    const next: Record<string, unknown> = { version: VERSION }
    for (const key of MIGRATED) if (key in old) next[key] = old[key]
    const model = old.model
    if (typeof model === "string" && model.includes("/")) {
      const index = model.indexOf("/")
      const modelID = model.slice(index + 1)
      next[FAST_NAME.test(modelID) ? "fast" : "deep"] = [{ providerID: model.slice(0, index), modelID, route: null }]
    }
    return next
  }

  export async function migrate(): Promise<void> {
    if (await Bun.file(file()).exists()) return
    const text = await Bun.file(legacyFile())
      .text()
      .catch(() => undefined)
    if (text === undefined) return
    const old = parseJsonc(text, [], { allowTrailingComma: true })
    if (old === null || typeof old !== "object" || Array.isArray(old)) return
    await save(fromLegacy(old as Record<string, unknown>))
    await fs.rm(legacyFile(), { force: true })
  }

  async function save(raw: Record<string, unknown>) {
    const filepath = file()
    await fs.mkdir(path.dirname(filepath), { recursive: true })
    // Two saves in one process (Settings and a route fill-in) must not share a temp file.
    const temp = `${filepath}.${process.pid}.${crypto.randomUUID()}.tmp`
    await Bun.write(temp, JSON.stringify(raw, null, 2) + "\n")
    await fs.rename(temp, filepath)
  }

  export async function read(): Promise<{
    settings: SubagentBudget.Settings | undefined
    newer: boolean
    error?: string
  }> {
    await migrate()
    const loaded = await load()
    if (!loaded.exists) return { settings: undefined, newer: false }
    if ("error" in loaded) return { settings: undefined, newer: false, error: loaded.error }
    const newer = versionOf(loaded.raw) > VERSION
    const parsed = SubagentBudget.Settings.safeParse({ ...loaded.raw, version: VERSION })
    if (!parsed.success) return { settings: undefined, newer, error: parsed.error.message }
    return { settings: parsed.data, newer }
  }

  export async function write(value: SubagentBudget.Settings | undefined): Promise<void> {
    await migrate()
    const loaded = await load()
    if (loaded.exists && "error" in loaded) throw new Error(loaded.error)
    const raw = loaded.exists ? loaded.raw : {}
    if (loaded.exists && versionOf(raw) > VERSION) throw new NewerError()
    if (value !== undefined) {
      const parsed = SubagentBudget.Settings.safeParse(value)
      if (!parsed.success) throw new Error(parsed.error.message)
    }
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(raw)) if (!KNOWN.includes(key)) next[key] = item
    if (value === undefined) {
      if (Object.keys(next).length === 0) return void (await fs.rm(file(), { force: true }))
      return save({ version: VERSION, ...next })
    }
    // Known fields are replaced, not merged, so an omitted field is reset.
    for (const key of KNOWN)
      if (key in value && (value as Record<string, unknown>)[key] !== undefined)
        next[key] = (value as Record<string, unknown>)[key]
    await save({ version: VERSION, ...next })
  }
}
