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
// visual may open links to, the built-in research sites the person removed,
// and whether the browser's privacy notice was dismissed. Blocked hosts live with Network (blocked.json),
// which web fetch shares. Like Network, this store is an enforcement input: a
// malformed file fails closed, and no change is built on that closed state.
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
      // The built-in research sites (Sites.RESEARCH) the person removed: never
      // approved again, even when an update changes the list.
      researchRemoved: z
        .array(Origin)
        .default([])
        .describe("Built-in research sites the person removed from the default approved list"),
      // The privacy notice the Browser pane shows the first time the agent browses.
      noticeDismissed: z.boolean().default(false).describe("Whether the browser's privacy notice was dismissed"),
    })
    .strict()
    .transform((state) => ({
      ...state,
      sites: merge(state.sites),
      linkSites: [...new Set(state.linkSites)],
      researchRemoved: [...new Set(state.researchRemoved)],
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
    return {
      web: true,
      visuals: true,
      sites: [],
      scholarly: false,
      linkSites: [],
      researchRemoved: [],
      noticeDismissed: false,
    }
  }

  /** The fail-closed state of a file that cannot be read; `closed` marks it. */
  type Read = { state: State; closed?: true }

  function closed(reason: unknown): Read {
    log.error("invalid persisted browser settings; turning web browsing off", { reason })
    return {
      state: {
        web: false,
        visuals: true,
        sites: [],
        scholarly: false,
        linkSites: [],
        researchRemoved: Sites.RESEARCH.map((site) => site.origin),
        noticeDismissed: false,
      },
      closed: true,
    }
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

  async function read(): Promise<Read> {
    const text = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => error)
    if (text instanceof Error) return text.code === "ENOENT" ? { state: defaults() } : closed(text)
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
    return parsed.success ? { state: parsed.data } : closed(parsed.error.issues)
  }

  /** A change on top of the stored state; refused while the file cannot be
   * read, so the closed state (browsing off, no sites) is never persisted. */
  async function update(change: (state: State) => State): Promise<State> {
    return store.mutation(async () => {
      const current = await read()
      if (current.closed) throw unreadable()
      return store.persist(State.parse(change(current.state)))
    })
  }

  function unreadable() {
    return new Error(
      `The browser settings file cannot be read, so it was not changed. Fix or remove ${file}, then try again.`,
    )
  }

  export async function get(): Promise<State> {
    return (await read()).state
  }

  /** Replace the whole state (the Customize → Browser panel's save). Refused
   * while the stored file cannot be read: the panel's copy of the closed
   * state would otherwise be saved as the person's choice. */
  export async function set(input: z.input<typeof State>): Promise<State> {
    State.parse(input)
    return store.mutation(async () => {
      const current = await read()
      if (current.closed) throw unreadable()
      // A save that does not name the removed research sites or the notice
      // (an earlier client) keeps what is stored: a removal is never undone by it.
      return store.persist(
        State.parse({
          researchRemoved: current.state.researchRemoved,
          noticeDismissed: current.state.noticeDismissed,
          ...input,
        }),
      )
    })
  }

  /** Remove one built-in research site from the default approved list, for good. */
  export async function removeResearch(origin: string): Promise<State> {
    if (!Sites.RESEARCH.some((site) => site.origin === origin))
      throw new Error(`${origin} is not a built-in research site`)
    return update((state) => ({ ...state, researchRemoved: [...state.researchRemoved, origin] }))
  }

  /** The privacy notice was dismissed: not shown again on this machine. */
  export async function dismissNotice(): Promise<State> {
    return update((state) => ({ ...state, noticeDismissed: true }))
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
