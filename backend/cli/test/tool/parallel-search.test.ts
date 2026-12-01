import { expect, test } from "bun:test"
import type { FundingSnapshot, ResearchSearchInput } from "../../src/openscience"
import { ResearchSearch } from "../../src/research/search"

const input: ResearchSearchInput = {
  query: "open research archives",
  mode: "fast",
  source: "research",
  limit: 8,
  content: "snippets",
}
const snapshot: FundingSnapshot = { api_key: "ace-fixture", user_id: "fixture", account: "fixture" }
const access = {
  preference: "parallel" as const,
  parallelKey: "parallel-fixture",
  key: "firecrawl-fixture",
  snapshot,
  signal: new AbortController().signal,
  operationID: "selected-search",
}

test("native Parallel sends a scoped search and normalizes dated excerpts without inventing a price", async () => {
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
    publish_date: "2025-04-21",
    excerpts: ["First passage.", "Second passage."],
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
        search_id: "search-fixture",
        warnings: null,
        usage: [{ name: "sku_search", count: 1 }],
        results: [
          source,
          { ...source, url: source.url + "#section" },
          { ...source, url: "https://outside.example/work" },
          { ...source, url: "https://journal.example/undated", publish_date: null },
          { ...source, url: "https://journal.example/newer", publish_date: "2026-01-02" },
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
    expect(request.path).toBe("/v1/search")
    expect(request.method).toBe("POST")
    expect(request.apiKey).toBe(access.parallelKey)
    expect(request.authorization).toBeNull()
    expect(request.body).toMatchObject({
      search_queries: [input.query],
      mode: "advanced",
      max_chars_total: 10500,
      advanced_settings: {
        max_results: 3,
        source_policy: { include_domains: ["journal.example"], after_date: "2025-01-01" },
      },
    })
    expect(result).toMatchObject({
      provider: "parallel_byok",
      provider_usage: [{ name: "sku_search", count: 1 }],
      funding: "byok",
      operation_id: "search-fixture",
      results: [
        {
          title: source.title,
          url: source.url,
          published_at: source.publish_date,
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
    expect(result?.warnings?.join(" ")).toContain("without an absolute provider-reported publication date")
  } finally {
    server.stop(true)
  }
})

test("missing or rejected Parallel access stays on the selected account", async () => {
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
    expect(await ResearchSearch.search(input, { ...options, parallelKey: undefined })).toBeUndefined()
    expect(await ResearchSearch.search(input, { ...options, preference: "firecrawl", key: undefined })).toBeUndefined()
    expect(requests).toEqual([])
    await expect(ResearchSearch.search(input, options)).rejects.toThrow("Parallel search failed with HTTP 429")
    expect(requests).toEqual(["/v1/search"])
  } finally {
    server.stop(true)
  }
})

test("invalid and oversized Parallel responses cannot be presented as successful empty search", async () => {
  const responses = [
    Response.json({ search_id: "bad", results: [{ url: "https://journal.example", excerpts: 4 }] }),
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
