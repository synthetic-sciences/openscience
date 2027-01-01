import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-worker",
    object: "chat.completion.chunk",
    created: 1,
    model: STRESS_PROVIDER_MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
const sse = (body: string | ReadableStream) => new Response(body, { headers: { "content-type": "text/event-stream" } })

test("a worker that pauses for an update is saved as stopped, not as a provider error", async () => {
  let working = false
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { tools?: Array<{ function?: { name?: string } }> }
      if (body.tools?.some((tool) => tool.function?.name === "task")) {
        const args = { description: "Read the notes", prompt: "Read, then report.", subagent_type: "explore" }
        const call = { index: 0, id: "call_worker", type: "function" }
        return sse(
          chunk({ tool_calls: [{ ...call, function: { name: "task", arguments: JSON.stringify(args) } }] }, null) +
            chunk({}, "tool_calls") +
            "data: [DONE]\n\n",
        )
      }
      if (!body.tools?.length) return sse(`${chunk({ content: "Title" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`)
      working = true
      return sse(
        new ReadableStream({
          start: (controller) => controller.enqueue(new TextEncoder().encode(chunk({ content: "Reading." }, null))),
        }),
      )
    },
  })
  await using tmp = await tmpdir({
    git: true,
    config: { ...stressProviderConfig(`http://127.0.0.1:${server.port}/v1`), permission: { "*": "allow" } },
  })
  await Instance.provide({
    directory: tmp.path,
    init: trustProject,
    fn: async () => {
      const session = await Session.create({ title: "Worker pause" })
      const turn = SessionPrompt.prompt({
        sessionID: session.id,
        model: { providerID: STRESS_PROVIDER_ID, modelID: STRESS_PROVIDER_MODEL },
        agent: "research",
        delegation: true,
        parts: [{ type: "text", text: "Delegate the reading." }],
      })
      for (let n = 0; n < 400 && !working; n++) await Bun.sleep(25)
      expect(working).toBe(true)

      await SessionPrompt.pauseForRestart()
      await turn
      const part = (await Session.messages({ sessionID: session.id }))
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.tool === "task")
      if (part?.type !== "tool" || part.state.status !== "completed") throw new Error(JSON.stringify(part))
      expect(part.state.metadata).toMatchObject({ outcome: "partial", stopReason: "cancelled" })
      expect(part.state.output).not.toContain("provider error")
    },
  })
}, 30_000)
