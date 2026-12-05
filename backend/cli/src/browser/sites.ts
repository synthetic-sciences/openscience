import { isIP } from "node:net"
import { Network } from "@/settings/network"
import type { BrowserSettings } from "@/settings/browser"

// Which sites the browser treats as approved, blocked or unknown. Every URL is
// reduced to one canonical origin first, so look-alike spellings (userinfo,
// IDN, case, a trailing dot, a default port) match, and are shown, as the
// real host. Pure: the caller supplies the lists.
export namespace Sites {
  /** Domains shared by unrelated parties: never offered "and its subdomains". */
  export const SHARED = [
    "google.com",
    "googleusercontent.com",
    "googleapis.com",
    "gstatic.com",
    "youtube.com",
    "github.com",
    "github.io",
    "githubusercontent.com",
    "gitlab.com",
    "gitlab.io",
    "amazonaws.com",
    "cloudfront.net",
    "azurewebsites.net",
    "windows.net",
    "microsoft.com",
    "microsoftonline.com",
    "live.com",
    "office.com",
    "sharepoint.com",
    "appspot.com",
    "firebaseapp.com",
    "web.app",
    "vercel.app",
    "netlify.app",
    "herokuapp.com",
    "pages.dev",
    "workers.dev",
    "apple.com",
    "icloud.com",
    "dropbox.com",
    "box.com",
    "wordpress.com",
    "blogspot.com",
    "medium.com",
    "substack.com",
    "readthedocs.io",
    "sourceforge.net",
    "archive.org",
    "ngrok.io",
    "ngrok-free.app",
    "zenodo.org",
    "figshare.com",
    "osf.io",
  ]

  /** Public suffixes under which anyone can register: never a subdomain offer. */
  export const SUFFIXES = [
    "edu",
    "gov",
    "ac.uk",
    "co.uk",
    "org.uk",
    "gov.uk",
    "edu.au",
    "com.au",
    "ac.jp",
    "co.jp",
    "edu.cn",
    "com.cn",
    "ac.cn",
    "ac.in",
    "co.in",
    "ac.nz",
    "co.nz",
    "ac.kr",
    "co.kr",
    "edu.sg",
    "com.sg",
    "ac.za",
    "co.za",
    "edu.br",
    "com.br",
  ]

  /** The opt-in "Scholarly publishers and university sign-in" group, matched with subdomains. */
  /**
   * Research sites approved by default, https only (Customize → Browser lists
   * them; the person can remove any, and a removal is kept for good). With
   * subdomains, the entry covers the domain and every host under it.
   */
  export const RESEARCH: { origin: string; subdomains: boolean }[] = [
    { origin: "https://arxiv.org", subdomains: true },
    // NCBI: PubMed, PMC, and www (PMC under /pmc), each exactly.
    { origin: "https://pubmed.ncbi.nlm.nih.gov", subdomains: false },
    { origin: "https://pmc.ncbi.nlm.nih.gov", subdomains: false },
    { origin: "https://www.ncbi.nlm.nih.gov", subdomains: false },
    { origin: "https://biorxiv.org", subdomains: true },
    { origin: "https://medrxiv.org", subdomains: true },
    { origin: "https://doi.org", subdomains: true },
    { origin: "https://semanticscholar.org", subdomains: true },
    { origin: "https://scholar.google.com", subdomains: false },
    // Every language's wikipedia.
    { origin: "https://wikipedia.org", subdomains: true },
    { origin: "https://github.com", subdomains: false },
  ]

  export const SCHOLARLY = [
    "sciencedirect.com",
    "sciencedirectassets.com",
    "elsevier.com",
    "cell.com",
    "thelancet.com",
    "springer.com",
    "springernature.com",
    "nature.com",
    "biomedcentral.com",
    "wiley.com",
    "tandfonline.com",
    "sagepub.com",
    "academic.oup.com",
    "cambridge.org",
    "ieeexplore.ieee.org",
    "dl.acm.org",
    "pubs.acs.org",
    "pubs.rsc.org",
    "iopscience.iop.org",
    "journals.aps.org",
    "science.org",
    "pnas.org",
    "jstor.org",
    "annualreviews.org",
    "karger.com",
    "thieme-connect.com",
    "degruyter.com",
    "emerald.com",
    "bmj.com",
    "nejm.org",
    "jamanetwork.com",
    "seamlessaccess.org",
    "openathens.net",
    "idm.oclc.org",
  ]

  /** `origins`: exact `scheme://host[:port]` approvals. `domains`: "and its
   * subdomains" approvals, each the origin of the approved domain; a host
   * equal to or under it matches on the same scheme and port. `blocked`:
   * exact hosts. */
  export type Lists = { origins: string[]; domains: string[]; blocked: string[] }

  /** Lower case, punycode, one trailing dot dropped. */
  function host(value: string): string {
    const parsed = URL.parse(`http://${value}`)
    const name = parsed?.hostname ?? value.toLowerCase()
    return name.endsWith(".") ? name.slice(0, -1) : name
  }

  function http(url: string): URL {
    const parsed = URL.parse(url)
    if (!parsed) throw new Error(`Not a URL: ${url}`)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`Not an http(s) URL: ${url}`)
    const name = parsed.hostname.endsWith(".") ? parsed.hostname.slice(0, -1) : parsed.hostname
    if (!name || name.endsWith(".")) throw new Error(`Not a valid host: ${url}`)
    parsed.hostname = name
    return parsed
  }

  /** The address the desktop browser loads for `url`: an http address on the
   * default port of a named host goes to https first (its HTTPS-Upgrades, see
   * web-policy.mjs createUpgrades); any other is itself. Not for a site whose
   * https failed: that one is asked about over http. */
  export function upgraded(url: string): string {
    const parsed = URL.parse(url)
    if (!parsed || parsed.protocol !== "http:" || parsed.port !== "") return url
    const host = parsed.hostname
    if (!host || host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return url
    parsed.protocol = "https:"
    return parsed.href
  }

  /** The canonical `scheme://host[:port]` of a URL: userinfo ignored, host in
   * lower-case punycode with any trailing dot dropped, default port dropped.
   * Throws on garbage and on any scheme but http(s). */
  export function origin(url: string): string {
    return http(url).origin
  }

  /** The canonical origin of an entry the person stores (an approved site or
   * a link site). Stricter than origin(): the value must be an origin (no
   * userinfo, path, query or fragment) on a public DNS name, never an IP
   * literal or a local, loopback, private or link-local host. */
  export function storable(value: string): string {
    const parsed = http(value)
    if (parsed.username || parsed.password) throw new Error("A site must not carry credentials")
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new Error("A site is a scheme, host and port, without a path, query or fragment")
    }
    // canonicalDomain refuses IP literals (so loopback, private and link-local
    // addresses), localhost, *.localhost, *.local and single-label names.
    Network.canonicalDomain(parsed.hostname.replace(/^\[|\]$/g, ""))
    return parsed.origin
  }

  function under(name: string, domain: string) {
    return name === domain || name.endsWith(`.${domain}`)
  }

  // A two-label second level such as ac.at or com.mx works as a public suffix
  // even when SUFFIXES does not list it.
  const SECOND_LEVEL = new Set(["ac", "edu", "gov", "co", "com", "org", "net"])

  function suffix(name: string) {
    if (SUFFIXES.includes(name)) return true
    const labels = name.split(".")
    return labels.length === 2 && SECOND_LEVEL.has(labels[0]) && /^[a-z]{2}$/.test(labels[1])
  }

  // <one label>.edu, <one label>.ac.<cc>, <one label>.edu.<cc>: a whole university.
  function university(name: string) {
    const labels = name.split(".")
    if (labels.length === 2) return labels[1] === "edu"
    return labels.length === 3 && (labels[1] === "ac" || labels[1] === "edu") && /^[a-z]{2}$/.test(labels[2])
  }

  /** Whether "and its subdomains" may be approved on this domain. */
  function offerable(name: string) {
    if (isIP(name) || name.split(".").length < 2) return false
    if (SHARED.some((domain) => under(name, domain))) return false
    return !suffix(name) && !university(name)
  }

  /**
   * The registrable site of a host (its eTLD+1, as far as SUFFIXES and the
   * two-label second levels tell): login.example.co.uk and www.example.co.uk
   * are both example.co.uk. An IP literal or a single label is itself. The
   * shell's registrableDomain (web-policy.mjs) is the same rule; shared
   * vectors keep them in step.
   */
  export function registrable(input: string): string {
    const name = host(input)
    if (isIP(name.replace(/^\[|\]$/g, ""))) return name
    const labels = name.split(".")
    for (let n = 2; n <= labels.length; n++) {
      const candidate = labels.slice(-n).join(".")
      if (!suffix(candidate)) return candidate
    }
    return name
  }

  /** The parent domain to offer as "and its subdomains" for a host, if any. */
  export function subdomainOffer(input: string): string | undefined {
    const name = host(input)
    if (isIP(name.replace(/^\[|\]$/g, ""))) return undefined
    const parent = name.split(".").slice(1).join(".")
    return offerable(parent) ? parent : undefined
  }

  /** Whether a URL is approved, blocked or unknown to these lists. A block is
   * for the exact host and wins; an approval is an exact origin, or a host
   * equal to or under an approved domain on that domain's scheme and port. */
  export function matches(url: string, lists: Lists): "approved" | "blocked" | "unknown" {
    const parsed = (() => {
      try {
        return http(url)
      } catch {
        return undefined
      }
    })()
    if (!parsed) return "unknown"
    const name = parsed.hostname
    if (lists.blocked.some((entry) => host(entry) === name)) return "blocked"
    if (lists.origins.includes(parsed.origin)) return "approved"
    const approved = lists.domains.some((domain) => {
      const grant = URL.parse(domain)
      if (!grant || grant.protocol !== parsed.protocol || grant.port !== parsed.port) return false
      return under(name, host(grant.hostname))
    })
    if (approved) return "approved"
    return "unknown"
  }

  /** The lists a browser setting state approves. A subdomain entry the
   * prompt would never offer (a shared domain, a suffix, a whole university)
   * is ignored: the settings file and its PUT route are other ways in. */
  export function fromSettings(
    state: Omit<BrowserSettings.State, "researchRemoved" | "noticeDismissed"> & { researchRemoved?: string[] },
    blocked: string[],
  ): Lists {
    const research = RESEARCH.filter((site) => !(state.researchRemoved ?? []).includes(site.origin))
    const domains = state.sites
      .filter((site) => site.subdomains && offerable(new URL(site.origin).hostname))
      .map((site) => site.origin)
    domains.push(...research.filter((site) => site.subdomains).map((site) => site.origin))
    return {
      origins: [
        ...state.sites.filter((site) => !site.subdomains).map((site) => site.origin),
        ...research.filter((site) => !site.subdomains).map((site) => site.origin),
      ],
      domains: state.scholarly ? [...domains, ...SCHOLARLY.map((domain) => `https://${domain}`)] : domains,
      blocked,
    }
  }

  // `as`, `rart` and `dsh`: the one-time session values of Google's sign-in pages.
  const SECRET =
    /^(?:code|state|nonce|ticket|token|.*_token|session.*|sid|sig|signature|auth.*|key|api_?key|secret|password|samlrequest|samlresponse|relaystate|x-amz-(?:signature|credential|security-token)|as|rart|dsh)$/i

  // Matched by auth.* but needed to cite the page.
  const CITATION = /^authors?$/i

  /** The URL as recorded in evidence: no credentials, no secret-looking query
   * parameters, no fragment. Other parameters keep their original encoding. */
  export function evidenceURL(url: string): string {
    const parsed = new URL(url)
    parsed.username = ""
    parsed.password = ""
    parsed.hash = ""
    const kept = parsed.search
      .slice(1)
      .split("&")
      .filter((part) => {
        if (!part) return false
        const name = part.split("=")[0].replace(/\+/g, " ")
        const decoded = (() => {
          try {
            return decodeURIComponent(name)
          } catch {
            return name
          }
        })()
        return CITATION.test(decoded) || !SECRET.test(decoded)
      })
    parsed.search = kept.length ? `?${kept.join("&")}` : ""
    return parsed.href
  }
}
