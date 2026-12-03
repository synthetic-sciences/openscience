import path from "path"
import fs from "fs/promises"
import z from "zod"
import { Global } from "../global"
import { Log } from "../util/log"
import { SettingsFile } from "./file"
import { Sites } from "@/browser/sites"

// The browser's own settings: whether the agent may browse websites and use
// visuals, the sites the person approved for the browser (separate from web
// fetch's Network allow-list), the opt-in scholarly group, and the sites a
// visual may open links to. Blocked hosts live in Network state, which web
// fetch shares. Like Network, this store is an enforcement input: a malformed
// file fails closed.
export namespace BrowserSettings {
  const log = Log.create({ service: "settings.browser" })

  /** A canonical `scheme://host[:port]` origin on a public DNS name. */
  export const Origin = z.string().refine((value) => {
    try {
      return Sites.storable(value) === value
    } catch {
      return false
    }
  }, "Expected a canonical http(s) origin on a public host name, such as https://example.org")

  // For subdomains: true the origin is the offered parent domain's, so the
  // entry approves that host and every host under it.
  export const Site = z.object({ origin: Origin, subdomains: z.boolean() }).strict()
  export type Site = z.output<typeof Site>

  export const State = z
    .object({
      web: z.boolean(),
      visuals: z.boolean(),
      sites: z.array(Site),
      scholarly: z.boolean(),
      linkSites: z.array(Origin),
    })
    .strict()
    .transform((state) => ({
      ...state,
      sites: merge(state.sites),
      linkSites: [...new Set(state.linkSites)],
    }))
  export type State = z.output<typeof State>

  const file = path.join(Global.Path.data, "settings", "browser.json")
  const version = 1
  const store = SettingsFile.define({
    file,
    lock: "settings:browser",
    lease: path.join(Global.Path.config, "browser-settings.lock"),
    version,
  })

  export function defaults(): State {
    return { web: true, visuals: true, sites: [], scholarly: false, linkSites: [] }
  }

  function closed(reason: unknown): State {
    log.error("invalid persisted browser settings; turning web browsing off", { reason })
    return { web: false, visuals: true, sites: [], scholarly: false, linkSites: [] }
  }

  // One entry per origin. Approving a site again never narrows an earlier
  // "and its subdomains" approval; removing the site is how to narrow it.
  function merge(sites: Site[]): Site[] {
    const result = new Map<string, Site>()
    for (const site of sites) {
      const subdomains = (result.get(site.origin)?.subdomains ?? false) || site.subdomains
      result.set(site.origin, { origin: site.origin, subdomains })
    }
    return [...result.values()]
  }

  async function read(): Promise<State> {
    const text = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => error)
    if (text instanceof Error) return text.code === "ENOENT" ? defaults() : closed(text)
    const raw = (() => {
      try {
        return JSON.parse(text) as unknown
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error))
      }
    })()
    if (raw instanceof Error) return closed(raw)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return closed("Browser settings must be an object")
    const record = raw as Record<string, unknown>
    if (record.version !== version) return closed(`Unsupported browser settings version: ${String(record.version)}`)
    const { version: _, ...candidate } = record
    const parsed = State.safeParse(candidate)
    return parsed.success ? parsed.data : closed(parsed.error.issues)
  }

  async function update(change: (state: State) => State): Promise<State> {
    return store.mutation(async () => store.persist(State.parse(change(await read()))))
  }

  export async function get(): Promise<State> {
    return read()
  }

  export async function set(input: z.input<typeof State>): Promise<State> {
    const state = State.parse(input)
    return store.mutation(() => store.persist(state))
  }

  /** Approve a site for the browser, stored as its canonical origin. For "and
   * its subdomains" pass the origin of the offered parent domain, not the
   * requested host's origin. */
  export async function allowSite(origin: string, subdomains: boolean): Promise<State> {
    const site = Site.parse({ origin: Sites.storable(origin), subdomains })
    return update((state) => ({ ...state, sites: [...state.sites, site] }))
  }

  export async function removeSite(origin: string): Promise<State> {
    return update((state) => ({ ...state, sites: state.sites.filter((site) => site.origin !== origin) }))
  }

  export async function allowLinkSite(origin: string): Promise<State> {
    const value = Origin.parse(Sites.storable(origin))
    return update((state) => ({ ...state, linkSites: [...state.linkSites, value] }))
  }
}
