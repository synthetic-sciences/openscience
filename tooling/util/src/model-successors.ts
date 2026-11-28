// Exact model identities. Funding, account entitlements and saved selections
// are resolved separately for each route.
export const MODEL_SUCCESSORS: ReadonlyMap<string, string> = new Map([
  ["openai/gpt-6-astra", "openai/gpt-6.2-astra"],
  ["openai/gpt-5.6-sol", "openai/gpt-6.2-sol"],
  ["openai/gpt-6-sol", "openai/gpt-6.2-sol"],
  ["openai/gpt-6.1-sol", "openai/gpt-6.2-sol"],
  ["anthropic/claude-fable-5", "anthropic/claude-fable-5.2"],
  ["anthropic/claude-fable-5.1", "anthropic/claude-fable-5.2"],
  ["anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5.5"],
  ["anthropic/claude-haiku-4.5", "anthropic/claude-haiku-5.5"],
  ["moonshotai/kimi-k3", "moonshotai/kimi-k3.1-pro"],
])

/** Normalize registry spellings only for identifying a superseded catalog row.
 * Execution and saved turns keep their exact provider and wire model IDs. */
export function modelCatalogID(providerID: string, modelID: string): string {
  const vendor = providerID === "openai-codex" ? "openai" : providerID
  const bare = modelID.replace(/^~/, "")
  const slug = bare.includes("/")
    ? bare
    : bare.startsWith("claude-")
      ? `anthropic/${bare}`
      : bare.startsWith("gpt-")
        ? `openai/${bare}`
        : bare.startsWith("kimi-")
          ? `moonshotai/${bare}`
          : `${vendor}/${bare}`
  const stable = slug
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "")
    .replace(/^(anthropic\/claude-(?:fable|haiku|sonnet)-\d+)-(\d+)$/, "$1.$2")
    .replace(/^(openai\/gpt-\d+)-(\d+)(?=-|$)/, "$1.$2")
  return stable === "openai/gpt-5.6" ? "openai/gpt-5.6-sol" : stable
}
