import { describe, expect, test } from "bun:test"
import type { LanguageModelV2StreamPart } from "@ai-sdk/provider"
import z from "zod"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { SessionPrompt } from "../../src/session/prompt"
import { Tool } from "../../src/tool/tool"
import { ToolRegistry } from "../../src/tool/registry"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

type Finish = Extract<LanguageModelV2StreamPart, { type: "finish" }>
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
const finish = (finishReason: Finish["finishReason"]): Finish => ({ type: "finish", finishReason, usage })
const text: LanguageModelV2StreamPart = { type: "text-delta", id: "t", delta: "Answer." }
const call: LanguageModelV2StreamPart = { type: "tool-call", toolCallId: "c", toolName: "read", input: "{}" }
const error: LanguageModelV2StreamPart = { type: "error", error: new Error("late") }

async function pass(parts: LanguageModelV2StreamPart[], options: Parameters<typeof LLM.finishGuard>[0]) {
  const out: LanguageModelV2StreamPart[] = []
  const source = new ReadableStream<LanguageModelV2StreamPart>({
    start(controller) {
      parts.forEach((part) => controller.enqueue(part))
      controller.close()
    },
  })
  for await (const part of source.pipeThrough(LLM.finishGuard(options))) out.push(part)
  return out
}
const reason = (parts: LanguageModelV2StreamPart[]) => (parts.at(-1) as Finish).finishReason

describe("finishGuard", () => {
  test.each([
    ["a call with no finish reason stays blocked, even with usage", [call, finish("unknown")], "unknown"],
    ["text with no finish reason stays unknown", [text, finish("unknown")], "unknown"],
    ["an explicit abnormal finish stays blocked", [call, finish("other")], "other"],
    ["a truncated reply stays blocked", [call, finish("length")], "length"],
    ["a late error blocks a replayed tool-calls finish", [call, error, finish("tool-calls")], "error"],
    ["a late error blocks a missing finish reason", [call, error, finish("unknown")], "error"],
  ] as const)("%s", async (_name, parts, expected) => {
    expect(reason(await pass([...parts], { textOnly: false }))).toBe(expected)
  })

  test.each([
    ["runs a call with no finish reason", [call, finish("unknown")], "tool-calls"],
    ["runs a call whose adapter reports a missing reason as other", [call, finish("other")], "tool-calls"],
    ["still blocks a truncated call", [call, finish("length")], "length"],
    ["still blocks a call after an error", [call, error, finish("unknown")], "error"],
  ] as const)("a provider that opts out %s", async (_name, parts, expected) => {
    expect(reason(await pass([...parts], { textOnly: false, allowUnknownFinish: true }))).toBe(expected)
  })

  test("a text-only request keeps the answer and usage, and drops the call", async () => {
    expect(await pass([text, call, finish("tool-calls")], { textOnly: true })).toEqual([text, finish("stop")])
  })

  test.each(["length", "content-filter", "unknown", "other", "error"] as const)(
    "a text-only request does not hide that the answer ended with %s",
    async (ending) => {
      expect(await pass([text, call, finish(ending)], { textOnly: true })).toEqual([text, finish(ending)])
    },
  )

  test("a text-only request with only a tool call is an error, not an empty answer", async () => {
    const parts = await pass([call, finish("tool-calls")], { textOnly: true })
    expect(parts.map((part) => part.type)).toEqual(["error", "finish"])
    expect(parts.at(-1)).toEqual(finish("error"))
  })
})

const marker = "FINISH_GUARD_MAIN_REQUEST"
function chunk(delta: Record<string, unknown>, reason: string | null = null, counted = false) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-finish",
    object: "chat.completion.chunk",
    created: 1,
    model: STRESS_PROVIDER_MODEL,
    choices: [{ index: 0, delta, finish_reason: reason }],
    ...(counted ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}),
  })}\n\n`
}

/** The first reply calls the tool and ends as `ending` says; the next answers. */
async function run(ending: string, requireStreamCompletion?: boolean, npm?: string) {
  const seen = { requests: 0, runs: 0 }
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const main = JSON.stringify(await request.json()).includes(marker)
      const first = main && ++seen.requests === 1
      const body = first
        ? chunk({
            role: "assistant",
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "finish_fixture", arguments: "{}" } },
            ],
          }) + ending
        : chunk({ role: "assistant", content: "done" }) + chunk({}, "stop", true)
      return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    },
  })
  const base = stressProviderConfig(`${server.url.origin}/v1`)
  const provider = base.provider[STRESS_PROVIDER_ID]
  await using tmp = await tmpdir({
    git: true,
    config: {
      ...base,
      provider: {
        ...base.provider,
        [STRESS_PROVIDER_ID]: {
          ...provider,
          ...(npm ? { npm } : {}),
          options: {
            ...provider.options,
            ...(requireStreamCompletion === undefined ? {} : { requireStreamCompletion }),
          },
        },
      },
    },
  })
  return await Instance.provide({
    directory: tmp.path,
    init: async () => {
      await trustProject()
      await Provider.invalidate()
    },
    fn: async () => {
      await ToolRegistry.register(
        Tool.define("finish_fixture", {
          description: "Count one run",
          parameters: z.object({}),
          async execute() {
            seen.runs++
            return { title: "ok", output: "ok", metadata: {} }
          },
        }),
      )
      const session = await Session.create({
        title: "Finish guard",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      const outcome = await SessionPrompt.prompt({
        sessionID: session.id,
        model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
        agent: "research",
        delegation: false,
        system: marker,
        tools: { finish_fixture: true },
        parts: [{ type: "text", text: "Run the fixture once." }],
      })
      return { ...seen, error: outcome.info.role === "assistant" ? outcome.info.error : undefined }
    },
  })
}

const ENDINGS = [
  ["no finish reason and no usage", ""],
  ["no finish reason", chunk({}, null, true)],
  ["an unrecognized finish reason", chunk({}, "eos_token", true)],
] as const

test.each(ENDINGS)("a tool call does not run after %s, and the turn says why", async (_name, ending) => {
  const result = await run(ending)
  expect(result).toMatchObject({ requests: 1, runs: 0 })
  expect(result.error).toMatchObject({
    data: {
      message: expect.stringContaining("requireStreamCompletion"),
      metadata: { code: "provider_stream_incomplete" },
    },
  })
})

test.each(ENDINGS)("a provider that opts out runs the tool call after %s", async (_name, ending) => {
  expect(await run(ending, false)).toEqual({ requests: 2, runs: 1, error: undefined })
})

test("the opt-out works for an adapter that reports a missing finish reason as other", async () => {
  expect(await run("", false, "@openrouter/ai-sdk-provider")).toEqual({ requests: 2, runs: 1, error: undefined })
})

test("a tool call withheld because the provider reported an error is explained", async () => {
  const result = await run(chunk({}, "insufficient_system_resource", true), undefined, "@ai-sdk/deepseek")
  expect(result).toMatchObject({ requests: 1, runs: 0 })
  expect(result.error).toMatchObject({
    data: {
      message: expect.not.stringContaining("requireStreamCompletion"),
      metadata: { code: "provider_stream_incomplete" },
    },
  })
})

test("a provider that guarantees a final event runs nothing from a cut-off reply", async () => {
  const result = await run("", true)
  expect(result.runs).toBe(0)
  expect(result.error).toMatchObject({ data: { metadata: { code: "provider_stream_incomplete" } } })
})
