import { expect, test } from "bun:test"
import { ResearchSearch } from "../../src/research/search"
import type { ResearchSearchInput } from "../../src/openscience"

const input: ResearchSearchInput = {
  query: "protein research",
  source: "web",
  mode: "balanced",
  content: "snippets",
  limit: 8,
}
test("connected Firecrawl key takes priority over Exa", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      calls.push(new URL(request.url).pathname)
      expect(request.headers.get("authorization")).toBe("Bearer fc-personal")
      expect(request.headers.has("X-Organization-ID")).toBe(false)
      const body = await request.json()
      expect(body.sources).toEqual(["news"])
      expect(body.limit).toBe(3)
      expect(body.scrapeOptions).toMatchObject({ parsers: [], proxy: "basic" })
      return Response.json({
        success: true,
        creditsUsed: 0,
        data: { news: [{ url: "https://example.test/news", title: "News" }] },
      })
    },
  })
  try {
    const result = await ResearchSearch.search(
      { ...input, source: "news", mode: "deep" },
      {
        key: "fc-personal",
        exaKey: "second-key",
        signal: new AbortController().signal,
        operationID: "search-personal-key",
        baseURL: server.url.toString(),
      },
    )
    expect(result).toMatchObject({ funding: "byok", provider_credits_used: 0 })
    expect(calls).toEqual(["/v2/search"])
  } finally {
    server.stop(true)
  }
})

test("a BYOK failure never retries against another account", async () => {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      calls.push(new URL(request.url).pathname)
      return Response.json({ success: false }, { status: 401 })
    },
  })
  try {
    await expect(
      ResearchSearch.search(input, {
        key: "fc-invalid",
        exaKey: "second-key",
        operationID: "no-funding-fallback",
        signal: new AbortController().signal,
        baseURL: server.url.toString(),
      }),
    ).rejects.toThrow("HTTP 401")
    expect(calls).toEqual(["/v2/search"])
  } finally {
    server.stop(true)
  }
})

test("no key and no signed-in account never dispatches a paid request", async () => {
  expect(
    await ResearchSearch.search(input, { operationID: "signed-out-search", signal: new AbortController().signal }),
  ).toBeUndefined()
})
