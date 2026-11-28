import { expect, test } from "bun:test"
import { generateText, tool } from "ai"
import z from "zod"
import { Instance } from "../../src/project/instance"
import { ModelsDev } from "../../src/provider/models"
import { Provider } from "../../src/provider/provider"
import { ProviderTransform } from "../../src/provider/transform"
import { tmpdir } from "../fixture/fixture"

test.each(["moonshotai", "openrouter"])("Kimi K3.1 Pro keeps the %s reasoning and token limits", (providerID) => {
  const router = providerID === "openrouter"
  const id = router ? "moonshotai/kimi-k3.1-pro" : "kimi-k3.1-pro"
  const source = ModelsDev.Provider.parse({ id: providerID, name: providerID, env: [], models: {} })
  const fresh = Provider.fromModelsDevProvider(source).models[id]
  expect(fresh.limit).toMatchObject({ context: 1_048_576, output: router ? 943_718 : 1_048_576 })
  expect(fresh.api.npm).toBe(router ? "@openrouter/ai-sdk-provider" : "@ai-sdk/openai-compatible")
  expect(fresh.capabilities.input).toMatchObject({ image: true, video: false })
  expect(Object.keys(fresh.variants ?? {})).toEqual(["low", "high", "max"])
  expect(ProviderTransform.smallOptions(fresh)).toEqual(
    router ? { reasoning: { effort: "low" } } : { reasoningEffort: "low" },
  )
  source.models[id] = {
    id,
    name: "Stale entry",
    release_date: "",
    attachment: false,
    reasoning: false,
    temperature: true,
    tool_call: false,
    options: {},
    limit: { context: 32768, output: 4096 },
    reasoning_options: [{ type: "effort", values: ["none"] }],
  }
  expect(Provider.fromModelsDevProvider(source).models[id]).toEqual(fresh)
})

test("Moonshot sends Kimi K3.1 Pro effort and replays reasoning next to the tool call", async () => {
  const requests: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.json())
      return Response.json({
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
      })
    },
  })
  await using tmp = await tmpdir({
    config: { provider: { moonshotai: { options: { apiKey: "fixture", baseURL: `${server.url}v1` } } } },
  })
  try {
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        Provider.invalidate()
        const model = await Provider.getModel("moonshotai", "kimi-k3.1-pro")
        await generateText({
          model: await Provider.getLanguage(model),
          messages: ProviderTransform.message(
            [
              { role: "user", content: "Use probe" },
              {
                role: "assistant",
                content: [
                  { type: "reasoning", text: "Check the result." },
                  { type: "tool-call", toolCallId: "test", toolName: "probe", input: {} },
                ],
              },
              {
                role: "tool",
                content: [
                  { type: "tool-result", toolCallId: "test", toolName: "probe", output: { type: "text", value: "42" } },
                ],
              },
            ],
            model,
            {},
          ),
          tools: { probe: tool({ inputSchema: z.object({}) }) },
          providerOptions: ProviderTransform.providerOptions(model, ProviderTransform.variants(model).high),
          maxRetries: 0,
        })
        expect(requests).toHaveLength(1)
        expect(requests[0]).toMatchObject({
          model: "kimi-k3.1-pro",
          reasoning_effort: "high",
          tool_choice: "auto",
          messages: [
            { role: "user" },
            { role: "assistant", reasoning_content: "Check the result.", tool_calls: [{ id: "test" }] },
            { role: "tool", tool_call_id: "test" },
          ],
        })
      },
    })
  } finally {
    Provider.invalidate()
    server.stop(true)
  }
})
