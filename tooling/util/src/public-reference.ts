// Each allowed route identifies one public publication. The saved URL
// contains only that identity and its explicit arXiv version, if supplied.
export function publicReference(input: string): { url: string; publisher: "arXiv" | "PubMed" | "PMC" } | undefined {
  if (!URL.canParse(input)) return
  const url = new URL(input)
  if (url.protocol !== "https:" || url.username || url.password || url.port) return
  if (url.hostname === "arxiv.org") {
    const id = url.pathname.match(
      /^\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v[1-9]\d*)?)(?:\.pdf)?\/?$/i,
    )?.[1]
    if (id) return { url: "https://arxiv.org/abs/" + id, publisher: "arXiv" }
  }
  const pubmed = url.hostname === "pubmed.ncbi.nlm.nih.gov" && url.pathname.match(/^\/([1-9]\d{0,8})\/?$/)
  if (pubmed) return { url: "https://pubmed.ncbi.nlm.nih.gov/" + pubmed[1] + "/", publisher: "PubMed" }
  const pmc = url.hostname === "pmc.ncbi.nlm.nih.gov" && url.pathname.match(/^\/articles\/(PMC[1-9]\d{0,9})\/?$/)
  if (pmc) return { url: "https://pmc.ncbi.nlm.nih.gov/articles/" + pmc[1] + "/", publisher: "PMC" }
}
