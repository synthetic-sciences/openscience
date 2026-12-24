import path from "path"
import fs from "node:fs/promises"
import z from "zod"
import { Papers } from "@/research/papers"
import { Literature } from "@/research/literature"
import { Global } from "@/global"
import { HostPath } from "@/sandbox/host-path"
import { RunPaths } from "@/sandbox/run-paths"
import { SessionFilesystem } from "@/session/filesystem"
import { Tool } from "./tool"
import { WebFetchTool } from "./webfetch"
import DESCRIPTION from "./literature.txt"

const PAGE_SEPARATOR = "\f"
const ABSTRACT_ONLY_CHARS_PER_PAGE = 300
// Enough for an abstract, introduction and method overview in one reading;
// `pages` and `query` address the rest without a second download.
const MAX_CHARS = 12_000

function authorLine(authors: string[] | undefined) {
  if (!authors?.length) return undefined
  const surnames = authors.map((name) => name.split(",")[0].trim().split(/\s+/).pop() ?? name)
  return surnames.length > 3 ? `${surnames.slice(0, 3).join(", ")}, et al.` : surnames.join(", ")
}

function clip(text: string | undefined, max: number) {
  if (!text) return undefined
  const clean = text.replace(/\s+/g, " ").trim()
  const budget = Math.max(1, Math.trunc(max))
  return clean.length > budget ? `${clean.slice(0, budget - 1).trimEnd()}…` : clean
}

/** One candidate as a compact, citable block. */
function renderCandidate(candidate: Literature.Candidate, index: number) {
  const ids = [
    candidate.doi ? `doi:${candidate.doi}` : undefined,
    candidate.arxiv ? `arXiv:${candidate.arxiv}` : undefined,
  ].filter(Boolean)
  const head = [
    `${index + 1}. **${clip(candidate.title, 200)}**${candidate.year ? ` (${candidate.year})` : ""}`,
    authorLine(candidate.authors),
    candidate.venue,
    candidate.citedBy !== undefined ? `cited ${candidate.citedBy}` : undefined,
  ]
    .filter(Boolean)
    .join(" — ")
  const line = [
    ids.length ? ids.join(" · ") : undefined,
    candidate.pdf ? "full text: open" : "full text: not open",
    `via ${candidate.sources.join(", ")}`,
    candidate.url,
  ]
    .filter(Boolean)
    .join(" · ")
  const abstract = clip(candidate.abstract, 420)
  return [head, `   ${line}`, abstract ? `   ${abstract}` : undefined].filter(Boolean).join("\n")
}

interface Cached {
  pages: string[]
  pdf?: string
  pdfSha256?: string
  text: string
  kind: "pdf" | "webpage" | "local"
}

async function readCache(dir: string, key: string): Promise<Cached | undefined> {
  const text = path.join(dir, `${key}.txt`)
  // A cache that leads to a refused file is an error, not an empty cache.
  await HostPath.allow(path.join(dir, `${key}.json`), "read")
  await HostPath.allow(text, "read")
  const body = await HostPath.text(text).catch(() => undefined)
  if (body === undefined) return undefined
  const info = (await HostPath.text(path.join(dir, `${key}.json`))
    .then((value) => JSON.parse(value))
    .catch(() => ({}))) as Partial<Cached>
  return { pages: body.split(PAGE_SEPARATOR), pdf: info.pdf, pdfSha256: info.pdfSha256, text, kind: info.kind ?? "pdf" }
}

async function writeCache(dir: string, key: string, value: Omit<Cached, "text">) {
  await HostPath.directory(dir)
  const text = path.join(dir, `${key}.txt`)
  await HostPath.write(text, value.pages.join(PAGE_SEPARATOR))
  await HostPath.write(
    path.join(dir, `${key}.json`),
    JSON.stringify({
      pdf: value.pdf,
      pdfSha256: value.pdfSha256,
      kind: value.kind,
      pages: value.pages.length,
      at: new Date().toISOString(),
    }),
  )
  return text
}

/**
 * Download through the WebFetch tool so the network allow-list, the webfetch
 * permission and the brokered write contract all apply exactly as they would
 * for a model-issued fetch. A binary response is brokered to a fresh file at
 * the workspace root, which is then moved into the paper cache; an HTML
 * response comes back inline as Markdown and is kept as page text.
 */
async function download(url: string, key: string, dir: string, ctx: Tool.Context) {
  const web = await WebFetchTool.init()
  const result = await web.execute({ url, format: "markdown", timeout: 120 }, ctx)
  const info = (result.metadata as { download?: { path?: string; contentType?: string; sha256?: string } }).download
  if (!info?.path) return { kind: "webpage" as const, text: result.output }
  // The broker reports the file relative to the session workspace root.
  const staged = path.isAbsolute(info.path) ? info.path : path.join(path.dirname(dir), info.path)
  const target = path.join(dir, `${key}.pdf`)
  if (RunPaths.active()) {
    await HostPath.write(target, await HostPath.read(staged))
    await HostPath.remove(staged).catch(() => {})
    return { kind: "pdf" as const, path: target, contentType: info.contentType, sha256: info.sha256 }
  }
  await fs.mkdir(dir, { recursive: true })
  await fs.rename(staged, target).catch(async () => {
    await fs.copyFile(staged, target)
    await fs.unlink(staged).catch(() => {})
  })
  return { kind: "pdf" as const, path: target, contentType: info.contentType, sha256: info.sha256 }
}

/** The PDF tools open the path again themselves, so give them a private copy
 * that no command of the run can swap. */
async function extract(pdf: string, signal: AbortSignal) {
  if (!RunPaths.active()) return Literature.extract(pdf, signal)
  const folder = await fs.mkdtemp(path.join(Global.Path.cache, "paper-"))
  try {
    const copy = path.join(folder, "paper.pdf")
    await HostPath.copyOut(pdf, copy)
    return await Literature.extract(copy, signal)
  } finally {
    await fs.rm(folder, { recursive: true, force: true })
  }
}

const parameters = z.object({
  action: z.enum(["search", "read", "paper", "note"]),
  paper_id: z.string().uuid().optional().describe("Project paper ID returned by search or read."),
  note: z.string().trim().min(1).max(4000).optional().describe("Note to retain with this paper in this project."),
  refresh: z.boolean().optional().describe("Read the source again to check its current edition."),
  query: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("search: topic or question. read: phrase to locate; returns matching passages with page numbers."),
  ref: z.string().trim().max(2000).optional().describe("read: DOI, arXiv id, URL, local PDF path, or exact title."),
  limit: z.number().int().min(1).max(25).optional().describe("search: candidates to return (default 10)."),
  since: z.number().int().min(1900).max(2100).optional().describe("search: earliest year."),
  until: z.number().int().min(1900).max(2100).optional().describe("search: latest year."),
  sources: z
    .array(z.string())
    .optional()
    .describe("search: connector ids instead of openalex + arxiv (e.g. pubmed, europepmc, biorxiv)."),
  pages: z.string().optional().describe('read: page range, e.g. "3-5".'),
})

const selected = parameters.extend({ action: z.enum(["search", "read", "paper", "note", "selected"]) })
type Contract = typeof parameters | typeof selected
async function projectContract() {
  const active = await Papers.hasExports().catch(() => false)
  return {
    parameters: active ? selected : parameters,
    description: active
      ? DESCRIPTION +
        "\nSelected project references: use action selected to list saved Zotero records, filter by title or paper_id, and cite their archived local abstracts. Full text requires a separate read."
      : DESCRIPTION,
  }
}

export const LiteratureTool = Tool.define<Contract, Record<string, unknown>>("literature", async () => ({
  ...(await projectContract()),
  async execute(params, ctx) {
    if (params.action === "selected") {
      const records = await Papers.exports()
      const list = records
        .filter(
          (item) =>
            (!params.paper_id || item.paper === params.paper_id) &&
            (!params.query || item.title.toLowerCase().includes(params.query.toLowerCase())),
        )
        .slice(0, params.limit ?? 10)
      const sources = await Promise.all(
        list.map(async (item) => {
          const citation = item.citation && item.state === "saved" ? await Papers.citation(item.citation) : undefined
          return {
            title: item.title,
            paper_id: item.paper,
            doi: item.doi,
            authors: item.authors,
            source: item.path,
            export_sha256: item.revision,
            record_sha256: item.recordHash,
            last_checked: item.checkedAt,
            source_state: item.state,
            ...(citation
              ? {
                  local_abstract_excerpt: citation.excerpt.slice(0, 1200),
                  citation: "[Exported abstract](#paper-" + item.citation + ")",
                }
              : {}),
          }
        }),
      )
      return {
        title: "Selected project references",
        output: JSON.stringify(sources),
        metadata: { resultCount: sources.length } as Record<string, unknown>,
      }
    }
    if (params.action === "paper" || params.action === "note") {
      if (!params.paper_id) throw new Error("Pass the project paper_id from a search or read.")
      if (params.action === "note" && !params.note) throw new Error("Pass the note to save.")
      const paper = await Papers.record(params.paper_id, params.action === "note" ? params.note : undefined)
      if (!paper) throw new Error("This paper is unavailable in the current project.")
      return {
        title: paper.title,
        output: JSON.stringify(paper, null, 2),
        metadata: { paper, truncated: false } as Record<string, unknown>,
      }
    }
    if (params.action === "search") {
      if (!params.query) throw new Error("search needs a query")
      const result = await Literature.search(params.query, {
        limit: params.limit,
        since: params.since,
        until: params.until,
        sources: params.sources,
        signal: ctx.abort,
      })
      ctx.abort.throwIfAborted()
      const report = result.sources
        .map((s) => (s.error ? `${s.source}: ${s.error}` : `${s.source}: ${s.count}${s.via ? ` via ${s.via}` : ""}`))
        .join(" · ")
      const failed = result.sources.filter((s) => s.error)
      const allFailed = failed.length === result.sources.length
      if (!result.candidates.length) {
        return {
          title: allFailed ? "Literature search unavailable" : `Literature: ${params.query}`,
          output: [
            allFailed
              ? `Every source failed for "${params.query}" (${report}).`
              : `No candidates for "${params.query}" (${report}).`,
            allFailed
              ? "Wait out the cooldown or pass other `sources`; webfetch on a known landing page still works."
              : "Try different terms, drop the year filter, or name other `sources`.",
          ].join("\n"),
          metadata: {
            count: 0,
            sources: result.sources,
            error: allFailed ? "sources_unavailable" : undefined,
            truncated: false,
          } as Record<string, unknown>,
        }
      }
      const paperIDs = await Papers.discover(result.candidates)
      const open = result.candidates.filter((c) => c.pdf).length
      const lines = [
        `**Literature** — ${result.candidates.length} candidate(s) for "${params.query}" (${report}; ${open} with open full text)`,
        failed.length ? `_Degraded: ${failed.map((s) => `${s.source} ${s.error}`).join("; ")}._` : undefined,
        "",
        result.candidates
          .map((candidate, i) =>
            [renderCandidate(candidate, i), paperIDs[i] && "   Project paper: " + paperIDs[i]]
              .filter(Boolean)
              .join("\n"),
          )
          .join("\n\n"),
        "",
        'Read the closest ones with action "read" (ref = DOI or arXiv id) before citing them.',
      ].filter((line): line is string => line !== undefined)
      return {
        title: `Literature: ${params.query}`,
        output: lines.join("\n"),
        metadata: {
          count: result.candidates.length,
          sources: result.sources,
          candidates: result.candidates.map((c, i) => ({
            paperID: paperIDs[i],
            title: c.title,
            year: c.year,
            doi: c.doi,
            arxiv: c.arxiv,
            url: c.url,
            pdf: c.pdf,
            sources: c.sources,
          })),
          truncated: false,
        } as Record<string, unknown>,
      }
    }

    if (!params.ref) throw new Error("read needs a ref (DOI, arXiv id, URL, local PDF path, or title)")
    const cwd = await SessionFilesystem.toolDirectory(ctx.sessionID)
    const parsed = await Literature.parseReference(params.ref, cwd)
    const reference =
      parsed.kind === "file" && ctx.sessionID.startsWith("ses_")
        ? {
            ...parsed,
            path: (await SessionFilesystem.authorize({ sessionID: ctx.sessionID, path: parsed.path, access: "read" }))
              .path,
          }
        : parsed
    const resolved = await Literature.resolve(reference, ctx.abort)
    ctx.abort.throwIfAborted()
    const dir = path.join(await SessionFilesystem.workspace(ctx.sessionID), "papers")
    await HostPath.allow(dir, "write")
    const maxChars = MAX_CHARS

    const heading = [
      resolved.title ? `**${clip(resolved.title, 200)}**` : `**${params.ref}**`,
      authorLine(resolved.authors),
      resolved.year ? `(${resolved.year})` : undefined,
    ]
      .filter(Boolean)
      .join(" — ")
    const ids = [
      resolved.arxiv ? `arXiv:${resolved.arxiv}` : undefined,
      resolved.doi ? `doi:${resolved.doi}` : undefined,
      resolved.landing ? resolved.landing : undefined,
    ]
      .filter(Boolean)
      .join(" · ")

    // Manuscripts supplied by path or arbitrary URL stay in the original
    // task. Only works with a recognized scholarly identifier enter the project library.
    const paperID =
      resolved.doi || resolved.arxiv
        ? (
            await Papers.discover([
              {
                ...resolved,
                sources: [resolved.reference.kind === "arxiv" ? "arxiv" : "openalex"],
              },
            ])
          )[0]
        : undefined
    const source =
      resolved.reference.kind === "arxiv"
        ? "https://arxiv.org/abs/" + resolved.reference.id
        : resolved.doi
          ? "https://doi.org/" + resolved.doi
          : undefined
    const cached = params.refresh ? undefined : await readCache(dir, resolved.key)
    let refused: string[] = []
    const loaded = await (async (): Promise<Cached | { kind: "closed" } | { kind: "downloaded"; pdf: string }> => {
      if (cached) return cached
      if (reference.kind === "file") {
        const extracted = await extract(reference.path, ctx.abort)
        if (!extracted) return { kind: "downloaded", pdf: reference.path }
        const text = await writeCache(dir, resolved.key, {
          pages: extracted.pages,
          pdf: reference.path,
          kind: "local",
        })
        return { kind: "local", pages: extracted.pages, pdf: reference.path, text }
      }
      if (!resolved.pdf) return { kind: "closed" }
      // Try every open location before giving up: a publisher that answers
      // 403 to a non-browser client behind an open-access flag is common, and
      // the repository or arXiv copy usually is not. When all refuse, the
      // read falls back to the abstract with the refusal spelled out, so the
      // caller cites what it has instead of retrying reworded downloads.
      const locations = [...new Set([...(resolved.pdfs ?? []), resolved.pdf])]
      const refusals: string[] = []
      const got = await (async () => {
        for (const url of locations) {
          try {
            return await download(url, resolved.key, dir, ctx)
          } catch (error) {
            ctx.abort.throwIfAborted()
            const host = (() => {
              try {
                return new URL(url).host
              } catch {
                return url
              }
            })()
            refusals.push(`${host}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return undefined
      })()
      if (!got) {
        refused = refusals
        return { kind: "closed" }
      }
      ctx.abort.throwIfAborted()
      if (got.kind === "webpage") {
        const pages = [got.text]
        const text = await writeCache(dir, resolved.key, { pages, kind: "webpage" })
        return { kind: "webpage", pages, text }
      }
      const extracted = await extract(got.path, ctx.abort)
      if (!extracted) return { kind: "downloaded", pdf: got.path }
      const text = await writeCache(dir, resolved.key, {
        pages: extracted.pages,
        pdf: got.path,
        pdfSha256: got.sha256,
        kind: "pdf",
      })
      return { kind: "pdf", pages: extracted.pages, pdf: got.path, pdfSha256: got.sha256, text }
    })()
    ctx.abort.throwIfAborted()

    if (loaded.kind === "closed") {
      if (paperID && source) await Papers.unavailable(paperID, source)
      const abstract =
        resolved.abstract && paperID && source
          ? (
              await Papers.excerpts(
                {
                  paper: paperID,
                  reference: source,
                  scope: "abstract",
                  digest: Papers.digest([resolved.abstract]),
                  fresh: true,
                },
                [{ page: null, text: clip(resolved.abstract, 1200)! }],
              )
            )[0]
          : undefined
      const reason = refused.length
        ? `the listed open full text could not be downloaded (${refused.join("; ")}); the publisher refuses non-browser clients or the copy sits behind a paywall despite its open-access flag`
        : (resolved.closed ?? "no open full text located")
      return {
        title: `Literature: ${resolved.title ?? params.ref} (abstract only)`,
        output: [
          heading,
          ids,
          `Status: abstract only — ${reason}.`,
          resolved.abstract ? `\n${resolved.abstract}` : "\nNo abstract available either.",
          abstract ? `[Cite the saved abstract](#paper-${abstract.id})` : "",
          `\nIf you have the PDF, pass its local path as ref. Otherwise cite only what the abstract supports; do not retry this download.`,
        ].join("\n"),
        metadata: {
          status: "abstract-only",
          paperID,
          citation: abstract?.id,
          doi: resolved.doi,
          arxiv: resolved.arxiv,
          truncated: false,
          ...(refused.length ? { refused } : {}),
        } as Record<string, unknown>,
      }
    }

    if (loaded.kind === "downloaded") {
      if (paperID && source) await Papers.unavailable(paperID, source)
      return {
        title: `Literature: ${resolved.title ?? params.ref} (downloaded, text extraction unavailable)`,
        output: [
          heading,
          ids,
          `Status: downloaded — ${loaded.pdf}`,
          "No text could be extracted from this PDF; it may be scanned pages with no text layer.",
          "Open it with the read tool to see the pages, or run OCR on it before calling read again.",
        ].join("\n"),
        metadata: { status: "downloaded", path: loaded.pdf, truncated: false } as Record<string, unknown>,
      }
    }

    const pages = loaded.pages
    const chars = pages.reduce((sum, page) => sum + page.length, 0)
    const sparse = loaded.kind !== "webpage" && pages.length > 0 && chars / pages.length < ABSTRACT_ONLY_CHARS_PER_PAGE
    const status =
      loaded.kind === "webpage"
        ? "web page text (the location served HTML, not a PDF)"
        : sparse
          ? `partial — ${chars} characters over ${pages.length} pages; likely a scanned PDF, OCR needed`
          : `full text — ${pages.length} pages, ${chars.toLocaleString()} characters`
    const edition =
      paperID && source && loaded.kind !== "local"
        ? {
            paper: paperID,
            reference: source,
            scope: loaded.kind,
            digest: Papers.digest(pages),
            pdfSha256: loaded.pdfSha256,
            fresh: !cached,
          }
        : undefined
    const body = await (async () => {
      if (params.query) {
        const found = Literature.passages(pages, params.query)
        // A query that matches nothing in a paper that did arrive should not
        // send the reader off to fetch it again another way: the document's
        // outline (its headings by page) says what is there to ask for.
        if (!found.length) {
          if (edition) await Papers.excerpts(edition, [])
          const outline = Literature.outline(pages)
          return {
            text: [
              `No passage matches "${params.query}" in the ${pages.length}-page text (${chars.toLocaleString()} characters extracted).`,
              outline.length
                ? `Sections found:\n${outline.map((item) => `[p.${item.page}] ${item.heading}`).join("\n")}`
                : "No section headings were recognised.",
              "Try other terms from these sections, or read by pages.",
            ].join("\n\n"),
            note: "outline, no passage matched",
          }
        }
        const saved = edition ? await Papers.excerpts(edition, found) : undefined
        const text = found
          .map((f, i) => {
            const label = loaded.kind === "webpage" ? "Web text" : "p." + f.page
            return (saved ? `[${label}](#paper-${saved[i].id})` : `[${label}]`) + " " + f.text
          })
          .join("\n\n")
        return { text, note: `${found.length} passage(s) matching "${params.query}"` }
      }
      if (edition) await Papers.excerpts(edition, [])
      if (params.pages) {
        const range = Literature.pageRange(pages, params.pages, maxChars)
        return { text: range.text, note: range.truncated ? `pages ${range.from}-${range.to}, clipped` : undefined }
      }
      const opening = Literature.head(pages, maxChars)
      return {
        text: opening.text,
        note: opening.truncated
          ? `opening ${opening.to} of ${pages.length} pages; use pages or query for the rest`
          : undefined,
      }
    })()

    return {
      title: `Literature: ${resolved.title ?? params.ref}`,
      output: [
        heading,
        ids,
        paperID ? "Project paper: " + paperID : undefined,
        `Status: ${status}${cached ? " (cached)" : ""}`,
        `Files: ${loaded.pdf ?? "(no PDF)"} · ${loaded.text}`,
        body.note ? `Showing: ${body.note}` : undefined,
        "",
        body.text,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n"),
      metadata: {
        paperID,
        status: loaded.kind === "webpage" ? "webpage" : sparse ? "partial" : "full",
        pages: pages.length,
        chars,
        doi: resolved.doi,
        arxiv: resolved.arxiv,
        pdf: loaded.pdf,
        text: loaded.text,
        cached: Boolean(cached),
        truncated: false,
      } as Record<string, unknown>,
    }
  },
}))
