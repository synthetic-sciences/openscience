import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { LiteratureTool } from "../../src/tool/literature"
import { Literature } from "../../src/research/literature"
import { Instance } from "../../src/project/instance"
import { ProjectRoutes } from "../../src/server/routes/project"
import { SessionFilesystem } from "../../src/session/filesystem"
import { clearCache, resetRateLimits } from "../../src/science/connectors/http"
import { RunPaths } from "../../src/sandbox/run-paths"
import { executionSession, tmpdir } from "../fixture/fixture"
import { tinyPDF } from "./fixtures/tiny-pdf"

const ctx = (sessionID: string) => ({
  sessionID,
  messageID: "",
  callID: "",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
})

const realFetch = globalThis.fetch
let dir = ""

function route(handler: (url: string) => Response) {
  globalThis.fetch = (async (url: string) => handler(String(url))) as unknown as typeof fetch
}

beforeEach(async () => {
  clearCache()
  resetRateLimits()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "literature-"))
})

afterEach(async () => {
  RunPaths.reset()
  globalThis.fetch = realFetch
  await fs.rm(dir, { recursive: true, force: true })
})

type Args = Parameters<Awaited<ReturnType<typeof LiteratureTool.init>>["execute"]>[0]

async function run(args: Args, session?: string) {
  return Instance.provide({
    directory: dir,
    fn: async () => {
      const id = session ?? (await executionSession()).id
      const tool = await LiteratureTool.init()
      return { result: await tool.execute(args, ctx(id)), sessionID: id }
    },
  })
}

const OPENALEX = JSON.stringify({
  results: [
    {
      id: "https://openalex.org/W1",
      doi: "https://doi.org/10.1000/journal.2024.1",
      display_name: "Sparse Attention for Long Documents",
      publication_year: 2024,
      cited_by_count: 12,
      authorships: [{ author: { display_name: "Ada Lovelace" } }, { author: { display_name: "Alan Turing" } }],
      primary_location: {
        source: { display_name: "NeurIPS" },
        landing_page_url: "https://doi.org/10.1000/journal.2024.1",
      },
      best_oa_location: { pdf_url: "https://proceedings.example.org/sparse.pdf" },
      abstract_inverted_index: { Sparse: [0], attention: [1], scales: [2] },
    },
  ],
})

const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>`

describe("literature search", () => {
  test("renders citable candidates and the per-source report", async () => {
    route((url) => (url.includes("export.arxiv.org") ? new Response(EMPTY_FEED) : new Response(OPENALEX)))
    const { result } = await run({ action: "search", query: "sparse attention" })
    expect(result.metadata.count).toBe(1)
    expect(result.output).toContain(
      "**Sparse Attention for Long Documents** (2024) — Lovelace, Turing — NeurIPS — cited 12",
    )
    expect(result.output).toContain("doi:10.1000/journal.2024.1")
    expect(result.output).toContain("full text: open")
    expect(result.output).toContain("openalex: 1 · arxiv: 0")
  })

  test("every source down is an explicit unavailable result, not an empty search", async () => {
    route(() => new Response("Rate exceeded", { status: 429 }))
    const { result } = await run({ action: "search", query: "anything" })
    expect(result.metadata.error).toBe("sources_unavailable")
    expect(result.title).toBe("Literature search unavailable")
    expect(result.output).toContain("openalex: rate limited (HTTP 429")
  })

  test("search without a query is rejected", async () => {
    await expect(run({ action: "search" })).rejects.toThrow(/search needs a query/)
  })
})

describe("literature read", () => {
  test("a local PDF is extracted once and served from the cache afterwards", async () => {
    if (!(await Literature.extractor())) return
    const pdf = path.join(dir, "two-pages.pdf")
    await Bun.write(pdf, tinyPDF(["Hello from page one", "Results appear on page two"]))
    const first = await run({ action: "read", ref: pdf })
    expect(first.result.metadata.pages).toBe(2)
    expect(first.result.metadata.cached).toBe(false)
    expect(first.result.output).toContain("[p.1]")
    expect(first.result.output).toContain("Hello from page one")
    expect(first.result.output).toContain("[p.2]")
    const second = await run({ action: "read", ref: pdf, query: "page two" }, first.sessionID)
    expect(second.result.metadata.cached).toBe(true)
    expect(second.result.output).toContain("Showing: 1 passage(s)")
    expect(second.result.output).toContain("[p.2]")
    expect(second.result.output).not.toContain("Hello from page one")
    const workspace = await Instance.provide({
      directory: dir,
      fn: () => SessionFilesystem.workspace(first.sessionID),
    })
    const text = await fs.readFile(
      path.join(workspace, "papers", `${first.result.metadata.text}`.split("/").pop()!),
      "utf8",
    )
    expect(text.split("\f")).toHaveLength(2)
  })

  test.skipIf(process.platform === "win32")("a planted link in the paper cache is not followed", async () => {
    const pdf = path.join(dir, "paper.pdf")
    await Bun.write(pdf, tinyPDF(["Hello from page one"]))
    const first = await run({ action: "read", ref: pdf })
    const text = String(first.result.metadata.text)
    const secret = path.join(dir, "secret.txt")
    await Bun.write(secret, "private words")
    await fs.rm(text)
    await fs.symlink(secret, text)
    for (const refresh of [false, true]) {
      const outcome = await run({ action: "read", ref: pdf, refresh }, first.sessionID).then(
        (value) => value.result.output,
        (error) => String(error),
      )
      expect(outcome).not.toContain("private words")
    }
    expect(await Bun.file(secret).text()).toBe("private words")
  })

  test("a DOI without an open copy is reported as abstract only", async () => {
    route(
      () =>
        new Response(
          JSON.stringify({
            id: "https://openalex.org/W3",
            doi: "https://doi.org/10.1000/closed.1",
            display_name: "A Closed Access Paper",
            publication_year: 2023,
            authorships: [{ author: { display_name: "Grace Hopper" } }],
            primary_location: {
              source: { display_name: "Nature" },
              landing_page_url: "https://doi.org/10.1000/closed.1",
            },
            abstract_inverted_index: { Closed: [0], but: [1], summarized: [2] },
          }),
        ),
    )
    const { result } = await run({ action: "read", ref: "https://doi.org/10.1000/closed.1" })
    expect(result.metadata.status).toBe("abstract-only")
    expect(result.output).toContain("**A Closed Access Paper** — Hopper — (2023)")
    expect(result.output).toContain("Status: abstract only")
    expect(result.output).toContain("Closed but summarized")
  })

  const GATED = JSON.stringify({
    id: "https://openalex.org/W4",
    doi: "https://doi.org/10.1000/gated.1",
    display_name: "An Open Paper Behind a Bot Wall",
    publication_year: 2022,
    authorships: [{ author: { display_name: "Rosalind Franklin" } }],
    primary_location: {
      source: { display_name: "Journal" },
      landing_page_url: "https://doi.org/10.1000/gated.1",
      pdf_url: "https://example.com/gated.pdf",
    },
    best_oa_location: { pdf_url: "https://example.com/gated.pdf" },
    locations: [{ pdf_url: "https://example.org/gated.pdf" }],
    abstract_inverted_index: { Open: [0], in: [1], principle: [2] },
  })

  test("a refused open copy falls back to the next location before the abstract", async () => {
    if (!(await Literature.extractor())) return
    const hits: string[] = []
    route((url) => {
      if (url.includes("openalex.org")) return new Response(GATED)
      hits.push(url)
      if (url.startsWith("https://example.com")) return new Response("forbidden", { status: 403 })
      return new Response(new Blob([tinyPDF(["Text from the repository copy"]) as BlobPart]), {
        headers: { "content-type": "application/pdf" },
      })
    })
    const { result } = await run({ action: "read", ref: "10.1000/gated.1" })
    expect(result.metadata.status).not.toBe("abstract-only")
    expect(result.output).toContain("Text from the repository copy")
    expect(hits.some((url) => url.startsWith("https://example.com"))).toBe(true)
    expect(hits.some((url) => url.startsWith("https://example.org"))).toBe(true)
  })

  test("every open copy refusing the download is abstract only with the refusals named, not an error", async () => {
    route((url) => {
      if (url.includes("openalex.org")) return new Response(GATED)
      return new Response("forbidden", { status: 403 })
    })
    const { result } = await run({ action: "read", ref: "10.1000/gated.1" })
    expect(result.metadata.status).toBe("abstract-only")
    expect(result.metadata.refused).toHaveLength(2)
    expect(result.output).toContain("could not be downloaded")
    expect(result.output).toContain("example.com: Request failed with status code: 403")
    expect(result.output).toContain("Open in principle")
    expect(result.output).toContain("do not retry this download")
  })

  test("the paper cache follows the paths of the run", async () => {
    await fs.mkdir(path.join(dir, "data"))
    await fs.mkdir(path.join(dir, "private"))
    await Bun.write(path.join(dir, "private", "notes.txt"), "the hidden answer")
    route((url) =>
      url.includes("openalex.org")
        ? new Response(GATED)
        : new Response("<html><body><p>Page text</p></body></html>", { headers: { "content-type": "text/html" } }),
    )
    const first = await run({ action: "read", ref: "10.1000/gated.1" })
    expect(first.result.metadata.status).toBe("webpage")
    const workspace = await Instance.provide({
      directory: dir,
      fn: () => SessionFilesystem.workspace(first.sessionID),
    })
    const papers = path.join(workspace, "papers")
    const text = (await fs.readdir(papers)).find((name) => name.endsWith(".txt"))!
    RunPaths.set({ read: ["data"], hide: ["private"] }, dir)

    await fs.rm(path.join(papers, text))
    await fs.symlink(path.join(dir, "private", "notes.txt"), path.join(papers, text))
    const again = () => run({ action: "read", ref: "10.1000/gated.1" }, first.sessionID)
    await expect(again()).rejects.toThrow("is hidden in this run")
    await fs.rm(papers, { recursive: true })
    await fs.symlink(path.join(dir, "data"), papers)
    await expect(again()).rejects.toThrow("is read-only in this run")
    expect(await fs.readdir(path.join(dir, "data"))).toEqual([])
  })

  test("reopens a cited edition after a project restart and explains source changes and loss", async () => {
    let version = "initial"
    route((url) => {
      if (url.includes("openalex.org")) return new Response(GATED)
      if (!version) return new Response("refused", { status: 403 })
      return new Response(new Blob([tinyPDF(["Preface", "A result from the " + version + " edition"]) as BlobPart]), {
        headers: { "content-type": "application/pdf" },
      })
    })
    const read = () => run({ action: "read", ref: "10.1000/gated.1", query: "A result" })
    const original = await read()
    const id = original.result.output.match(/\[p\.2\]\(#paper-([a-f0-9]{64})\)/)?.[1]
    expect(id).toBeDefined()
    const paper = String(original.result.metadata.paperID)
    await run({ action: "note", paper_id: paper, note: "Compare the subgroup estimates." }, original.sessionID)
    await Instance.provide({ directory: dir, fn: () => Instance.dispose() })
    const endpoint = "/current/papers/citations/" + id
    const inspect = (directory = dir, route = endpoint) =>
      Instance.provide({ directory, fn: () => ProjectRoutes().request(route) })
    expect(await (await inspect()).json()).toMatchObject({
      paper: { id: paper, notes: ["Compare the subgroup estimates."] },
      page: 2,
      scope: "pdf",
      pdfSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      status: "observed",
      excerpt: "A result from the initial edition",
    })
    version = "revised"
    const second = await read()
    expect(second.result.metadata.paperID).toBe(paper)
    expect(second.result.output).not.toContain(id!)
    expect(await (await inspect()).json()).toMatchObject({
      status: "changed",
      excerpt: "A result from the initial edition",
    })
    const cached = await run({ action: "read", ref: "10.1000/gated.1", query: "A result" }, original.sessionID)
    expect(cached.result.output).toContain(id!)
    expect(await (await inspect()).json()).toMatchObject({ status: "changed" })
    version = ""
    const fallback = await read()
    expect(fallback.result.metadata.status).toBe("abstract-only")
    const abstract = fallback.result.metadata.citation
    expect(await (await inspect(dir, "/current/papers/citations/" + abstract)).json()).toMatchObject({
      scope: "abstract",
      page: null,
      excerpt: "Open in principle",
    })
    expect(await (await inspect()).json()).toMatchObject({
      status: "unavailable",
      excerpt: "A result from the initial edition",
    })
    await using other = await tmpdir({ git: true })
    expect((await inspect(other.path)).status).toBe(404)
  })

  test("joins DOI and arXiv discoveries across sessions and retains the project's paper note", async () => {
    route((url) => (url.includes("export.arxiv.org") ? new Response(EMPTY_FEED) : new Response(OPENALEX)))
    const first = await run({ action: "search", query: "10.1000/journal.2024.1", sources: ["openalex"] })
    const id = (first.result.metadata.candidates as { paperID: string }[])[0].paperID
    await run({ action: "note", paper_id: id, note: "Use the preregistered outcome." }, first.sessionID)
    route(
      () =>
        new Response(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2401.00002v3</id>
      <title>Sparse Attention for Long Documents</title><author><name>Ada Lovelace</name></author>
      <published>2024-01-01T00:00:00Z</published><summary>Summary.</summary></entry></feed>`),
    )
    const other = await run({ action: "search", query: "2401.00002", sources: ["arxiv"] })
    expect(other.sessionID).not.toBe(first.sessionID)
    expect((other.result.metadata.candidates as { paperID: string }[])[0].paperID).toBe(id)
    const details = await run({ action: "paper", paper_id: id }, other.sessionID)
    expect(details.result.metadata.paper).toMatchObject({
      identifiers: ["arxiv:2401.00002", "doi:10.1000/journal.2024.1"],
      sources: ["arxiv", "openalex"],
      notes: ["Use the preregistered outcome."],
    })
  })

  test("an unrecognized reference explains the accepted forms", async () => {
    await expect(run({ action: "read", ref: "nope" })).rejects.toThrow(/DOI.*arXiv id.*URL.*local PDF path/)
  })
})
