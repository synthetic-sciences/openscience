import { expect, test } from "bun:test"
import { generateText, tool } from "ai"
import z from "zod"
import { Instance } from "../../src/project/instance"
import { ModelsDev } from "../../src/provider/models"
import { Provider } from "../../src/provider/provider"
import { ProviderTransform } from "../../src/provider/transform"
import { tmpdir } from "../fixture/fixture"

const models = [
  ["anthropic", "claude-sonnet-5-5", "between-tools", "high"],
  ["anthropic", "claude-haiku-5-5", "none", "medium"],
  ["openrouter", "anthropic/claude-sonnet-5.5", undefined, "high"],
  ["openrouter", "anthropic/claude-haiku-5.5", "none", "medium"],
] as const

test.each(models)(
  "%s/%s supplies its reviewed contract with a missing or stale catalog",
  (providerID, id, reduced, effort) => {
    const source = ModelsDev.Provider.parse({ id: providerID, name: providerID, env: [], models: {} })
    const fresh = Provider.fromModelsDevProvider(source).models[id]
    expect(fresh.limit).toMatchObject({ context: 1_000_000, output: 128_000 })
    expect(fresh.api.npm).toBe(providerID === "anthropic" ? "@ai-sdk/anthropic" : "@openrouter/ai-sdk-provider")
    expect(Object.keys(fresh.variants ?? {})).toEqual([
      ...(reduced ? [reduced] : []),
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
    expect(fresh.reasoningOptions?.[0].default).toBe(effort)
    expect(fresh.capabilities).toMatchObject({ reasoning: true, toolcall: true, temperature: false })
    expect(fresh.modes?.fast).toBeUndefined()
    if (id.includes("haiku")) {
      expect(fresh.cost).toMatchObject({
        input: 0.1,
        output: 0.5,
        cache: { read: 0.01, write: 0.125 },
        tiers: [{ threshold: 100_000, input: 0.5, output: 2.5, cache: { read: 0.05, write: 0.625 } }],
      })
    } else {
      expect(fresh.cost).toMatchObject({ input: 2, output: 10, cache: { read: 0.1, write: 2.5 } })
    }

    source.models[id] = {
      id,
      name: "older snapshot",
      release_date: "",
      attachment: false,
      reasoning: false,
      temperature: true,
      tool_call: false,
      limit: { context: 32_000, output: 1_024 },
      experimental: { modes: { fast: { provider: { body: { speed: "fast" } } } } },
      options: {},
    }
    expect(Provider.fromModelsDevProvider(source).models[id]).toEqual(fresh)
  },
)

test.each(models)(
  "%s/%s sends the selected effort and a usable small-task request",
  async (providerID, id, reduced, defaultEffort) => {
    const requests: Record<string, unknown>[] = []
    const native = providerID === "anthropic"
    const haiku = id.includes("haiku")
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = await request.json()
        requests.push(body)
        const forced = body.tool_choice?.type === "any"
        return Response.json(
          native
            ? {
                type: "message",
                id: "msg_fixture",
                model: id,
                role: "assistant",
                stop_reason: forced ? "tool_use" : "end_turn",
                content: forced
                  ? [{ type: "tool_use", id: "toolu_probe", name: "probe", input: {} }]
                  : [{ type: "text", text: "ok" }],
                usage: { input_tokens: 10, output_tokens: 1 },
              }
            : { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] },
        )
      },
    })
    await using tmp = await tmpdir({
      config: {
        billing: { llm: "byok" },
        provider: { [providerID]: { options: { apiKey: "fixture", baseURL: `${server.url}v1` } } },
      },
    })
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const model = await Provider.getModel(providerID, id)
          const language = await Provider.getLanguage(model)
          const variants = ProviderTransform.variants(model)
          const options = ProviderTransform.options({ model, sessionID: "fixture" })
          const send = (options: Record<string, unknown>, forced = false) =>
            generateText({
              model: language,
              prompt: "Use the probe.",
              tools: { probe: tool({ inputSchema: z.object({}) }) },
              toolChoice: forced ? "required" : "auto",
              providerOptions: ProviderTransform.providerOptions(model, options),
              ...(native ? { temperature: 0.4, topP: 0.8, topK: 8 } : {}),
              maxRetries: 0,
            })
          await send(options)
          await send(variants.max)
          await send(ProviderTransform.smallOptions(model))
          if (native) {
            const thinking = {
              type: "adaptive",
              display: "summarized",
              block_binding: { prefix_mismatch_behavior: "drop_block" },
            }
            expect(requests[0]).toMatchObject({
              model: id,
              thinking,
              output_config: { effort: defaultEffort },
              tool_choice: { type: "auto" },
            })
            expect(requests[1]).toMatchObject({ model: id, thinking, output_config: { effort: "max" } })
            await send(variants[reduced!])
            for (const body of requests.slice(2)) {
              expect(body.thinking).toEqual({ type: haiku ? "disabled" : "between_tools" })
              expect(body.output_config).toEqual({ effort: "low" })
            }
            for (const body of requests)
              for (const param of ["temperature", "top_k", "top_p"]) expect(body[param]).toBeUndefined()
            if (haiku) {
              const result = await send(options, true)
              expect(result.toolCalls[0]?.toolName).toBe("probe")
              expect(requests.at(-1)?.tool_choice).toMatchObject({ type: "any" })
            } else {
              await expect(send(options, true)).rejects.toThrow("does not support forced tool selection")
            }
          } else {
            expect(requests[0]).toMatchObject({ model: id, reasoning: { effort: defaultEffort }, tool_choice: "auto" })
            expect(requests[1]?.reasoning).toMatchObject({ effort: "max" })
            expect(requests[2]?.reasoning).toEqual(haiku ? { enabled: false } : { effort: "low" })
          }
        },
      })
    } finally {
      Provider.invalidate()
      server.stop(true)
    }
  },
)
