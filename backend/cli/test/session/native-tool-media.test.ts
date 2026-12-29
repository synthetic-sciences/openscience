import { expect, test } from "bun:test"
import { jsonSchema, tool } from "ai"
import { Agent } from "../../src/agent/agent"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { tmpdir, trustProject } from "../fixture/fixture"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const PDF = Buffer.from("%PDF-1.4 fixture").toString("base64")

// The native adapters read only the V2 "media" shape. SDK 6 renames it, which
// put null (Anthropic, OpenAI) or nothing (Google, xAI, Bedrock) on the wire.
const ROUTES = [
  { npm: "@ai-sdk/anthropic", model: "claude-sonnet-4-5", pdf: true },
  { npm: "@ai-sdk/openai", model: "gpt-5", pdf: true },
  { npm: "@ai-sdk/google", model: "gemini-3-pro", pdf: true },
  { npm: "@ai-sdk/xai", model: "grok-4.5", pdf: false },
  { npm: "@ai-sdk/amazon-bedrock", model: "anthropic.claude-sonnet-4-5", pdf: false },
]

test.each(ROUTES)("$npm sends a tool result's image and PDF", async (route) => {
  // Only the xai provider itself routes Grok to the Responses API, which takes images here.
  const provider = route.npm === "@ai-sdk/xai" ? "xai" : "native"
  const bodies: string[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push(await request.text())
      return Response.json({ error: { message: "captured" } }, { status: 400 })
    },
  })
  await using tmp = await tmpdir({
    git: true,
    config: {
      enabled_providers: [provider],
      billing: { llm: "byok" as const },
      provider: {
        [provider]: {
          name: "Native fixture",
          npm: route.npm,
          env: [],
          options: { apiKey: "local-only", region: "us-east-1", baseURL: server.url.origin },
          models: {
            [route.model]: {
              name: route.model,
              tool_call: true,
              attachment: true,
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
              limit: { context: 128_000, output: 4_096 },
            },
          },
        },
      },
    },
  })
  await Instance.provide({
    directory: tmp.path,
    init: async () => {
      await trustProject()
      await Provider.invalidate()
    },
    fn: async () => {
      const model = await Provider.getModel(provider, route.model)
      const agent = (await Agent.get("research"))!
      const sessionID = "ses_native_media"
      const user: MessageV2.User = {
        id: "msg_1",
        sessionID,
        role: "user",
        agent: agent.name,
        effort: "normal",
        time: { created: 1 },
        model: { providerID: model.providerID, modelID: model.id },
      }
      const attachment = (id: string, mime: string, data: string) => ({
        id,
        sessionID,
        messageID: "msg_2",
        type: "file" as const,
        mime,
        url: `data:${mime};base64,${data}`,
      })
      const history = [
        {
          info: user,
          parts: [{ id: "prt_1", sessionID, messageID: user.id, type: "text", text: "Read the figure." }],
        },
        {
          info: {
            id: "msg_2",
            sessionID,
            role: "assistant",
            parentID: user.id,
            providerID: provider,
            modelID: model.id,
          },
          parts: [
            {
              id: "prt_2",
              sessionID,
              messageID: "msg_2",
              type: "tool",
              callID: "call_figure",
              tool: "read",
              state: {
                status: "completed",
                input: { filePath: "figure.png" },
                output: "Read two files.",
                title: "figure",
                metadata: {},
                time: { start: 1, end: 2 },
                attachments: [
                  attachment("prt_3", "image/png", PNG),
                  ...(route.pdf ? [attachment("prt_4", "application/pdf", PDF)] : []),
                ],
              },
            },
          ],
        },
      ] as unknown as MessageV2.WithParts[]
      const stream = await LLM.stream({
        user,
        sessionID,
        model,
        agent,
        system: [],
        abort: new AbortController().signal,
        messages: await MessageV2.toModelMessages(history, model),
        // Bedrock drops tool history from a request that offers no tools.
        tools: { read: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }) }) },
        retries: 0,
      })
      for await (const _ of stream.fullStream);
    },
  })
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).toContain("Read two files.")
  expect(bodies[0]).toContain(PNG)
  if (route.pdf) expect(bodies[0]).toContain(PDF)
  expect(bodies[0]).not.toMatch(/,null[,\]]/)
})
