import z from "zod"
import type { ResearchSearchInput } from "@/openscience"
import { SearchFilters } from "./search-filters"
import { readSearchResponse } from "./search-response"

export namespace ParallelSearch {
  const Response = z.object({
    search_id: z.string().max(256),
    results: z.array(
      z.object({
        url: z.string(),
        title: z.string().nullish(),
        publish_date: z.string().nullish(),
        excerpts: z.array(z.string()).default([]),
      }),
    ),
    usage: z.array(z.object({ name: z.string(), count: z.number().int().nonnegative() })).nullish(),
    warnings: z.array(z.object({ message: z.string() }).or(z.string())).nullish(),
  })
  const modes = { fast: "fast", balanced: "basic", deep: "advanced" } as const
  const objectives = {
    web: "Find relevant web pages and supporting excerpts.",
    research: "Find primary research, scholarly publications and supporting excerpts.",
    developer: "Find first-party technical documentation and implementation references.",
    news: "Find dated reporting from news publishers.",
  }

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
    const policy = {
      include_domains: input.include_domains,
      exclude_domains: input.exclude_domains,
      after_date: input.published_after,
    }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 30_000)])
    signal.throwIfAborted()
    const response = await (options.fetch ?? globalThis.fetch)(
      new URL("/v1/search", options.baseURL ?? "https://api.parallel.ai"),
      {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "x-api-key": options.key, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          objective: objectives[input.source],
          max_chars_total: full ? 10500 : 8000,
          search_queries: [input.query],
          mode: modes[input.mode],
          advanced_settings: {
            max_results: limit,
            ...(Object.values(policy).some(Boolean) ? { source_policy: policy } : {}),
          },
        }),
      },
    )
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Parallel search failed with HTTP ${response.status}. No other funding source was used.`)
    }
    const answer = await readSearchResponse(response, signal, "Parallel", Response)
    const filtered = SearchFilters.apply(
      answer.results.map((item) => ({
        url: item.url,
        title: item.title?.slice(0, 500),
        published_at: SearchFilters.publicationDate(item.publish_date),
        description: item.excerpts.join("\n\n").slice(0, full ? 3500 : 800),
      })),
      input,
    )
    const results = filtered.results.slice(0, limit)
    const warnings = [
      ...filtered.warnings,
      ...(answer.warnings ?? [])
        .slice(0, 10)
        .map((warning) => "Parallel: " + (typeof warning === "string" ? warning : warning.message).slice(0, 500)),
      ...(full ? ["Parallel returned publisher excerpts. Open each source for the complete page."] : []),
    ]
    return {
      status: "completed" as const,
      provider: "parallel_byok" as const,
      funding: "byok" as const,
      operation_id: answer.search_id,
      ...(answer.usage?.length
        ? {
            provider_usage: answer.usage
              .slice(0, 20)
              .map((item) => ({ name: item.name.slice(0, 128), count: item.count })),
          }
        : {}),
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
