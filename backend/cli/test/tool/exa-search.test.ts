import { expect, test } from "bun:test"
import type { ResearchSearchInput } from "../../src/openscience"
import { ResearchSearch } from "../../src/research/search"

const input: ResearchSearchInput = {
  query: "open research archives",
  mode: "fast",
  source: "research",
  limit: 8,
  content: "snippets",
}
const access = {
  preference: "exa" as const,
  exaKey: "exa-fixture",
  key: "firecrawl-fixture",
  signal: new AbortController().signal,
  operationID: "selected-search",
}

test("native Exa sends a scoped search and normalizes dated excerpts without inventing a price", async () => {
  const requests: {
    path: string
    method: string
    apiKey: string | null
    authorization: string | null
    body: unknown
  }[] = []
  const source = {
    url: "https://journal.example/reference",
    title: "Reference",
    publishedDate: "2025-04-21",
    highlights: ["First passage.", "Second passage."],
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        method: request.method,
        apiKey: request.headers.get("x-api-key"),
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      })
      return Response.json({
        requestId: "search-fixture",
        results: [
          source,
          { ...source, url: source.url + "#section" },
          { ...source, url: "https://outside.example/work" },
          { ...source, url: "https://journal.example/undated", publishedDate: null },
          { ...source, url: "https://journal.example/newer", publishedDate: "2026-01-02" },
        ],
      })
    },
  })
  try {
    const result = await ResearchSearch.search(
      {
        ...input,
        mode: "deep",
        include_domains: ["journal.example"],
        published_after: "2025-01-01",
        published_before: "2025-12-31",
      },
      { ...access, baseURL: server.url.href },
    )
    expect(requests).toHaveLength(1)
    const request = requests[0]
    expect(request.path).toBe("/search")
    expect(request.method).toBe("POST")
    expect(request.apiKey).toBe(access.exaKey)
    expect(request.authorization).toBeNull()
    expect(request.body).toMatchObject({
      query: input.query,
      type: "auto",
      numResults: 3,
      category: "research paper",
      contents: { highlights: true },
      includeDomains: ["journal.example"],
      startPublishedDate: "2025-01-01T00:00:00.000Z",
      endPublishedDate: "2025-12-31T23:59:59.999Z",
    })
    expect(result).toMatchObject({
      provider: "exa_byok",
      funding: "byok",
      operation_id: "search-fixture",
      results: [
        {
          title: source.title,
          url: source.url,
          published_at: source.publishedDate,
          description: "First passage.\n\nSecond passage.",
        },
      ],
      search_details: {
        effective_limit: 3,
        returned_count: 1,
        enriched_count: 0,
        domain_filter: "enforced",
        date_filter: "publication_date_required",
      },
    })
    expect(result).not.toHaveProperty("provider_credits_used")
    expect(result).not.toHaveProperty("wallet_charge_microusd")
    expect(result).not.toHaveProperty("provider_cost_usd")
    expect(result?.warnings?.join(" ")).toContain("without an absolute provider-reported publication date")
  } finally {
    server.stop(true)
  }
})

test("missing or rejected Exa access stays on the selected account", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      return new Response("private provider diagnostic", { status: 429 })
    },
  })
  try {
    const options = { ...access, baseURL: server.url.href }
    expect(await ResearchSearch.search(input, { ...options, exaKey: undefined })).toBeUndefined()
    expect(await ResearchSearch.search(input, { ...options, preference: "firecrawl", key: undefined })).toBeUndefined()
    expect(requests).toEqual([])
    await expect(ResearchSearch.search(input, options)).rejects.toThrow("Exa search failed with HTTP 429")
    expect(requests).toEqual(["/search"])
  } finally {
    server.stop(true)
  }
})

test("invalid and oversized Exa responses cannot be presented as successful empty search", async () => {
  const responses = [
    Response.json({ requestId: "bad", results: [{ url: "https://journal.example", highlights: 4 }] }),
    new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
  ]
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => responses.shift()! })
  try {
    const options = { ...access, baseURL: server.url.href }
    await expect(ResearchSearch.search(input, options)).rejects.toThrow("invalid search response")
    await expect(ResearchSearch.search(input, options)).rejects.toThrow("2 MB")
  } finally {
    server.stop(true)
  }
})

test("automatic search can use only Exa when there is no Firecrawl key and preserves reported costs", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        requestId: "exa-charge",
        results: [],
        costDollars: { total: 0.005 },
      }),
  })
  try {
    const options = { ...access, preference: "auto" as const, key: undefined, baseURL: server.url.href }
    expect(await ResearchSearch.search(input, options)).toMatchObject({
      provider: "exa_byok",
      provider_cost_usd: 0.005,
    })
    expect(await ResearchSearch.search(input, { ...options, preference: "off" })).toBeUndefined()
  } finally {
    server.stop(true)
  }
})
