import { expect, test } from "bun:test"
import type { ModelMessage } from "ai"
import type { Provider } from "../../src/provider/provider"
import { ProviderTransform } from "../../src/provider/transform"

// A paper's text cut at 24,000 characters ended inside "𝑢" (two UTF-16 units).
// Codex refuses a request holding half a character, and the transcript repeats
// it on every later request, the compaction included.
const half = "𝑑𝑚𝑟𝑢 = ℓ𝑚𝑢".slice(0, -1)

const model = {
  id: "gpt-6-luna",
  providerID: "openai-codex",
  api: { id: "gpt-6-luna", npm: "@ai-sdk/openai", url: "https://api.openai.com/v1" },
  capabilities: { attachment: true, input: { text: true, image: true, audio: false, video: false, pdf: true } },
} as unknown as Provider.Model

test("no request carries half a character, wherever the transcript holds one", () => {
  expect(half.isWellFormed()).toBe(false)
  const messages = [
    { role: "system", content: half },
    { role: "user", content: [{ type: "text", text: half }] },
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read", input: { nested: [half] } }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "read",
          output: { type: "content", value: [{ type: "text", text: half }] },
        },
      ],
    },
  ] as ModelMessage[]
  const sent = JSON.stringify(ProviderTransform.message(messages, model, {}))
  expect(sent).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i)
  expect(sent.match(/ℓ𝑚\ufffd/gu)).toHaveLength(4)
})

test("whole characters are sent unchanged", () => {
  const text = "𝑑𝑚𝑟𝑢 = ℓ𝑚𝑢 🧪"
  const sent = ProviderTransform.message([{ role: "user", content: [{ type: "text", text }] }], model, {})
  expect(JSON.stringify(sent)).toContain(text)
})
