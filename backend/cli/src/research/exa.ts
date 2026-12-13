import z from "zod"
import type { ResearchSearchInput } from "@/openscience"
import { SearchFilters } from "./search-filters"
import { readSearchResponse } from "./search-response"

export namespace ExaSearch {
  const Response = z.object({
    requestId: z.string().min(1).max(256),
    results: z.array(
      z.object({
        url: z.string().url(),
        title: z.string().nullish(),
        publishedDate: z.string().nullish(),
        highlights: z.array(z.string()).nullish(),
        text: z.string().nullish(),
      }),
    ),
    costDollars: z.object({ total: z.number().nonnegative() }).nullish(),
  })

  export async function search(
    input: ResearchSearchInput,
    options: {
      key: string
      signal: AbortSignal
      fetch?: typeof globalThis.fetch
      baseURL?: string
      timeoutMs?: number
    },
  ) {
    SearchFilters.tbs(input)
    const full = input.content === "top" || input.mode === "deep"
    const limit = Math.min(full ? 3 : 10, input.limit)
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 30_000)])
    signal.throwIfAborted()
    const response = await (options.fetch ?? globalThis.fetch)(
      new URL("/search", options.baseURL ?? "https://api.exa.ai"),
      {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "x-api-key": options.key, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          query: input.query,
          type: "auto",
          numResults: limit,
          contents: { highlights: true },
          category: input.source === "research" ? "research paper" : input.source === "news" ? "news" : undefined,
          includeDomains: input.include_domains,
          excludeDomains: input.exclude_domains,
          startPublishedDate: input.published_after && input.published_after + "T00:00:00.000Z",
          endPublishedDate: input.published_before && input.published_before + "T23:59:59.999Z",
        }),
      },
    )
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Exa search failed with HTTP ${response.status}. No other funding source was used.`)
    }
    const answer = await readSearchResponse(response, signal, "Exa", Response)
    const filtered = SearchFilters.apply(
      answer.results.map((item) => ({
        url: item.url,
        title: item.title?.slice(0, 500),
        published_at: SearchFilters.publicationDate(item.publishedDate),
        description: (item.highlights?.join("\n\n") || item.text || "").slice(0, full ? 3500 : 800),
      })),
      input,
    )
    const results = filtered.results.slice(0, limit)
    const warnings = [
      ...filtered.warnings,
      ...(full ? ["Exa returned source excerpts. Open each source for the complete page."] : []),
    ]
    return {
      status: "completed" as const,
      provider: "exa_byok" as const,
      funding: "byok" as const,
      operation_id: answer.requestId,
      ...(answer.costDollars ? { provider_cost_usd: answer.costDollars.total } : {}),
      results,
      ...(warnings.length ? { warnings } : {}),
      search_details: {
        source: input.source,
        mode: input.mode,
        requested_limit: input.limit,
        effective_limit: limit,
        returned_count: results.length,
        content_requested: full,
        enriched_count: 0,
        ranking: "provider" as const,
        date_filter:
          input.published_after || input.published_before ? ("publication_date_required" as const) : ("none" as const),
        domain_filter:
          input.include_domains?.length || input.exclude_domains?.length ? ("enforced" as const) : ("none" as const),
      },
    }
  }
}
