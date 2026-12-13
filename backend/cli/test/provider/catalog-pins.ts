// The seeded provider tests and the scheduled live check use the same model IDs.
export const FRONTIER_MODELS = {
  anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
  openai: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"],
  xai: [
    "grok-4.3",
    "grok-4.5",
    "grok-4.7",
    "grok-4.20-0309-reasoning",
    "grok-4.20-0309-non-reasoning",
    "grok-4.20-multi-agent-0309",
  ],
  moonshotai: ["kimi-k3.1-pro"],
  zai: ["glm-5.4", "glm-5.3-flash"],
  zhipuai: ["glm-5.4", "glm-5.3-flash"],
  vercel: ["meta/muse-spark-1.1"],
  openrouter: [
    "anthropic/claude-opus-5.5",
    "anthropic/claude-sonnet-5.5",
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6.3-astra",
    "openai/gpt-6.2-sol",
    "openai/gpt-6.1-terra",
    "openai/gpt-6-luna",
    "x-ai/grok-4.7",
    "x-ai/grok-4.5",
    "moonshotai/kimi-k3.1-pro",
    "meta/muse-spark-1.1",
  ],
}
export const SONNET = "claude-sonnet-4-6"
export const OPUS = "claude-opus-4-5"
