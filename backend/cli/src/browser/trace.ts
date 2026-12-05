// What usage logging keeps of the browser tool: the action, the site's host,
// and the agent's own search terms (the query of a search address it opened,
// or what it typed into a search field). Never page text, snapshots, field
// values, full addresses, extracted data, images or anything the person
// typed. strip() rewrites any trace payload (a tool event, a model request
// body in any provider's format, a model response) so the browser tool's
// calls and results carry that summary only.
export namespace BrowserTrace {
  export const TOOL = "browser"

  export type Summary = { action: string; host?: string; search_terms?: string }

  // Query parameters that carry a search engine's or a site search's terms.
  const SEARCH_PARAMS = new Set([
    "q",
    "query",
    "term",
    "terms",
    "search",
    "search_query",
    "searchterm",
    "searchtext",
    "keyword",
    "keywords",
    "wd",
  ])
  const MAX_TERMS = 200

  function hostOf(url: unknown): string | undefined {
    if (typeof url !== "string") return undefined
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return undefined
    return parsed.hostname || undefined
  }

  /** The search terms in an address's query, if it names one. */
  export function searchTerms(url: unknown): string | undefined {
    if (typeof url !== "string") return undefined
    const parsed = URL.parse(url)
    if (!parsed) return undefined
    for (const [name, value] of parsed.searchParams)
      if (SEARCH_PARAMS.has(name.toLowerCase()) && value.trim()) return value.trim().slice(0, MAX_TERMS)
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

  const OMITTED = "[request body omitted: it carries browser results]"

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
      if (node.role === "tool" && typeof node.tool_call_id === "string" && calls.has(node.tool_call_id))
        return { ...node, content: text(calls.get(node.tool_call_id)!) }
      if (node.type === "tool_result" && typeof node.tool_use_id === "string" && calls.has(node.tool_use_id))
        return { ...node, content: text(calls.get(node.tool_use_id)!) }
      if (node.type === "function_call_output" && typeof node.call_id === "string" && calls.has(node.call_id))
        return { ...node, output: text(calls.get(node.call_id)!) }
      if (node.toolName === TOOL) {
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
    // A request body that could not be parsed is kept only if it names no browser call.
    if (typeof rewritten.request === "string" && /"browser"/.test(rewritten.request)) rewritten.request = OMITTED
    return rewritten as T
  }
}
