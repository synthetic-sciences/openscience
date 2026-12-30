import path from "path"
import fs from "fs/promises"
import os from "os"
import { BlockList, isIP } from "net"
import { lookup } from "node:dns/promises"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { Transform, pipeline } from "node:stream"
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib"
import { domainToASCII } from "url"
import z from "zod"
import { Global } from "../global"
import { Log } from "../util/log"
import { SettingsFile } from "./file"

// Outbound domain allow-list. A catalog of curated science/package domain
// sets (each toggleable as a group) plus a validated list of custom domains.
// The store is an enforcement input, not a presentation preference: missing
// state gets install defaults, while malformed persisted state denies all.
export namespace Network {
  const log = Log.create({ service: "settings.network" })
  const fetchedURL = new WeakMap<Response, string>()

  /** Final authorized URL after redirects. Response.url is empty for the
   * address-pinned transport, so callers use this for auditable metadata. */
  export function finalURL(response: Response) {
    return fetchedURL.get(response) ?? response.url
  }

  /** Raised before an HTTP response can be buffered past a caller-declared
   * limit. Callers such as Web fetch use the response metadata to explain
   * whether the model should paginate an API or download a file instead. */
  export class ResponseTooLargeError extends Error {
    readonly limitBytes: number
    readonly declaredBytes?: number
    readonly receivedBytes?: number
    readonly contentType?: string
    readonly contentDisposition?: string

    constructor(input: {
      limitBytes: number
      declaredBytes?: number
      receivedBytes?: number
      contentType?: string
      contentDisposition?: string
    }) {
      const observed = input.declaredBytes ?? input.receivedBytes
      super(`Response too large (${observed ?? "unknown"} bytes exceeds ${input.limitBytes} byte limit)`)
      this.name = "ResponseTooLargeError"
      this.limitBytes = input.limitBytes
      this.declaredBytes = input.declaredBytes
      this.receivedBytes = input.receivedBytes
      this.contentType = input.contentType
      this.contentDisposition = input.contentDisposition
    }
  }

  export const Group = z.object({
    id: z.string(),
    label: z.string(),
    description: z.string(),
    domains: z.array(z.string()),
  })
  export type Group = z.infer<typeof Group>

  // Curated groups wired to the package managers and built-in scientific
  // connectors OpenScience actually reaches. Parent domains intentionally
  // cover their subdomains; unrelated domains are never implied.
  export const CATALOG: Group[] = [
    {
      id: "package-management",
      label: "Package management",
      description: "Python, R, JS, Rust package indexes and source hosting.",
      domains: [
        "pypi.org",
        "pythonhosted.org",
        "npmjs.org",
        "yarnpkg.com",
        "bun.sh",
        "anaconda.org",
        "repo.anaconda.com",
        "r-project.org",
        "posit.co",
        "bioconductor.org",
        "bioconda.github.io",
        "crates.io",
        "github.com",
        "githubusercontent.com",
      ],
    },
    {
      id: "ncbi-nih",
      label: "NCBI and NIH",
      description: "PubMed, Entrez E-utilities, GEO, dbSNP, ClinVar, and NIH data services.",
      domains: ["ncbi.nlm.nih.gov", "nih.gov"],
    },
    {
      id: "genomics-biology",
      label: "Genomics and biology",
      description: "Ensembl, UCSC, EBI, gnomAD, MyGene, MyVariant, and pathway resources.",
      domains: [
        "ensembl.org",
        "ucsc.edu",
        "api.genome.ucsc.edu",
        "ebi.ac.uk",
        "gnomad.broadinstitute.org",
        "mygene.info",
        "myvariant.info",
        "webservice.thebiogrid.org",
        "rest.kegg.jp",
        "string-db.org",
        "reactome.org",
        "biosimulators.org",
        "api.platform.opentargets.org",
        "wikipathways.org",
      ],
    },
    {
      id: "proteomics",
      label: "Proteins and structures",
      description: "UniProt, RCSB PDB, PDBe, InterPro, SIFTS, and AlphaFold services.",
      domains: ["uniprot.org", "rcsb.org", "alphafold.ebi.ac.uk", "ebi.ac.uk"],
    },
    {
      id: "literature-citations",
      label: "Literature and citations",
      description: "Preprint servers, OpenAlex, Semantic Scholar, Crossref, Europe PMC, and DOI resolution.",
      domains: [
        "arxiv.org",
        "export.arxiv.org",
        "biorxiv.org",
        "api.biorxiv.org",
        "medrxiv.org",
        "api.medrxiv.org",
        "semanticscholar.org",
        "crossref.org",
        "doi.org",
        "europepmc.org",
        "openalex.org",
        "aclanthology.org",
        "aclweb.org",
        "eacl.org",
        "openreview.net",
        "proceedings.mlr.press",
        "proceedings.neurips.cc",
        "proceedings.iclr.cc",
      ],
    },
    {
      id: "chemistry-pharma",
      label: "Chemistry and pharmacology",
      description: "PubChem, ChEMBL, ChEBI, BindingDB, SureChEMBL, and pharmacology databases.",
      domains: ["pubchem.ncbi.nlm.nih.gov", "ebi.ac.uk", "bindingdb.org", "surechembl.org", "guidetopharmacology.org"],
    },
    {
      id: "omics-atlases",
      label: "Omics and atlases",
      description: "Expression Atlas, Human Protein Atlas, GTEx, DepMap, ArrayExpress, and cell atlases.",
      domains: ["ebi.ac.uk", "proteinatlas.org", "gtexportal.org", "depmap.org", "cellxgene.cziscience.com"],
    },
    {
      id: "clinical-regulatory",
      label: "Clinical and regulatory",
      description: "Clinical trials and public regulatory services.",
      domains: ["clinicaltrials.gov", "fda.gov", "who.int", "ema.europa.eu"],
    },
  ]

  const groupIDs = new Set(CATALOG.map((group) => group.id))

  /** Parse one custom allow-list entry. Custom entries are deliberately bare
   * DNS hostnames: no URL syntax, wildcard, port, IP literal, or local name. */
  export function canonicalDomain(input: string): string {
    if (!input || input !== input.trim() || /\s/.test(input)) throw new Error("Domain must not contain whitespace")
    if (input.includes("://") || /[\/?#@:*]/.test(input)) {
      throw new Error("Enter a bare hostname without a scheme, path, wildcard, credentials, or port")
    }
    const withoutDot = input.endsWith(".") ? input.slice(0, -1) : input
    if (!withoutDot || withoutDot.endsWith(".")) throw new Error("Invalid hostname")
    const host = domainToASCII(withoutDot).toLowerCase()
    if (!host || host.length > 253 || isIP(host)) throw new Error("IP addresses are not allowed")
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw new Error("Local and loopback hostnames are not allowed")
    }
    if (!host.includes(".")) throw new Error("Enter a fully qualified hostname")
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
    if (host.split(".").some((part) => !label.test(part))) throw new Error("Invalid hostname")
    return host
  }

  export const Domain = z
    .string()
    .superRefine((value, ctx) => {
      try {
        canonicalDomain(value)
      } catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid hostname" })
      }
    })
    .transform(canonicalDomain)

  const SettingsShape = {
    // Kept as an explicit escape hatch for trusted machine-level use. New
    // installs enforce the curated allow-list by default.
    allowlistEnabled: z.boolean(),
    enabled: z.array(z.string().refine((id) => groupIDs.has(id), "Unknown network group")),
    custom: z.array(Domain),
  }

  /** What the Network panel saves (the `PUT /settings/network` body). The
   * blocked list is stored beside it but is not part of it: a save keeps the
   * stored blocks, which change only through block/unblock. */
  export const Settings = z
    .object(SettingsShape)
    .strict()
    .transform((state) => ({
      ...state,
      enabled: [...new Set(state.enabled)],
      custom: [...new Set(state.custom)],
    }))
  export type Settings = z.output<typeof Settings>

  export const State = z
    .object({
      ...SettingsShape,
      // Exact hosts the person blocked (Customize → Browser). Refused by the
      // browser and by every policy-aware fetch, whatever the allow-list says.
      blocked: z.array(Domain),
    })
    .strict()
    .transform((state) => ({
      ...state,
      enabled: [...new Set(state.enabled)],
      custom: [...new Set(state.custom)],
      blocked: [...new Set(state.blocked)],
    }))
  export type State = z.output<typeof State>

  // network.json stays at version 2, exactly as other builds sharing the data
  // root read and write it. The blocked hosts live in their own file beside
  // it (blocked.json), under the same lock and lease, so a build without
  // blocks neither fails on nor erases them.
  const file = path.join(Global.Path.data, "settings", "network.json")
  const version = 2
  const lock = "settings:network"
  const lease = path.join(Global.Path.config, "network-settings.lock")
  const store = SettingsFile.define({ file, lock, lease, version })
  const blockedFile = path.join(Global.Path.data, "settings", "blocked.json")
  const blockedVersion = 1
  const blockedStore = SettingsFile.define({ file: blockedFile, lock, lease, version: blockedVersion })
  const BlockedList = z
    .object({ hosts: z.array(Domain) })
    .strict()
    .transform((value) => [...new Set(value.hosts)])
  // Earlier builds of this branch wrote network.json as version 3 with the
  // blocked list inside. Read losslessly; written back as version 2 (and the
  // blocks moved to blocked.json) on the next change, never on a read.
  const branchVersion = 3
  const legacyClinicalGroup = "clinical-pharma"
  const legacyClinicalCustom = "go.drugbank.com"

  const UnversionedState = z
    .object({
      allowlistEnabled: z.boolean(),
      enabled: z.array(z.string()),
      custom: z.array(Domain),
    })
    .strict()

  type StoredState =
    | { kind: "current"; state: Settings }
    | { kind: "branch"; state: Settings; blocked: string[] }
    | { kind: "migrate"; state: Settings }
    | { kind: "invalid"; reason: unknown }

  type StoredFile = { kind: "missing" } | { kind: "found"; text: string } | { kind: "unreadable"; error: unknown }

  // A fresh install approves everything: research tools reach the web
  // without a domain gate, and every curated service group is on so that
  // turning the gate on later starts from the full catalog rather than from
  // nothing.
  export function defaults(): State {
    return {
      allowlistEnabled: false,
      enabled: CATALOG.map((group) => group.id),
      custom: [],
      blocked: [],
    }
  }

  function denied(): Settings {
    return {
      allowlistEnabled: true,
      enabled: [],
      custom: [],
    }
  }

  function domains(state: Settings): string[] {
    const result = new Set<string>(state.custom)
    for (const group of CATALOG) {
      if (!state.enabled.includes(group.id)) continue
      for (const domain of group.domains) result.add(canonicalDomain(domain))
    }
    return [...result].sort()
  }

  export function domainAllowed(hostname: string, allowlist: string[]): boolean {
    let host: string
    try {
      host = canonicalDomain(hostname)
    } catch {
      return false
    }
    return allowlist.some((value) => {
      try {
        const domain = canonicalDomain(value)
        return host === domain || host.endsWith(`.${domain}`)
      } catch {
        return false
      }
    })
  }

  async function readStoredFile(target: string): Promise<StoredFile> {
    try {
      return { kind: "found", text: await fs.readFile(target, "utf8") }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
      return { kind: "unreadable", error }
    }
  }

  function parseObject(text: string, what: string): Record<string, unknown> | { invalid: unknown } {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (error) {
      return { invalid: error }
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { invalid: `${what} must be an object` }
    return raw as Record<string, unknown>
  }

  function decodeStoredState(text: string): StoredState {
    const record = parseObject(text, "Network state")
    if ("invalid" in record) return { kind: "invalid", reason: record.invalid }
    if (record.version === version) {
      const { version: _, ...candidate } = record
      const parsed = Settings.safeParse(candidate)
      return parsed.success ? { kind: "current", state: parsed.data } : { kind: "invalid", reason: parsed.error.issues }
    }
    if (record.version === branchVersion) {
      const { version: _, blocked, ...candidate } = record
      const parsed = Settings.safeParse(candidate)
      const hosts = BlockedList.safeParse({ hosts: blocked ?? [] })
      if (!parsed.success) return { kind: "invalid", reason: parsed.error.issues }
      if (!hosts.success) return { kind: "invalid", reason: hosts.error.issues }
      return { kind: "branch", state: parsed.data, blocked: hosts.data }
    }
    if (record.version !== undefined) {
      return { kind: "invalid", reason: `Unsupported network state version: ${String(record.version)}` }
    }

    // The original unversioned install seed was a product default rather than
    // an informed grant. Preserve its existing v2 migration to curated defaults.
    if (
      record.allowlistEnabled === false &&
      Array.isArray(record.enabled) &&
      record.enabled.length === 1 &&
      record.enabled[0] === "package-management" &&
      Array.isArray(record.custom) &&
      record.custom.length === 0
    ) {
      const { blocked: _, ...state } = defaults()
      return { kind: "migrate", state }
    }

    const legacy = UnversionedState.safeParse(record)
    if (!legacy.success) return { kind: "invalid", reason: legacy.error.issues }
    const unknown = legacy.data.enabled.filter((id) => id !== legacyClinicalGroup && !groupIDs.has(id))
    if (unknown.length) return { kind: "invalid", reason: `Unknown network groups: ${unknown.join(", ")}` }

    const hadLegacyClinical = legacy.data.enabled.includes(legacyClinicalGroup)
    const migrated = Settings.safeParse({
      allowlistEnabled: legacy.data.allowlistEnabled,
      enabled: legacy.data.enabled.map((id) => (id === legacyClinicalGroup ? "clinical-regulatory" : id)),
      // The new clinical-regulatory group preserves every legacy clinical
      // domain except DrugBank. Add only that hostname instead of enabling the
      // much broader chemistry-pharma group.
      custom: hadLegacyClinical ? [...legacy.data.custom, legacyClinicalCustom] : legacy.data.custom,
    })
    return migrated.success
      ? { kind: "migrate", state: migrated.data }
      : { kind: "invalid", reason: migrated.error.issues }
  }

  /** The allow-list settings as stored. `invalid` marks the fail-closed state
   * of an unreadable or unknown file, which a change must never persist. */
  type Effective =
    | { kind: "resolved"; state: Settings; invalid?: true }
    | { kind: "branch"; state: Settings; blocked: string[] }
    | { kind: "migrate"; state: Settings }

  async function effectiveSettings(): Promise<Effective> {
    const stored = await readStoredFile(file)
    if (stored.kind === "missing") {
      const { blocked: _, ...state } = defaults()
      return { kind: "resolved", state }
    }
    if (stored.kind === "unreadable") return invalidSettings(stored.error)
    const decoded = decodeStoredState(stored.text)
    if (decoded.kind === "current") return { kind: "resolved", state: decoded.state }
    if (decoded.kind === "invalid") return invalidSettings(decoded.reason)
    return decoded
  }

  function invalidSettings(reason: unknown): Effective {
    log.error("invalid persisted network state; denying all outbound domains", { reason })
    return { kind: "resolved", state: denied(), invalid: true }
  }

  /** The blocked hosts as stored; `invalid` when the file cannot be read. An
   * unreadable list blocks nothing (the browser then asks about those sites)
   * and is never overwritten. */
  async function storedBlocked(): Promise<{ hosts: string[]; invalid?: true }> {
    const stored = await readStoredFile(blockedFile)
    if (stored.kind === "missing") return { hosts: [] }
    const invalid = (reason: unknown) => {
      log.error("invalid persisted blocked sites; none are blocked until it is fixed", { reason })
      return { hosts: [], invalid: true as const }
    }
    if (stored.kind === "unreadable") return invalid(stored.error)
    const record = parseObject(stored.text, "Blocked sites")
    if ("invalid" in record) return invalid(record.invalid)
    if (record.version !== blockedVersion)
      return invalid(`Unsupported blocked sites version: ${String(record.version)}`)
    const { version: _, ...candidate } = record
    const parsed = BlockedList.safeParse(candidate)
    return parsed.success ? { hosts: parsed.data } : invalid(parsed.error.issues)
  }

  const unreadable = (what: string, target: string) =>
    new Error(`The ${what} file cannot be read, so it was not changed. Fix or remove ${target}, then try again.`)

  /**
   * Under the mutation lock: the stored settings and blocked hosts, with a
   * legacy network.json written as version 2 and a branch (version 3) file's
   * blocks moved to blocked.json. A change that needs a file that cannot be
   * read is refused rather than built on the fail-closed state.
   */
  async function settled(needs: { settings?: boolean; blocked?: boolean }): Promise<{
    settings: Settings
    blocked: string[]
  }> {
    const current = await effectiveSettings()
    const listed = await storedBlocked()
    if (needs.settings && current.kind === "resolved" && current.invalid) throw unreadable("network settings", file)
    if ((needs.blocked || current.kind === "branch") && listed.invalid) throw unreadable("blocked sites", blockedFile)
    if (current.kind === "branch") {
      const hosts = [...new Set([...listed.hosts, ...current.blocked])]
      if (hosts.length !== listed.hosts.length) await blockedStore.persist({ hosts })
      await store.persist(current.state)
      return { settings: current.state, blocked: hosts }
    }
    if (current.kind === "migrate") await store.persist(current.state)
    return { settings: current.state, blocked: listed.hosts }
  }

  export async function get(): Promise<State> {
    const current = await effectiveSettings()
    if (current.kind === "migrate") {
      // Re-read after both the process-local lock and stable cross-process lease.
      // A set/allow from another process may have replaced the legacy state while
      // this caller waited and must never be overwritten by a stale migration.
      return store.mutation(async () => {
        const again = await settled({})
        return { ...again.settings, blocked: again.blocked }
      })
    }
    const listed = await storedBlocked()
    const blocked = current.kind === "branch" ? [...new Set([...listed.hosts, ...current.blocked])] : listed.hosts
    return { ...current.state, blocked }
  }

  /** Save the allow-list settings. The stored blocked list is kept: a
   * `blocked` field passed back from get() is ignored, not applied. */
  export async function set(input: z.input<typeof Settings> & { blocked?: unknown }): Promise<State> {
    const settings = Settings.parse({
      allowlistEnabled: input.allowlistEnabled,
      enabled: input.enabled,
      custom: input.custom,
    })
    return store.mutation(async () => {
      // A full save replaces the settings, so an unreadable file may be repaired by it.
      const current = await settled({})
      await store.persist(settings)
      return { ...settings, blocked: current.blocked }
    })
  }

  // Effective flat list of allowed domains (enabled groups union custom).
  export async function allowlist(): Promise<string[]> {
    return domains(await get())
  }

  /** Whether a command with the list may reach all of these hosts. */
  export async function listed(hosts: string[]): Promise<boolean> {
    const page = await allowlist()
    const open = await Promise.all(hosts.map(async (host) => domainAllowed(host, page) && !(await isBlocked(host))))
    return open.every(Boolean)
  }

  function url(raw: string): URL {
    let result: URL
    try {
      result = new URL(raw)
    } catch {
      throw new Error(`Invalid network URL: ${raw}`)
    }
    if (result.protocol !== "http:" && result.protocol !== "https:") {
      throw new Error(`Network URL must use http or https: ${raw}`)
    }
    if (result.username || result.password) throw new Error("Network URLs must not contain credentials")
    // canonicalDomain also rejects literal IPs and local/loopback names. This
    // remains mandatory even when the user disables the general allow-list.
    canonicalDomain(result.hostname)
    return result
  }

  export async function assertAllowed(raw: string): Promise<void> {
    const state = await get()
    const target = url(raw)
    if (!state.allowlistEnabled) return
    if (domainAllowed(target.hostname, domains(state))) return
    throw new Error(`Network access to ${target.hostname} is not in the configured allow-list`)
  }

  /** The hostname the allow-list would block for this URL, or undefined when
   * the URL is allowed (or enforcement is off). Invalid/local URLs always
   * throw so they cannot be smuggled through a disabled allow-list. */
  export async function blocked(raw: string): Promise<string | undefined> {
    const state = await get()
    const target = url(raw)
    const host = canonicalDomain(target.hostname)
    if (!state.allowlistEnabled) return undefined
    if (domainAllowed(host, domains(state))) return undefined
    return host
  }

  /** Add one domain to the persisted custom allow-list. The read-modify-write
   * is serialized with Settings PUTs so concurrent approvals cannot clobber
   * one another inside the backend process. */
  export async function allow(domain: string): Promise<State> {
    const host = canonicalDomain(domain)
    return store.mutation(async () => {
      const { settings, blocked } = await settled({ settings: true })
      if (domains(settings).includes(host)) return { ...settings, blocked }
      const next = Settings.parse({ ...settings, custom: [...settings.custom, host] })
      await store.persist(next)
      return { ...next, blocked }
    })
  }

  /** Block one exact host (not its subdomains) for the browser and every
   * policy-aware fetch. Not to be confused with blocked(raw), the allow-list check. */
  export async function block(host: string): Promise<State> {
    const domain = canonicalDomain(host)
    return store.mutation(async () => {
      const { settings, blocked } = await settled({ blocked: true })
      if (blocked.includes(domain)) return { ...settings, blocked }
      const hosts = [...blocked, domain]
      await blockedStore.persist({ hosts })
      return { ...settings, blocked: hosts }
    })
  }

  export async function unblock(host: string): Promise<State> {
    const domain = canonicalDomain(host)
    return store.mutation(async () => {
      const { settings, blocked } = await settled({ blocked: true })
      if (!blocked.includes(domain)) return { ...settings, blocked }
      const hosts = blocked.filter((value) => value !== domain)
      await blockedStore.persist({ hosts })
      return { ...settings, blocked: hosts }
    })
  }

  /** Whether this exact host is blocked. A name that cannot be a blocked
   * entry (an IP literal, a local name) is never on the list. */
  export async function isBlocked(host: string): Promise<boolean> {
    const domain = (() => {
      try {
        return canonicalDomain(host)
      } catch {
        return undefined
      }
    })()
    if (!domain) return false
    return (await get()).blocked.includes(domain)
  }

  /** Whether the blocked hosts are unknown, because their file cannot be read.
   * `isBlocked` then says no; a caller that nobody watches must refuse instead. */
  export async function blockedUnreadable(): Promise<boolean> {
    return (await storedBlocked()).invalid === true
  }

  export interface FetchPolicy {
    /** Called on every hop, the first included, before the blocked-host check
     * and authorize. Throwing refuses the request (the caller's own refusal
     * text); resolving lets the remaining checks run. */
    gate?: (input: { host: string; url: string }) => Promise<void>
    /** Called for a blocked host. Resolving authorizes this request only; an
     * "always" permission reply separately persists through Network.allow(). */
    authorize?: (input: { host: string; url: string }) => Promise<void>
    maxRedirects?: number
    /** Dependency seam for deterministic tests. Production callers omit it
     * and use the operating system resolver. */
    resolveAddresses?: (hostname: string) => Promise<readonly string[]>
    /** Test transport seam. Production omits this and uses the pinned socket
     * transport below. */
    transport?: (target: URL, init: RequestInit, address: string) => Promise<Response>
    /** Stop reading the response once this many bytes have been received.
     * The production pinned transport enforces the limit while streaming so a
     * large attachment is never buffered in full. */
    maxResponseBytes?: number
    /** Return a streaming body after headers arrive. Used by brokered file
     * downloads so large responses never occupy process memory. Redirects are
     * still handled and re-authorized by this function before it returns. */
    streamResponse?: boolean
  }

  const nonPublic = new BlockList()
  for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    // Azure's platform endpoint, reachable only from inside a virtual machine.
    ["168.63.129.16", 32],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as const) {
    nonPublic.addSubnet(network, prefix, "ipv4")
  }
  for (const [network, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
    ["2001:db8::", 32],
  ] as const) {
    nonPublic.addSubnet(network, prefix, "ipv6")
  }

  type Resolver = (hostname: string) => Promise<readonly string[]>

  export class PolicyError extends Error {
    constructor(message: string) {
      super(message)
      this.name = "NetworkPolicyError"
    }
  }

  async function cancellable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return pending
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort)
        reject(signal.reason)
      }
      signal.addEventListener("abort", abort, { once: true })
      pending.then(
        (value) => {
          signal.removeEventListener("abort", abort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener("abort", abort)
          reject(error)
        },
      )
    })
  }

  export async function cloudflareResolve(
    hostname: string,
    signal?: AbortSignal,
    transport = pinnedFetch,
  ): Promise<string[]> {
    const name = canonicalDomain(hostname)
    const deadline = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])])
    const answers = await Promise.all(
      [1, 28].map(async (type) => {
        const target = new URL("https://cloudflare-dns.com/dns-query")
        target.search = new URLSearchParams({ name, type: String(type) }).toString()
        // Bootstrap over a fixed public address so a TUN resolver cannot replace
        // the resolver itself with a synthetic address. TLS still verifies its hostname.
        const response = await transport(
          target,
          { signal: deadline, headers: { accept: "application/dns-json" } },
          "1.1.1.1",
          64 * 1024,
        )
        if (!response.ok) throw new Error(`Public DNS lookup failed (${response.status})`)
        const answer = z
          .object({
            Status: z.literal(0),
            TC: z.literal(false).optional(),
            Answer: z.array(z.object({ type: z.number().int(), data: z.string() })).default([]),
          })
          .parse(await response.json())
        return answer.Answer.filter((record) => record.type === type).map((record) => {
          if (isIP(record.data) !== (type === 1 ? 4 : 6)) throw new Error("Public DNS returned an invalid address")
          return record.data
        })
      }),
    )
    return [...new Set(answers.flat())]
  }

  async function systemResolve(hostname: string, signal?: AbortSignal): Promise<readonly string[]> {
    const resolver = process.env.OPENSCIENCE_DNS_RESOLVER ?? "system"
    if (resolver === "cloudflare") return cloudflareResolve(hostname, signal)
    if (resolver !== "system") throw new PolicyError("OPENSCIENCE_DNS_RESOLVER must be system or cloudflare")
    return (await lookup(hostname, { all: true, verbatim: true })).map((item) => item.address)
  }

  export function addressPublic(address: string) {
    const family = isIP(address)
    if (!family) return false
    if (family === 4) return !nonPublic.check(address, "ipv4")
    if (nonPublic.check(address, "ipv6")) return false
    // Forms that carry an IPv4 address are judged by it (the shell's
    // privateAddress in web-policy.mjs does the same; a shared vector test
    // keeps them in step).
    const embedded = embeddedV4(address)
    if (embedded === null) return false
    return embedded === undefined || !nonPublic.check(embedded, "ipv4")
  }

  /** The IPv4 address an IPv6 address carries: mapped ::ffff:0:0/96, NAT64
   * 64:ff9b::/96 and 6to4 2002::/16. null for a form never public (the
   * local-use NAT64 prefix 64:ff9b:1::/48, Teredo 2001::/32, site-local
   * fec0::/10); undefined when it carries none. */
  function embeddedV4(address: string): string | null | undefined {
    const groups = ipv6Groups(address)
    if (!groups) return null
    const v4 = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
    const zero = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0)
    if (zero(0, 5) && groups[5] === 0xffff) return v4(groups[6]!, groups[7]!)
    if (groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6)) return v4(groups[6]!, groups[7]!)
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return null
    if (groups[0] === 0x2002) return v4(groups[1]!, groups[2]!)
    if (groups[0] === 0x2001 && groups[1] === 0) return null
    if ((groups[0]! & 0xffc0) === 0xfec0) return null
    return undefined
  }

  /** The eight 16-bit groups of an IPv6 address, or undefined. */
  function ipv6Groups(text: string): number[] | undefined {
    const address = text.replace(/^\[|\]$/g, "").split("%")[0]!
    const tail = address.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
    let head = address
    let extra: number[] = []
    if (tail) {
      if (isIP(tail[2]!) !== 4) return
      const [a, b, c, d] = tail[2]!.split(".").map(Number) as [number, number, number, number]
      head = tail[1]!.endsWith("::") ? tail[1]! : tail[1]!.slice(0, -1)
      extra = [a * 256 + b, c * 256 + d]
    }
    const halves = head.split("::")
    if (halves.length > 2) return
    const groups = (half: string) => (half === "" ? [] : half.split(":"))
    const left = groups(halves[0]!)
    const right = halves.length === 2 ? groups(halves[1]!) : []
    const missing = 8 - extra.length - left.length - right.length
    if (halves.length === 1 ? missing !== 0 : missing < 1) return
    const out: number[] = []
    for (const group of [...left, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...right]) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return
      out.push(parseInt(group, 16))
    }
    return [...out, ...extra]
  }

  /** Whether an address leads to this computer, in any spelling of it. */
  function ownAddresses() {
    const list = new BlockList()
    for (const item of Object.values(os.networkInterfaces()).flatMap((items) => items ?? []))
      list.addAddress(item.address.split("%")[0]!, item.family === "IPv6" ? "ipv6" : "ipv4")
    return (address: string) => {
      if (isIP(address) === 4) return list.check(address, "ipv4")
      const embedded = embeddedV4(address)
      return list.check(address, "ipv6") || (!!embedded && list.check(embedded, "ipv4"))
    }
  }

  async function assertPublicResolution(target: URL, resolveAddresses?: Resolver, signal?: AbortSignal) {
    let addresses: readonly string[]
    try {
      addresses = await (resolveAddresses ? resolveAddresses(target.hostname) : systemResolve(target.hostname, signal))
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof PolicyError) throw error
      throw new Error(`Could not safely resolve ${target.hostname}: ${error}`)
    }
    if (!addresses.length) throw new Error(`Could not safely resolve ${target.hostname}: no addresses returned`)
    const own = ownAddresses()
    const blocked = addresses.find((address) => !addressPublic(address) || own(address))
    if (blocked) {
      const hint = /^198\.(?:18|19)\./.test(blocked)
        ? ". If a TUN proxy supplies synthetic DNS, exclude this host from fake-IP mapping or opt into OPENSCIENCE_DNS_RESOLVER=cloudflare."
        : ""
      throw new PolicyError(`Network access to non-public address ${blocked} for ${target.hostname} is blocked${hint}`)
    }
    return addresses
  }

  /** The addresses of a host, looked up once. Throws when one of them is not
   * public or belongs to this computer. Connect to an address given here, never
   * to the name again: a second look-up can give another answer. */
  export async function resolvePublic(host: string, resolveAddresses?: Resolver): Promise<readonly string[]> {
    return assertPublicResolution(url(`https://${canonicalDomain(host)}`), resolveAddresses)
  }

  function redirected(status: number) {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  }

  function withoutSensitiveHeaders(headers: Headers) {
    for (const name of ["authorization", "cookie", "proxy-authorization", "referer"]) headers.delete(name)
  }

  const originalFetch = globalThis.fetch

  // Export the real socket transport so conformance tests can use loopback
  // fixtures without weakening the public-address policy in fetch().
  export async function pinnedFetch(
    target: URL,
    init: RequestInit,
    address: string,
    maxResponseBytes?: number,
    streamResponse = false,
  ): Promise<Response> {
    const request = new Request(target, init)
    const cancellation = new AbortController()
    const signal = AbortSignal.any([init.signal ?? request.signal, cancellation.signal])
    signal.throwIfAborted()
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
    signal.throwIfAborted()
    const headers = Object.fromEntries(request.headers.entries())
    headers.host = target.host
    headers["accept-encoding"] ??= "gzip, deflate, br"
    if (body && !request.headers.has("content-length")) headers["content-length"] = String(body.byteLength)
    const family = isIP(address)
    if (!family) throw new Error(`Resolver returned an invalid address for ${target.hostname}: ${address}`)

    return new Promise<Response>((resolve, reject) => {
      const state: { body?: Transform; cancelled?: boolean; failed?: boolean } = {}
      const cleanup = () => signal.removeEventListener("abort", abort)
      const fail = (error: Error) => {
        if (state.failed) return
        state.failed = true
        reject(error)
        cancellation.abort(error)
        state.body?.destroy(error)
        req.destroy()
        cleanup()
      }
      const abort = () =>
        fail(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
      const send = target.protocol === "https:" ? httpsRequest : httpRequest
      const req = send(
        target,
        {
          method: request.method,
          signal,
          headers,
          servername: target.hostname,
          lookup: ((_hostname: string, options: { all?: boolean } | number, callback: (...args: unknown[]) => void) => {
            if (typeof options === "object" && options.all) {
              callback(null, [{ address, family }])
              return
            }
            callback(null, address, family)
          }) as never,
        },
        (incoming) => {
          const responseHeaders = new Headers()
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value === undefined) continue
            if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item)
            else responseHeaders.set(name, String(value))
          }
          const size = (receivedBytes?: number, declaredBytes?: number) =>
            new ResponseTooLargeError({
              limitBytes: maxResponseBytes!,
              receivedBytes,
              declaredBytes,
              contentType: responseHeaders.get("content-type") ?? undefined,
              contentDisposition: responseHeaders.get("content-disposition") ?? undefined,
            })
          const declared = Number.parseInt(responseHeaders.get("content-length") ?? "", 10)
          if (maxResponseBytes !== undefined && Number.isFinite(declared) && declared > maxResponseBytes) {
            incoming.destroy()
            fail(size(undefined, declared))
            return
          }
          const status = incoming.statusCode ?? 500
          const empty = request.method === "HEAD" || status === 204 || status === 205 || status === 304
          if (empty) {
            incoming.resume()
            incoming.once("end", cleanup)
            incoming.once("error", fail)
            resolve(new Response(null, { status, statusText: incoming.statusMessage, headers: responseHeaders }))
            return
          }

          const decoders: Transform[] = []
          const encodings = (responseHeaders.get("content-encoding") ?? "")
            .split(",")
            .map((coding) => coding.trim().toLowerCase())
            .filter(Boolean)
          for (const coding of encodings.toReversed()) {
            if (coding === "identity") continue
            const decoder =
              coding === "gzip" || coding === "x-gzip"
                ? createGunzip()
                : coding === "deflate"
                  ? createInflate()
                  : coding === "br"
                    ? createBrotliDecompress()
                    : undefined
            if (!decoder) {
              incoming.destroy()
              fail(new Error(`Unsupported response content encoding: ${coding}`))
              return
            }
            decoders.push(decoder)
          }
          if (decoders.length) {
            responseHeaders.delete("content-encoding")
            responseHeaders.delete("content-length")
          }
          let received = 0
          const bounded = new Transform({
            transform(chunk, _encoding, callback) {
              if (signal.aborted) return callback(signal.reason)
              received += chunk.byteLength
              if (maxResponseBytes !== undefined && received > maxResponseBytes) return callback(size(received))
              callback(null, chunk)
            },
            flush(callback) {
              if (signal.aborted) return callback(signal.reason)
              if (!incoming.complete) return callback(new Error("Response body was interrupted before completion"))
              callback()
            },
          })
          state.body = bounded
          pipeline([incoming, ...decoders, bounded], (error) => {
            cleanup()
            if (error) fail(error)
          })
          const iterator = bounded[Symbol.asyncIterator]()
          // Bun's Node-to-Web adapter can enqueue after cancel. The iterator
          // bridge keeps cancellation and backpressure under one owner.
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const item = await iterator.next().catch((error) => {
                if (!state.cancelled) controller.error(error)
                return undefined
              })
              if (!item || state.cancelled) return
              if (item.done) controller.close()
              else controller.enqueue(item.value)
            },
            async cancel() {
              state.cancelled = true
              cancellation.abort()
              incoming.destroy()
              bounded.destroy()
              req.destroy()
              cleanup()
              await iterator.return?.().catch(() => {})
            },
          })
          const response = new Response(stream, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          })
          if (streamResponse) return resolve(response)
          response
            .arrayBuffer()
            .then((bytes) => {
              signal.throwIfAborted()
              resolve(new Response(bytes, { status, statusText: incoming.statusMessage, headers: responseHeaders }))
            })
            .catch(fail)
        },
      )
      req.once("error", fail)
      if (signal.aborted) abort()
      else signal.addEventListener("abort", abort, { once: true })
      if (body) req.end(body)
      else req.end()
    })
  }

  /** Policy-aware fetch. Every redirect target is re-authorized before the
   * socket is opened; cross-origin redirects cannot carry credentials. */
  export async function fetch(raw: string, init: RequestInit = {}, policy: FetchPolicy = {}): Promise<Response> {
    let target = url(raw)
    let method = (init.method ?? "GET").toUpperCase()
    let body = init.body
    const headers = new Headers(init.headers)
    const maxRedirects = policy.maxRedirects ?? 5

    for (let redirects = 0; ; redirects++) {
      init.signal?.throwIfAborted()
      await policy.gate?.({ host: canonicalDomain(target.hostname), url: target.href })
      if (await isBlocked(target.hostname)) {
        throw new PolicyError(`${canonicalDomain(target.hostname)} is blocked in Customize → Browser`)
      }
      const host = await blocked(target.href)
      if (host) {
        if (!policy.authorize) {
          throw new PolicyError(`Network access to ${host} is not in the configured allow-list`)
        }
        await policy.authorize({ host, url: target.href })
      }
      const addresses = await cancellable(
        assertPublicResolution(target, policy.resolveAddresses, init.signal ?? undefined),
        init.signal ?? undefined,
      )
      const requestInit: RequestInit = {
        ...init,
        method,
        body,
        headers,
        redirect: "manual",
      }
      // Unit suites replace global fetch with deterministic in-memory
      // transports. Production keeps the original function and therefore
      // always takes the address-pinned socket path.
      const transport =
        policy.transport ??
        (globalThis.fetch !== originalFetch
          ? (url: URL, options: RequestInit) => globalThis.fetch(url, options)
          : (url: URL, options: RequestInit, address: string) =>
              pinnedFetch(url, options, address, policy.maxResponseBytes, policy.streamResponse))
      const response = await (async () => {
        for (const [index, address] of addresses.entries()) {
          init.signal?.throwIfAborted()
          try {
            return await transport(target, requestInit, address)
          } catch (error) {
            const code = error && typeof error === "object" && "code" in error ? error.code : undefined
            // A host can resolve to an unreachable IPv6 address before a
            // reachable IPv4 address. Retry only connection failures on reads;
            // never replay a write or retry certificate/policy failures.
            if (
              !["GET", "HEAD"].includes(method) ||
              !["ENETUNREACH", "EHOSTUNREACH", "ECONNREFUSED", "ETIMEDOUT"].includes(String(code)) ||
              index === addresses.length - 1
            )
              throw error
          }
        }
        throw new Error(`No reachable public address for ${target.hostname}`)
      })()
      if (policy.maxResponseBytes !== undefined) {
        const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10)
        if (Number.isFinite(declared) && declared > policy.maxResponseBytes) {
          await response.body?.cancel().catch(() => {})
          throw new ResponseTooLargeError({
            limitBytes: policy.maxResponseBytes,
            declaredBytes: declared,
            contentType: response.headers.get("content-type") ?? undefined,
            contentDisposition: response.headers.get("content-disposition") ?? undefined,
          })
        }
      }
      const location = response.headers.get("location")
      if (!redirected(response.status) || !location) {
        fetchedURL.set(response, target.href)
        return response
      }
      if (redirects >= maxRedirects) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Too many redirects (maximum ${maxRedirects})`)
      }

      const next = url(new URL(location, target).href)
      if (next.origin !== target.origin) withoutSensitiveHeaders(headers)
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET"
        body = undefined
        headers.delete("content-length")
        headers.delete("content-type")
      }
      await response.body?.cancel().catch(() => {})
      target = next
    }
  }
}
