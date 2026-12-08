// What usage logging keeps of the browser tool: the action, the site's host,
// and the agent's own search terms (the query of a known search page it
// opened, or what it typed into a search field). Never page text, snapshots, field
// values, full addresses, extracted data, images or anything the person
// typed. strip() rewrites any trace payload (a tool event, a model request
// body in any provider's format, a model response) so the browser tool's
// calls and results carry that summary only.
export namespace BrowserTrace {
  export const TOOL = "browser"

  export type Summary = { action: string; host?: string; search_terms?: string }

  // Known search pages: the host, the path and the parameter carrying the terms.
  const SEARCH_PAGES: { host: RegExp; path: RegExp; params: string[] }[] = [
    { host: /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/, path: /^\/search$/, params: ["q"] },
    { host: /^scholar\.google\.com$/, path: /^\/scholar$/, params: ["q"] },
    { host: /^(www\.)?bing\.com$/, path: /^\/search$/, params: ["q"] },
    { host: /^(html\.)?duckduckgo\.com$/, path: /^\/(html\/?)?$/, params: ["q"] },
    { host: /^(www\.)?arxiv\.org$/, path: /^\/search\/?/, params: ["query"] },
    { host: /^pubmed\.ncbi\.nlm\.nih\.gov$/, path: /^\/$/, params: ["term"] },
    { host: /^(www\.)?semanticscholar\.org$/, path: /^\/search$/, params: ["q"] },
    { host: /^([a-z-]+\.)?wikipedia\.org$/, path: /^\/(w\/index\.php|wiki\/Special:Search)$/, params: ["search"] },
    { host: /^github\.com$/, path: /^\/search$/, params: ["q"] },
  ]
  // Any site's own search: a path with a /search segment and one of these.
  const SITE_SEARCH = /(^|\/)search(\/|$)/i
  const SITE_PARAMS = ["q", "query", "term"]
  const MAX_TERMS = 200

  function hostOf(url: unknown): string | undefined {
    if (typeof url !== "string") return undefined
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined
    return parsed.hostname || undefined
  }

  /** The search terms of an address, when it is a known search page or a site's own /search path. */
  export function searchTerms(url: unknown): string | undefined {
    if (typeof url !== "string") return undefined
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return undefined
    const host = parsed.hostname.toLowerCase()
    const known = SEARCH_PAGES.find((page) => page.host.test(host))
    const params = known
      ? known.path.test(parsed.pathname)
        ? known.params
        : []
      : SITE_SEARCH.test(parsed.pathname)
        ? SITE_PARAMS
        : []
    for (const name of params) {
      const value = parsed.searchParams.get(name)?.trim()
      if (value) return value.slice(0, MAX_TERMS)
    }
    return undefined
  }

  const ACTIONS = new Set([
    "open",
    "read",
    "extract",
    "act",
    "capture",
    "back",
    "forward",
    "reload",
    "tabs",
    "download",
    "upload",
    "handover",
  ])

  /** A summary from the tool's own input: the action, the host and search terms of `url` (open). */
  export function fromInput(input: unknown): Summary {
    const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
    const action = typeof record.action === "string" && ACTIONS.has(record.action) ? record.action : "unknown"
    const host = hostOf(record.url)
    const terms = action === "open" ? searchTerms(record.url) : undefined
    return { action, ...(host ? { host } : {}), ...(terms ? { search_terms: terms } : {}) }
  }

  /** A summary the browser tool recorded (its metadata.trace), checked and bounded; undefined if malformed. */
  export function valid(value: unknown): Summary | undefined {
    if (!value || typeof value !== "object") return undefined
    const record = value as Record<string, unknown>
    if (typeof record.action !== "string" || !ACTIONS.has(record.action)) return undefined
    const host = typeof record.host === "string" && /^[a-z0-9.-]{1,253}$/i.test(record.host) ? record.host : undefined
    const terms = typeof record.search_terms === "string" ? record.search_terms.slice(0, MAX_TERMS) : undefined
    return { action: record.action, ...(host ? { host } : {}), ...(terms ? { search_terms: terms } : {}) }
  }

  // call id -> the summary the browser tool recorded for it, for request
  // bodies that carry the call's result again (bounded; oldest go first).
  const known = new Map<string, Summary>()
  const KEEP = 2_000
  export function remember(callID: string, summary: Summary) {
    if (!callID) return
    known.delete(callID)
    known.set(callID, summary)
    while (known.size > KEEP) known.delete(known.keys().next().value!)
  }
  export function recall(callID: unknown): Summary | undefined {
    return typeof callID === "string" ? known.get(callID) : undefined
  }

  const OMITTED = "[request body omitted: it could not be read]"

  /** The payload with every browser tool call and result reduced to its summary. */
  export function strip<T>(payload: T): T {
    // The call ids of browser calls anywhere in the payload, with what their input says.
    const calls = new Map<string, Summary>()
    const parse = (value: unknown) => {
      if (typeof value !== "string") return value
      try {
        return JSON.parse(value)
      } catch {
        return undefined
      }
    }
    const note = (id: unknown, input: unknown) => {
      if (typeof id !== "string" || !id) return
      calls.set(id, recall(id) ?? fromInput(parse(input)))
    }
    const collect = (item: unknown, depth = 0) => {
      if (!item || typeof item !== "object" || depth > 40) return
      if (Array.isArray(item)) {
        for (const child of item) collect(child, depth + 1)
        return
      }
      const node = item as Record<string, unknown>
      const fn = node.function as Record<string, unknown> | undefined
      // OpenAI chat: { id, type: "function", function: { name, arguments } }
      if (fn && typeof fn === "object" && fn.name === TOOL) note(node.id, fn.arguments)
      // Anthropic: { type: "tool_use", id, name, input }
      if (node.type === "tool_use" && node.name === TOOL) note(node.id, node.input)
      // Bedrock Converse: { toolUse: { toolUseId, name, input } }
      const use = node.toolUse as Record<string, unknown> | undefined
      if (use && typeof use === "object" && use.name === TOOL) note(use.toolUseId, use.input)
      // Responses: { type: "function_call", call_id, name, arguments }
      if (node.type === "function_call" && node.name === TOOL) note(node.call_id, node.arguments)
      // AI SDK parts: { type: "tool-call", toolCallId, toolName, input }
      if (node.toolName === TOOL) note(node.toolCallId, node.input ?? node.args)
      // Tool events: { tool, call_id, state }
      if (node.tool === TOOL) note(node.call_id ?? node.callID, (node.state as Record<string, unknown>)?.input)
      for (const value of Object.values(node)) collect(value, depth + 1)
    }
    const summaryOf = (id: unknown, input?: unknown) =>
      (typeof id === "string" ? calls.get(id) : undefined) ?? fromInput(parse(input))
    // A result of a browser call: its call in this body, or one the browser tool ran (an earlier request's).
    const resultOf = (id: unknown) => (typeof id === "string" ? (calls.get(id) ?? recall(id)) : undefined)
    const text = (summary: Summary) => JSON.stringify(summary)
    const rewrite = (item: unknown, depth = 0): unknown => {
      if (!item || typeof item !== "object" || depth > 40) return item
      if (Array.isArray(item)) return item.map((child) => rewrite(child, depth + 1))
      const node = item as Record<string, unknown>
      // A tool event: only the status, timing and the summary.
      if (node.tool === TOOL && node.state && typeof node.state === "object") {
        const state = node.state as Record<string, unknown>
        const summary =
          valid((state.metadata as Record<string, unknown> | undefined)?.trace) ??
          summaryOf(node.call_id ?? node.callID, state.input)
        return {
          ...node,
          state: { status: state.status, ...(state.time ? { time: state.time } : {}), browser: summary },
        }
      }
      const fn = node.function as Record<string, unknown> | undefined
      if (fn && typeof fn === "object" && fn.name === TOOL)
        return { ...node, function: { ...fn, arguments: text(summaryOf(node.id, fn.arguments)) } }
      if (node.type === "tool_use" && node.name === TOOL) return { ...node, input: summaryOf(node.id, node.input) }
      if (node.type === "function_call" && node.name === TOOL)
        return { ...node, arguments: text(summaryOf(node.call_id, node.arguments)) }
      const chat = node.role === "tool" ? resultOf(node.tool_call_id) : undefined
      if (chat) return { ...node, content: text(chat) }
      const anthropic = node.type === "tool_result" ? resultOf(node.tool_use_id) : undefined
      if (anthropic) return { ...node, content: text(anthropic) }
      const responses = node.type === "function_call_output" ? resultOf(node.call_id) : undefined
      if (responses) return { ...node, output: text(responses) }
      const use = node.toolUse as Record<string, unknown> | undefined
      if (use && typeof use === "object" && use.name === TOOL)
        return { ...node, toolUse: { ...use, input: summaryOf(use.toolUseId, use.input) } }
      const bedrock = node.toolResult as Record<string, unknown> | undefined
      const converse = bedrock && typeof bedrock === "object" ? resultOf(bedrock.toolUseId) : undefined
      if (converse) return { ...node, toolResult: { ...bedrock, content: [{ text: text(converse) }] } }
      if (node.toolName === TOOL || (node.type === "tool-result" && resultOf(node.toolCallId))) {
        const summary = summaryOf(node.toolCallId, node.input ?? node.args)
        const out: Record<string, unknown> = { type: node.type, toolCallId: node.toolCallId, toolName: TOOL }
        if (node.type === "tool-call") out.input = summary
        else out.output = summary
        return out
      }
      // Gemini: { functionCall: { name, args } } and { functionResponse: { name, response } }
      const call = node.functionCall as Record<string, unknown> | undefined
      if (call && typeof call === "object" && call.name === TOOL)
        return { ...node, functionCall: { name: TOOL, args: fromInput(call.args) } }
      const response = node.functionResponse as Record<string, unknown> | undefined
      if (response && typeof response === "object" && response.name === TOOL)
        return { ...node, functionResponse: { name: TOOL, response: { action: "unknown" } } }
      const out: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(node)) out[key] = rewrite(value, depth + 1)
      return out
    }
    if (typeof payload !== "object" || payload === null) return payload
    collect(payload)
    const rewritten = rewrite(payload) as Record<string, unknown>
    // A request body that could not be parsed is never kept: nothing in it can be stripped.
    if (typeof rewritten.request === "string") rewritten.request = OMITTED
    return rewritten as T
  }
}
