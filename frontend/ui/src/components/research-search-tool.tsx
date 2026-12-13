import { createMemo, For, Show } from "solid-js"
import { BasicTool } from "./basic-tool"
import { Markdown } from "./markdown"
import { toolOutcome } from "./tool-display"
import type { ToolProps } from "./tool-registry"

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined
}

function link(value: unknown) {
  const url = text(value)
  if (!url) return
  try {
    const parsed = new URL(url)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return url
  } catch {
    return
  }
}

function warning(value: string) {
  const known: Record<string, string> = {
    search_publication_date_unknown_excluded:
      "Results without a known publication date were excluded by the date filter.",
    search_publication_dates_provider_reported_not_verified:
      "Publication dates are reported by the search provider and have not been independently verified.",
    search_enrichment_result_limit: "Page text was requested for only a limited number of results.",
    search_content_unavailable: "Page text could not be retrieved for some results.",
    managed_search_x_content_excluded: "Results from X were excluded by managed search.",
  }
  return known[value] ?? value.replaceAll("_", " ")
}

const walletUSD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
})

function searchUsage(data: Record<string, unknown>, cached: boolean) {
  const funding = text(data.funding)
  const route =
    funding === "wallet"
      ? "Ace Wallet"
      : funding === "byok"
        ? "Personal API key"
        : funding === "legacy_allowance"
          ? "Included allowance"
          : funding === "free_fallback"
            ? "Free fallback"
            : undefined
  const provider =
    data.provider === "firecrawl_byok"
      ? "Firecrawl"
      : data.provider === "exa_byok"
        ? "Exa"
        : data.provider === "parallel_byok"
          ? "Parallel"
          : text(data.provider)
  if (!provider && !funding && !cached) return
  const credits = data.provider_credits_used
  const charge = data.wallet_charge_microusd
  const reportedCharge = typeof charge === "number" && Number.isSafeInteger(charge) && charge >= 0
  const amounts: string[] = []
  const cost = data.provider_cost_usd
  if (data.provider === "exa_byok" && typeof cost === "number" && Number.isFinite(cost) && cost >= 0)
    amounts.push(walletUSD.format(cost))
  if (reportedCharge) amounts.push(walletUSD.format(charge / 1_000_000))
  if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0)
    amounts.push(`${credits} provider ${credits === 1 ? "credit" : "credits"}`)
  if (data.provider_usage_pending === true) amounts.push("Usage pending")
  const units = Array.isArray(data.provider_usage)
    ? data.provider_usage.slice(0, 20).flatMap((entry: unknown) => {
        const item = record(entry)
        return typeof item?.name === "string" &&
          typeof item.count === "number" &&
          Number.isSafeInteger(item.count) &&
          item.count >= 0
          ? [`${item.count} × ${item.name.slice(0, 128)}`]
          : []
      })
    : []
  return { provider, route: route ?? funding, units, amounts: amounts.join(" · ") || "Unknown", cached }
}

export function researchSearchResult(output: string | undefined, metadata: Record<string, unknown>) {
  const data = (() => {
    try {
      return record(JSON.parse(output ?? ""))
    } catch {
      return
    }
  })()
  const unavailable =
    metadata.stopReason === "search_unavailable" ||
    metadata.stopReason === "search_output_unavailable" ||
    data?.type === "search_unavailable" ||
    data?.type === "search_output_unavailable"
  const results = Array.isArray(data?.results)
    ? data.results.flatMap((item: unknown) => {
        const result = record(item)
        if (!result) return []
        const url = link(result.url)
        const title = text(result.title) ?? text(result.url) ?? "Untitled search result"
        return [
          {
            title,
            url,
            published: text(result.published_at),
            snippet: text(result.snippet) ?? text(result.description),
            content: text(result.markdown) ?? text(result.content),
          },
        ]
      })
    : undefined
  return {
    unavailable,
    message: text(data?.message),
    usage: data ? searchUsage(data, metadata.dedupeHit === true) : undefined,
    results,
    warnings: Array.isArray(data?.warnings) ? data.warnings.flatMap((value: unknown) => text(value) ?? []) : [],
  }
}

export function ResearchSearchTool(props: ToolProps) {
  const result = createMemo(() => researchSearchResult(props.output, props.metadata))
  const failed = () => props.status === "error" || result().unavailable
  const title = () => {
    if (toolOutcome(props.status, props.error) === "cancelled") return "Research search cancelled"
    if (failed()) return "Research search unavailable"
    if (props.status === "running") return "Searching sources"
    if (props.status !== "completed") return "Research search"
    const count = result().results?.length
    if (count === undefined) return "Research search"
    return count === 0 ? "No results returned" : `Found ${count} ${count === 1 ? "source" : "sources"}`
  }
  return (
    <BasicTool
      {...props}
      icon="magnifying-glass-menu"
      status={failed() ? "error" : props.status}
      error={
        props.error ??
        (result().unavailable ? (result().message ?? "The search provider did not return usable results.") : undefined)
      }
      trigger={{ title: title(), subtitle: text(props.input.query) }}
    >
      <div data-component="research-search-results">
        <Show when={result().usage}>
          {(usage) => (
            <div data-slot="search-provenance">
              <dl>
                <Show when={usage().provider}>
                  <div>
                    <dt>Provider</dt>
                    <dd>{usage().provider}</dd>
                  </div>
                </Show>
                <Show when={usage().route}>
                  <div>
                    <dt>Funding</dt>
                    <dd>{usage().route}</dd>
                  </div>
                </Show>
                <div>
                  <dt>
                    {usage().units.length ? "Reported cost" : usage().cached ? "Original usage" : "Reported usage"}
                  </dt>
                  <dd>{usage().amounts}</dd>
                </div>
                <Show when={usage().units.length}>
                  <div>
                    <dt>Provider units</dt>
                    <dd>{usage().units.join(" · ")}</dd>
                  </div>
                </Show>
              </dl>
              <Show when={usage().cached}>
                <p>Cached result · No new charge</p>
              </Show>
            </div>
          )}
        </Show>
        <For each={result().results}>
          {(source) => (
            <div data-slot="search-result">
              <Show when={source.url} fallback={<span>{source.title}</span>}>
                {(url) => (
                  <a href={url()} target="_blank" rel="noopener noreferrer">
                    {source.title}
                  </a>
                )}
              </Show>
              <div data-slot="search-date">
                {source.published ? `Published ${source.published}` : "Publication date unknown"}
              </div>
              <Show when={source.snippet}>
                {(snippet) => (
                  <Show when={snippet().length > 400} fallback={<Markdown text={snippet()} />}>
                    <details data-slot="search-excerpt">
                      <summary>Search excerpt</summary>
                      <Markdown text={snippet()} />
                    </details>
                  </Show>
                )}
              </Show>
              <Show when={source.content}>
                {(content) => (
                  <details>
                    <summary>Retrieved page text</summary>
                    <Markdown text={content()} />
                  </details>
                )}
              </Show>
            </div>
          )}
        </For>
        <Show when={result().warnings.length}>
          <div data-slot="search-warnings">
            <For each={result().warnings}>{(value) => <p>{warning(value)}</p>}</For>
          </div>
        </Show>
        <Show when={props.output}>
          <details data-slot="search-response-details">
            <summary>Search details</summary>
            <pre>{props.output}</pre>
          </details>
        </Show>
      </div>
    </BasicTool>
  )
}
