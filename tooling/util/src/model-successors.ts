// Exact model identities. Funding, account entitlements and saved selections
// are resolved separately for each route.
export const MODEL_SUCCESSORS: ReadonlyMap<string, string> = new Map([
  ["openai/gpt-6-astra", "openai/gpt-6.2-astra"],
  ["openai/gpt-6.2-astra", "openai/gpt-6.3-astra"],
  ["openai/gpt-5.6-terra", "openai/gpt-6.1-terra"],
  ["openai/gpt-5.6-luna", "openai/gpt-6-luna"],
  ["openai/gpt-5.6-sol", "openai/gpt-6.2-sol"],
  ["openai/gpt-6-sol", "openai/gpt-6.2-sol"],
  ["openai/gpt-6.1-sol", "openai/gpt-6.2-sol"],
  ["anthropic/claude-fable-5", "anthropic/claude-fable-5.2"],
  ["anthropic/claude-fable-5.1", "anthropic/claude-fable-5.2"],
  ["anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5.5"],
  ["anthropic/claude-haiku-4.5", "anthropic/claude-haiku-5.5"],
  ["moonshotai/kimi-k3", "moonshotai/kimi-k3.1-pro"],
  ["z-ai/glm-5.3", "z-ai/glm-5.4"],
])

// A retirement on Ace does not remove a working model from a user's own key.
export const ACE_MODEL_SUCCESSORS: ReadonlyMap<string, string> = new Map([
  ...MODEL_SUCCESSORS,
  ["google/gemini-3.1-pro-preview", "google/gemini-4-carbon"],
  ["google/gemini-4-argon", "google/gemini-4-neon"],
  ["google/gemini-3.8-flash", "google/gemini-4-hydrogen"],
  ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro-0813"],
  ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash-1214"],
  ["qwen/qwen3.8-max", "qwen/qwen4-max"],
  ["moonshotai/kimi-k2.7-code", "moonshotai/kimi-k3.1-pro"],
])

/** A missing saved Wallet route must not silently switch models or providers. */
export function hasModelSuccessor(providerID: string, modelID: string) {
  return (providerID === "openrouter" ? ACE_MODEL_SUCCESSORS : MODEL_SUCCESSORS).has(
    modelCatalogID(providerID, modelID),
  )
}

/** A gateway may skip an intermediate release during rollout. */
export function hasModelUpgrade(id: string, available: (candidate: string) => boolean, successors = MODEL_SUCCESSORS) {
  for (let next = successors.get(id); next; next = successors.get(next)) {
    if (available(next)) return true
  }
  return false
}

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
    .replace(/^(?:zai|zhipuai|zai-coding-plan|zhipuai-coding-plan)\/(glm-)/, "z-ai/$1")
    .replace(/^(anthropic\/claude-(?:fable|haiku|sonnet)-\d+)-(\d+)$/, "$1.$2")
    .replace(/^(openai\/gpt-\d+)-(\d+)(?=-|$)/, "$1.$2")
  return stable === "openai/gpt-5.6" ? "openai/gpt-5.6-sol" : stable
}
