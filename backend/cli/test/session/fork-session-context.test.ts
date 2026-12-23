import { afterEach, expect, test } from "bun:test"
import { HarnessState } from "../../src/harness/state"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { Session } from "../../src/session"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionCacheKey } from "../../src/session/cache-key"
import { CodexAuthPlugin } from "../../src/plugin/codex"
import { tmpdir, trustProject } from "../fixture/fixture"

afterEach(() => HarnessState.reset())

const PROVIDER = "fork"
const MODEL = "fork-model"
type Body = { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }

function chunk(delta: Record<string, unknown>, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-fork",
    object: "chat.completion.chunk",
    created: 1,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } : {}),
  })}\n\n`
}

function startProvider() {
  const bodies: Body[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Body
      const title = JSON.stringify(body.messages).includes("title generator")
      if (!title) bodies.push(body)
      return new Response(
        `${chunk({ role: "assistant", content: title ? "A title" : "ANSWER" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      )
    },
  })
  return { server, bodies }
}

async function withProject(
  fn: (ask: (sessionID: string, text: string) => Promise<Body>) => Promise<void>,
  extra: Record<string, unknown> = {},
) {
  const provider = startProvider()
  try {
    await using tmp = await tmpdir({
      git: true,
      config: {
        model: `${PROVIDER}/${MODEL}`,
        small_model: `${PROVIDER}/${MODEL}`,
        default_agent: "research",
        enabled_providers: [PROVIDER],
        billing: { llm: "byok" as const },
        ...extra,
        provider: {
          [PROVIDER]: {
            name: "Fork fixture",
            npm: "@ai-sdk/openai-compatible",
            env: [],
            options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${provider.server.port}/v1` },
            models: { [MODEL]: { name: MODEL, tool_call: true, limit: { context: 128_000, output: 4_096 } } },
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
      fn: () =>
        fn(async (sessionID, text) => {
          await SessionPrompt.prompt({
            sessionID,
            model: { providerID: PROVIDER, modelID: MODEL },
            agent: "research",
            parts: [{ type: "text", text }],
          })
          return provider.bodies.at(-1)!
        }),
    })
  } finally {
    provider.server.stop(true)
  }
}

const text = (message: { content: unknown }) => JSON.stringify(message.content)

test("a fork repeats the parent's request, so the provider can serve the copied history from its cache", async () => {
  await withProject(async (ask) => {
    const parent = await Session.create({ title: "parent" })
    await ask(parent.id, "QUESTION:first")
    await ask(parent.id, "QUESTION:second")
    const fork = await Session.fork({ sessionID: parent.id })
    const next = await ask(parent.id, "QUESTION:parent")
    const forked = await ask(fork.id, "QUESTION:fork")

    // Same system prompt and tools, and the same copied history: every
    // message before the new request is byte-identical to the parent's.
    expect(JSON.stringify(forked.tools)).toBe(JSON.stringify(next.tools))
    const shared = next.messages.length - 1
    expect(forked.messages.slice(0, shared).map(text)).toEqual(next.messages.slice(0, shared).map(text))
    expect(text(forked.messages[1])).toContain(parent.id)
    expect(text(forked.messages[1])).not.toContain(fork.id)
    // The fork's own details follow its request, told as a change.
    expect(text(forked.messages[shared])).toContain("QUESTION:fork")
    const notice = forked.messages
      .slice(shared + 1)
      .map(text)
      .join("\n")
    expect(notice).toContain(fork.id)
  })
})

test("a fork that copies no message starts with its own details", async () => {
  await withProject(async (ask) => {
    const parent = await Session.create({ title: "parent" })
    await ask(parent.id, "QUESTION:first")
    const first = (await Session.messages({ sessionID: parent.id })).find((message) => message.info.role === "user")!
    const fork = await Session.fork({ sessionID: parent.id, messageID: first.info.id })
    const forked = await ask(fork.id, "QUESTION:fork")
    const all = forked.messages.map(text).join("\n")
    expect(all).toContain(fork.id)
    expect(all).not.toContain(parent.id)
  })
})

test("a fork records its origin and keeps the first conversation's cache key", async () => {
  await withProject(async (ask) => {
    const parent = await Session.create({ title: "parent" })
    await ask(parent.id, "QUESTION:first")
    const last = (await Session.messages({ sessionID: parent.id })).at(-1)!
    const fork = await Session.fork({ sessionID: parent.id, messageID: last.info.id })
    const again = await Session.fork({ sessionID: fork.id })
    expect(parent.forkedFrom).toBeUndefined()
    expect(parent.cacheKey).toBeUndefined()
    expect(fork.forkedFrom).toEqual({ sessionID: parent.id, messageID: last.info.id })
    expect(again.forkedFrom).toEqual({ sessionID: fork.id })
    // A fork of a fork still shares the first conversation's cache.
    expect(fork.cacheKey).toBe(parent.id)
    expect(again.cacheKey).toBe(parent.id)
    expect((await Session.get(again.id)).cacheKey).toBe(parent.id)
  })
})

test("a fork of a compacted conversation repeats the parent's request after the summary", async () => {
  await withProject(
    async (ask) => {
      const model = { providerID: PROVIDER, modelID: MODEL }
      const parent = await Session.create({ title: "parent" })
      await ask(parent.id, "QUESTION:first")
      await ask(parent.id, "QUESTION:second")
      await SessionCompaction.create({ sessionID: parent.id, agent: "research", model, auto: false, trigger: "manual" })
      await SessionPrompt.loop(parent.id)
      await ask(parent.id, "QUESTION:third")
      // Forked before the compaction: the copy has no summary, so it starts
      // with its own details rather than a request it never made.
      const carrier = (await Session.messages({ sessionID: parent.id })).find((message) =>
        message.parts.some((part) => part.type === "compaction"),
      )!
      const early = await Session.fork({ sessionID: parent.id, messageID: carrier.info.id })
      const fork = await Session.fork({ sessionID: parent.id })
      const next = await ask(parent.id, "QUESTION:parent")
      const forked = await ask(fork.id, "QUESTION:fork")
      const shared = next.messages.length - 1
      expect(JSON.stringify(next.messages)).toContain("QUESTION:third")
      expect(forked.messages.slice(0, shared).map(text)).toEqual(next.messages.slice(0, shared).map(text))
      expect(
        forked.messages
          .slice(shared + 1)
          .map(text)
          .join("\n"),
      ).toContain(fork.id)
      const before = await ask(early.id, "QUESTION:early")
      const all = before.messages.map(text).join("\n")
      expect(all).toContain(early.id)
      expect(all).not.toContain(parent.id)
    },
    { compaction: { tailTurns: 1 } },
  )
})

test("the cache key is read from the record the session module writes, and the ChatGPT route sends it", async () => {
  await withProject(async (ask) => {
    const parent = await Session.create({ title: "parent" })
    await ask(parent.id, "QUESTION:first")
    const fork = await Session.fork({ sessionID: parent.id })
    // If the helper's path and the session module's path ever differ, the
    // fork reads back its own id here and this fails, instead of the cache
    // silently going cold.
    expect(await SessionCacheKey.read(fork.id)).toBe(parent.id)
    expect(await SessionCacheKey.read(parent.id)).toBe(parent.id)
    expect(await SessionCacheKey.read("ses_missing")).toBe("ses_missing")
    const headers = (await CodexAuthPlugin())["chat.headers"]!
    const sent = async (sessionID: string) => {
      const output = { headers: {} as Record<string, string> }
      await headers({ sessionID, model: { providerID: "openai-codex" } } as never, output)
      return output.headers.session_id
    }
    expect(await sent(fork.id)).toBe(parent.id)
    expect(await sent(parent.id)).toBe(parent.id)
  })
})
