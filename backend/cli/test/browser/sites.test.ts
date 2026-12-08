import { expect, test } from "bun:test"
import { Sites } from "../../src/browser/sites"
import vectors from "./fixture/site-match.json"

type Vector = {
  name: string
  url: string
  origin?: string
  lists: Sites.Lists
  expect: ReturnType<typeof Sites.matches>
}

const rows: [string, Vector][] = (vectors as Vector[]).map((vector) => [vector.name, vector])

test.each(rows)("origin and match vectors: %s", (_, vector) => {
  if (vector.origin) expect(Sites.origin(vector.url)).toBe(vector.origin)
  expect(Sites.matches(vector.url, vector.lists)).toBe(vector.expect)
})

test("origin refuses non-http(s) schemes and garbage", () => {
  for (const value of ["file:///etc/passwd", "javascript:alert(1)", "ftp://example.com", "not a url", "https://./"]) {
    expect(() => Sites.origin(value), value).toThrow()
  }
})

test("a stored origin is canonicalised: case, trailing dot, default port, Unicode", () => {
  expect(Sites.storable("https://EXAMPLE.com.:443")).toBe("https://example.com")
  expect(Sites.storable("https://bücher.example")).toBe("https://xn--bcher-kva.example")
  expect(Sites.storable("https://journal.example:8443/")).toBe("https://journal.example:8443")
})

test("a stored origin refuses userinfo, paths, local, private, link-local and IP-literal hosts", () => {
  for (const value of [
    "https://accounts.google.com@evil.com",
    "https://user:pass@example.com",
    "https://example.com/path",
    "https://example.com?q=1",
    "https://example.com#f",
    "http://127.0.0.1",
    "http://localhost:3000",
    "http://app.localhost",
    "http://printer.local",
    "https://[::1]",
    "https://[fe80::1]",
    "http://10.0.0.1",
    "http://172.16.4.2",
    "http://192.168.1.1",
    "http://169.254.169.254",
    "https://93.184.216.34",
    "https://intranet",
    "file:///etc",
  ]) {
    expect(() => Sites.storable(value), value).toThrow()
  }
})

test("subdomain offers: proxy yes, shared and bare university domains no", () => {
  expect(Sites.subdomainOffer("www-nature-com.ezproxy.uni.edu")).toBe("ezproxy.uni.edu")
  expect(Sites.subdomainOffer("WWW-Nature-Com.EZproxy.uni.edu.")).toBe("ezproxy.uni.edu")
  expect(Sites.subdomainOffer("idp.login.example.org")).toBe("login.example.org")
  expect(Sites.subdomainOffer("accounts.google.com")).toBeUndefined()
  expect(Sites.subdomainOffer("user.github.io")).toBeUndefined()
  expect(Sites.subdomainOffer("a.b.github.io")).toBeUndefined()
  expect(Sites.subdomainOffer("bucket.s3.amazonaws.com")).toBeUndefined()
  expect(Sites.subdomainOffer("www.uni.edu")).toBeUndefined()
  expect(Sites.subdomainOffer("login.ox.ac.uk")).toBeUndefined()
  expect(Sites.subdomainOffer("login.usp.edu.br")).toBeUndefined()
  expect(Sites.subdomainOffer("www.bbc.co.uk")).toBe("bbc.co.uk")
  expect(Sites.subdomainOffer("shop.co.uk")).toBeUndefined()
  expect(Sites.subdomainOffer("www.uni.ac.at")).toBeUndefined()
  // A country's academic or commercial second level is a suffix even when it is not listed.
  expect(Sites.subdomainOffer("tuwien.ac.at")).toBeUndefined()
  expect(Sites.subdomainOffer("example.com")).toBeUndefined()
  expect(Sites.subdomainOffer("1.2.3.4")).toBeUndefined()
})

test("evidenceURL drops secret-looking parameters and the fragment", () => {
  expect(Sites.evidenceURL("https://a.org/cb?code=1&id=7&access_token=x&SAMLResponse=y#f")).toBe(
    "https://a.org/cb?id=7",
  )
  expect(
    Sites.evidenceURL(
      "https://a.org/p?state=s&nonce=n&ticket=t&sessionid=1&sid=2&sig=3&Signature=4&authuser=0&key=k&api_key=a&apikey=b&secret=c&password=d&RelayState=r&SAMLRequest=q&X-Amz-Signature=z&X-Amz-Credential=y&X-Amz-Security-Token=w&doi=10.1%2Fx&page=2",
    ),
  ).toBe("https://a.org/p?doi=10.1%2Fx&page=2")
  expect(Sites.evidenceURL("https://user:pw@a.org/x?token=1")).toBe("https://a.org/x")
  // Google sign-in's one-time session values.
  expect(
    Sites.evidenceURL("https://accounts.google.com/v3/signin/identifier?as=S1&rart=R2&dsh=D3&flowName=GlifWebSignIn"),
  ).toBe("https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn")
  expect(Sites.evidenceURL("https://a.org/x?keyword=cells")).toBe("https://a.org/x?keyword=cells")
  // Citation URLs keep their authors.
  expect(Sites.evidenceURL("https://a.org/s?author=Curie&authors=Curie%2CPierre&auth=1")).toBe(
    "https://a.org/s?author=Curie&authors=Curie%2CPierre",
  )
  // Every repeat of a secret name goes, whatever its case.
  expect(Sites.evidenceURL("https://a.org/x?token=1&id=2&TOKEN=2&Token=3")).toBe("https://a.org/x?id=2")
  // Names are compared decoded.
  expect(Sites.evidenceURL("https://a.org/x?%74oken=1&access%5Ftoken=2&%61uthor=Curie")).toBe(
    "https://a.org/x?%61uthor=Curie",
  )
  // A + in a name is a space, as a form submits it.
  expect(Sites.evidenceURL("https://a.org/x?session+id=1&page+no=2")).toBe("https://a.org/x?page+no=2")
})

// The person's own entries, with every built-in research site removed.
const NO_RESEARCH = Sites.RESEARCH.map((site) => site.origin)

test("fromSettings maps a subdomains entry to a domain and a plain entry to an origin", () => {
  const state = {
    web: true,
    visuals: true,
    scholarly: false,
    linkSites: [],
    researchRemoved: NO_RESEARCH,
    sites: [
      { origin: "https://login.uni.edu", subdomains: false },
      { origin: "https://ezproxy.uni.edu", subdomains: true },
    ],
  }
  expect(Sites.fromSettings(state, ["bad.example"])).toEqual({
    origins: ["https://login.uni.edu"],
    domains: ["https://ezproxy.uni.edu"],
    blocked: ["bad.example"],
  })
  const scholarly = Sites.fromSettings({ ...state, scholarly: true }, [])
  expect(scholarly.domains).toEqual([
    "https://ezproxy.uni.edu",
    ...Sites.SCHOLARLY.map((domain) => `https://${domain}`),
  ])
  expect(Sites.matches("https://www.nature.com/articles/x", scholarly)).toBe("approved")
  expect(Sites.matches("http://www.nature.com/articles/x", scholarly)).toBe("unknown")
  expect(Sites.matches("https://www.nature.com/articles/x", Sites.fromSettings(state, []))).toBe("unknown")
})

test("fromSettings ignores a subdomains entry on a shared domain, a suffix or a bare university domain", () => {
  const lists = Sites.fromSettings(
    {
      web: true,
      visuals: true,
      scholarly: false,
      linkSites: [],
      researchRemoved: NO_RESEARCH,
      sites: [
        { origin: "https://google.com", subdomains: true },
        { origin: "https://user.github.io", subdomains: true },
        { origin: "https://ac.uk", subdomains: true },
        { origin: "https://co.uk", subdomains: true },
        { origin: "https://uni.edu", subdomains: true },
        { origin: "https://ox.ac.uk", subdomains: true },
        { origin: "https://ezproxy.uni.edu", subdomains: true },
      ],
    },
    [],
  )
  expect(lists).toEqual({ origins: [], domains: ["https://ezproxy.uni.edu"], blocked: [] })
  expect(Sites.matches("https://docs.google.com/", lists)).toBe("unknown")
  expect(Sites.matches("https://www.cs.ox.ac.uk/", lists)).toBe("unknown")
})

test("the research sites are approved by default, https only, until the person removes one", () => {
  const state = { web: true, visuals: true, scholarly: false, linkSites: [], sites: [], researchRemoved: [] }
  const lists = Sites.fromSettings(state, [])
  for (const url of [
    "https://arxiv.org/abs/1706.03762",
    "https://pubmed.ncbi.nlm.nih.gov/1234/",
    "https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1/",
    "https://pmc.ncbi.nlm.nih.gov/articles/PMC1/",
    "https://www.biorxiv.org/content/1",
    "https://www.medrxiv.org/content/1",
    "https://doi.org/10.1000/1",
    "https://www.semanticscholar.org/paper/1",
    "https://scholar.google.com/scholar?q=x",
    "https://en.wikipedia.org/wiki/Protein",
    "https://de.wikipedia.org/wiki/Protein",
    "https://github.com/owner/repo",
  ])
    expect([url, Sites.matches(url, lists)]).toEqual([url, "approved"])
  for (const url of [
    "http://arxiv.org/abs/1",
    "http://en.wikipedia.org/wiki/x",
    "https://www.google.com/search?q=x",
    "https://gist.github.com/x",
    "https://evil-arxiv.org/",
    "https://nih.gov/",
    // NCBI: PubMed, PMC and www only.
    "https://account.ncbi.nlm.nih.gov/",
    "https://ncbi.nlm.nih.gov/",
  ])
    expect([url, Sites.matches(url, lists)]).toEqual([url, "unknown"])
  // Removed entries stay removed.
  const removed = Sites.fromSettings({ ...state, researchRemoved: ["https://github.com", "https://wikipedia.org"] }, [])
  expect(Sites.matches("https://github.com/owner/repo", removed)).toBe("unknown")
  expect(Sites.matches("https://en.wikipedia.org/wiki/x", removed)).toBe("unknown")
  expect(Sites.matches("https://arxiv.org/abs/1", removed)).toBe("approved")
  expect(Sites.RESEARCH.map((site) => site.origin)).toEqual([
    "https://arxiv.org",
    "https://pubmed.ncbi.nlm.nih.gov",
    "https://pmc.ncbi.nlm.nih.gov",
    "https://www.ncbi.nlm.nih.gov",
    "https://biorxiv.org",
    "https://medrxiv.org",
    "https://doi.org",
    "https://semanticscholar.org",
    "https://scholar.google.com",
    "https://wikipedia.org",
    "https://github.com",
  ])
})
