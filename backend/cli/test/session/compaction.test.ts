import { describe, expect, test } from "bun:test"
import path from "path"
import { existsSync } from "node:fs"
import { SessionCompaction } from "../../src/session/compaction"
import { Config } from "../../src/config/config"
import { Token } from "../../src/util/token"
import { Instance } from "../../src/project/instance"
import { Log } from "../../src/util/log"
import { tmpdir } from "../fixture/fixture"
import { Session } from "../../src/session"
import type { Provider } from "../../src/provider/provider"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionFilesystem } from "../../src/session/filesystem"
import { Identifier } from "../../src/id/id"
import { SessionLoopState } from "../../src/session/loop-state"
import { Bus } from "../../src/bus"

Log.init({ print: false })

function createModel(opts: {
  context: number
  output: number
  input?: number
  cost?: Provider.Model["cost"]
}): Provider.Model {
  return {
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: {
      context: opts.context,
      input: opts.input,
      output: opts.output,
    },
    cost: opts.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: "@ai-sdk/anthropic" },
    options: {},
  } as Provider.Model
}

async function withSession<T>(directory: string, fn: (session: Session.Info) => Promise<T>) {
  return Instance.provide({
    directory,
    fn: async () => {
      const session = await Session.create({})
      return fn(session).finally(() => Session.remove(session.id))
    },
  })
}

async function finishSummary(input: {
  session: Session.Info
  carrier: MessageV2.User
  text: string
  step?: number
  finish?: string
}) {
  const id = await MessageV2.nextMessageID(input.session.id)
  const message = await Session.updateMessage({
    id,
    sessionID: input.session.id,
    parentID: input.carrier.id,
    role: "assistant",
    time: { created: Date.now(), completed: Date.now() },
    mode: "compaction",
    agent: "compaction",
    path: { cwd: Instance.worktree, root: Instance.worktree },
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: "test-model",
    providerID: "test",
    internal: { step: input.step ?? 1 },
    finish: input.finish ?? "stop",
    summary: true,
  })
  await Session.updatePart({
    id: Identifier.ascending("part"),
    messageID: message.id,
    sessionID: input.session.id,
    type: "text",
    text: input.text,
  })
  return message
}

describe("session.compaction.isOverflow", () => {
  test("returns true when token count exceeds usable context", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(true)
      },
    })
  })

  test("returns false when token count within usable context", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 200_000, output: 32_000 })
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
      },
    })
  })

  test("includes cache.read in token count", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 50_000, output: 10_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(true)
      },
    })
  })

  test("respects input limit for input caps", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        const tokens = { input: 271_000, output: 1_000, reasoning: 0, cache: { read: 2_000, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(true)
      },
    })
  })

  test("returns false when input/output are within input caps", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 400_000, input: 272_000, output: 128_000 })
        // Count 180k is below the 272k input cap minus the automatic 20k reserve.
        const tokens = { input: 150_000, output: 20_000, reasoning: 0, cache: { read: 10_000, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
      },
    })
  })

  test("returns false when output within limit with input caps", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 200_000, input: 120_000, output: 10_000 })
        const tokens = { input: 50_000, output: 9_999, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
      },
    })
  })

  test("uses 128k fallback context when model reports context limit 0", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 0, output: 32_000 })
        // Fallback usable = 128_000 - 32_000 = 96_000; count = 110_000.
        const tokens = { input: 100_000, output: 10_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(true)
      },
    })
  })

  test("fallback context does not over-trigger when usage is small", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 0, output: 32_000 })
        // Fallback usable = 96_000; count = 35_000.
        const tokens = { input: 30_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
      },
    })
  })

  test("returns false when compaction.auto is disabled", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(
          path.join(dir, "openscience.json"),
          JSON.stringify({
            compaction: { auto: false },
          }),
        )
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 75_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
      },
    })
  })

  test("ignores a saved percentage and keeps context until the automatic budget is reached", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "openscience.json"), JSON.stringify({ compaction: { threshold: 0.5 } }))
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        // The old 50% preference and 75% default would both compact at 60k.
        const tokens = { input: 55_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
        expect(await SessionCompaction.isOverflow({ tokens: { ...tokens, input: 63_000 }, model })).toBe(true)
      },
    })
  })

  test("reserves response capacity for separate input limits and small models", () => {
    expect(
      SessionCompaction.usableContext(createModel({ context: 400_000, input: 272_000, output: 128_000 }), {}),
    ).toEqual({
      context: 400_000,
      usable: 252_000,
    })
    expect(
      SessionCompaction.usableContext(createModel({ context: 100_000, input: 90_000, output: 8_000 }), {}),
    ).toEqual({
      context: 100_000,
      usable: 82_000,
    })
    expect(SessionCompaction.usableContext(createModel({ context: 8_000, input: 4_000, output: 32_000 }), {})).toEqual({
      context: 8_000,
      usable: 2_000,
    })
  })

  test("counts cache writes once and compacts exactly at the automatic capacity", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        const tokens = { input: 40_000, output: 5_000, reasoning: 4_000, cache: { read: 10_000, write: 12_999 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
        expect(
          await SessionCompaction.isOverflow({ tokens: { ...tokens, cache: { read: 10_000, write: 13_000 } }, model }),
        ).toBe(true)
      },
    })
  })

  test("a caller-selected smaller context remains the automatic compaction boundary", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 200_000, output: 32_000 })
        const tokens = { input: 63_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
        expect(await SessionCompaction.isOverflow({ tokens, model, context: 100_000 })).toBe(true)
        expect(SessionCompaction.usableContext(model, {}, 100_000)).toEqual({ context: 100_000, usable: 68_000 })
        expect(SessionCompaction.usableContext(model, {}, 400_000)).toEqual({ context: 200_000, usable: 168_000 })
      },
    })
  })

  test("compaction uses the subscription route's default unless a turn selects its full window", () => {
    const model = {
      ...createModel({ context: 872_000, output: 128_000 }),
      contextOptions: [500_000, 872_000],
      contextDefault: 500_000,
    }
    expect(SessionCompaction.usableContext(model, {}).context).toBe(500_000)
    expect(SessionCompaction.usableContext(model, {}, 872_000).context).toBe(872_000)
    expect(SessionCompaction.usableContext(model, {}, undefined, { tiers: false }).context).toBe(872_000)
  })

  test("a model priced in tiers budgets its context at the first boundary unless the turn names the window", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const astra = createModel({
          context: 1_050_000,
          input: 922_000,
          output: 128_000,
          cost: {
            input: 10,
            output: 50,
            cache: { read: 1, write: 12.5 },
            tiers: [{ threshold: 272_000, input: 20, output: 75, cache: { read: 2, write: 25 } }],
          },
        })
        // The default budget stops at the boundary; the window itself is still
        // what one request may hold.
        expect(SessionCompaction.usableContext(astra, {}).context).toBe(272_000)
        expect(SessionCompaction.usableContext(astra, {}, undefined, { tiers: false }).context).toBe(1_050_000)
        // Naming the full window, or any cap, is honoured as before.
        expect(SessionCompaction.usableContext(astra, {}, 1_050_000).context).toBe(1_050_000)
        expect(SessionCompaction.usableContext(astra, {}, 100_000).context).toBe(100_000)
        // Compaction fires a little before the boundary, not at the window.
        const tokens = { input: 250_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model: astra })).toBe(true)
        expect(await SessionCompaction.isOverflow({ tokens, model: astra, context: 1_050_000 })).toBe(false)
        // A tier that is not dearer is no boundary; a flat catalog keeps its window.
        const flat = createModel({ context: 1_050_000, output: 128_000 })
        expect(SessionCompaction.usableContext(flat, {}).context).toBe(1_050_000)
        const same = createModel({
          context: 1_050_000,
          output: 128_000,
          cost: {
            input: 10,
            output: 50,
            cache: { read: 1, write: 12.5 },
            tiers: [{ threshold: 272_000, input: 10, output: 50, cache: { read: 1, write: 12.5 } }],
          },
        })
        expect(SessionCompaction.usableContext(same, {}).context).toBe(1_050_000)
      },
    })
  })

  test("usable capacity stays positive and within known and selected limits", () => {
    for (const context of [1, 2, 8_000, 128_000, 1_000_000]) {
      for (const output of [0, 1, 4_096, 32_000, 128_000]) {
        for (const input of [undefined, 1, 4_000, context, context * 2]) {
          for (const requested of [undefined, 1, 8_000, context * 2]) {
            const budget = SessionCompaction.usableContext(createModel({ context, input, output }), {}, requested)
            expect(budget.usable).toBeGreaterThan(0)
            expect(budget.usable).toBeLessThanOrEqual(Math.min(context, input ?? context, requested ?? context))
          }
        }
      }
    }
  })

  test("invalid provider limits use safe defaults and invalid caller context is rejected", () => {
    for (const invalid of [-1, 0, 0.5, NaN, Infinity]) {
      expect(SessionCompaction.usableContext(createModel({ context: 128_000, output: invalid }), {})).toEqual({
        context: 128_000,
        usable: 96_000,
      })
      expect(SessionCompaction.usableContext(createModel({ context: invalid, output: 32_000 }), {})).toEqual({
        context: 128_000,
        usable: 96_000,
      })
      expect(
        SessionCompaction.usableContext(createModel({ context: 128_000, input: invalid, output: 32_000 }), {}),
      ).toEqual({ context: 128_000, usable: 96_000 })
      expect(() =>
        SessionCompaction.usableContext(createModel({ context: 128_000, output: 32_000 }), {}, invalid),
      ).toThrow("positive whole number")
    }
  })

  test("a stale config.compaction.warn_tokens is ignored and never changes the overflow trigger", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "openscience.json"), JSON.stringify({ compaction: { warn_tokens: 1_000 } }))
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const model = createModel({ context: 100_000, output: 32_000 })
        // Usable = 68_000; count = 40_000 stays within the automatic budget even
        // though the retired key names a far smaller number.
        const tokens = { input: 35_000, output: 5_000, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens, model })).toBe(false)
        expect((await Config.get()).compaction).not.toHaveProperty("warn_tokens")
      },
    })
  })

  test("respects config.compaction.fallbackContext for context=0 models", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "openscience.json"), JSON.stringify({ compaction: { fallbackContext: 8_000 } }))
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // Context 0 uses fallback 8_000 minus output reserve 2_000 = usable 6_000.
        const model = createModel({ context: 0, output: 2_000 })
        const over = { input: 6_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens: over, model })).toBe(true)
        const under = { input: 3_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens: under, model })).toBe(false)
      },
    })
  })

  test("does not compact every turn when the window is smaller than the output reserve", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // context 8k, output limit 0 → the 32k default output cap would exceed the
        // whole window, making `context - output` negative and isOverflow true for
        // ANY count (compact every turn). The reserve is capped at half (4k) → usable
        // 4k, and the automatic trigger is 4k.
        const model = createModel({ context: 8_000, output: 0 })
        const small = { input: 500, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens: small, model })).toBe(false)
        const large = { input: 5_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
        expect(await SessionCompaction.isOverflow({ tokens: large, model })).toBe(true)
      },
    })
  })
})

describe("session.compaction circuit breaker", () => {
  const ineffective = (sid: string) =>
    SessionCompaction.noteCompaction({ sessionID: sid, before: 100_000, reclaimed: 1_000 }) // 1%

  test("trips after N consecutive ineffective (<10%) compactions", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sid = "ses_a"
        expect(SessionCompaction.breakerTripped(sid)).toBe(false)
        ineffective(sid)
        ineffective(sid)
        expect(SessionCompaction.breakerTripped(sid)).toBe(false) // 2 < limit
        const last = ineffective(sid)
        expect(last.tripped).toBe(true) // 3rd trips
        expect(SessionCompaction.breakerTripped(sid)).toBe(true)
      },
    })
  })

  test("an effective compaction resets the counter", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sid = "ses_b"
        ineffective(sid)
        ineffective(sid)
        SessionCompaction.noteCompaction({ sessionID: sid, before: 100_000, reclaimed: 50_000 }) // 50% effective
        ineffective(sid)
        expect(SessionCompaction.breakerTripped(sid)).toBe(false) // counter was reset
      },
    })
  })

  test("exactly 10% reclaim counts as effective", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sid = "ses_c"
        const r = SessionCompaction.noteCompaction({ sessionID: sid, before: 100_000, reclaimed: 10_000 })
        expect(r.tripped).toBe(false)
      },
    })
  })

  test("an unknown `before` does not increment the counter", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sid = "ses_d"
        ineffective(sid)
        ineffective(sid)
        SessionCompaction.noteCompaction({ sessionID: sid, before: 0, reclaimed: 0 }) // unmeasurable → no-op
        SessionCompaction.noteCompaction({ sessionID: sid, before: undefined, reclaimed: 5 })
        expect(SessionCompaction.breakerTripped(sid)).toBe(false) // still only 2 ineffective
        ineffective(sid)
        expect(SessionCompaction.breakerTripped(sid)).toBe(true) // now 3
      },
    })
  })

  test("resetBreaker clears a tripped session", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sid = "ses_e"
        ineffective(sid)
        ineffective(sid)
        ineffective(sid)
        expect(SessionCompaction.breakerTripped(sid)).toBe(true)
        SessionCompaction.resetBreaker(sid)
        expect(SessionCompaction.breakerTripped(sid)).toBe(false)
      },
    })
  })
})

describe("util.token.estimate", () => {
  test("estimates tokens from text (4 chars per token)", () => {
    const text = "x".repeat(4000)
    expect(Token.estimate(text)).toBe(1000)
  })

  test("estimates tokens from larger text", () => {
    const text = "y".repeat(20_000)
    expect(Token.estimate(text)).toBe(5000)
  })

  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })

  test("does not estimate multilingual prompts as sparse English text", () => {
    expect(Token.estimate("你好世界")).toBe(4)
    expect(Token.estimate("abcd你")).toBe(2)
    expect(Token.estimate("😀")).toBe(2)
  })
})

describe("session.getUsage", () => {
  test("normalizes standard usage to token format", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
      },
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(500)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
  })

  test("extracts cached tokens to cache.read", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        cachedInputTokens: 200,
      },
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("handles anthropic cache write metadata", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
      },
      metadata: {
        anthropic: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.cache.write).toBe(300)
  })

  test("does not subtract cached tokens for anthropic provider", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        cachedInputTokens: 200,
      },
      metadata: {
        anthropic: {},
      },
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("handles reasoning tokens", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        reasoningTokens: 100,
      },
    })

    expect(result.tokens.reasoning).toBe(100)
  })

  test("handles undefined optional values gracefully", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
    })

    expect(result.tokens.input).toBe(0)
    expect(result.tokens.output).toBe(0)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
    expect(Number.isNaN(result.cost)).toBe(false)
  })

  test("calculates cost correctly", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 3,
        output: 15,
        cache: { read: 0.3, write: 3.75 },
      },
    })
    const result = Session.getUsage({
      model,
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        totalTokens: 1_100_000,
      },
    })

    expect(result.cost).toBe(3 + 1.5)
  })
})

describe("session.compaction.previousSummary", () => {
  const asstSummary = (
    id: string,
    text: string,
    input?: { finish?: string; error?: MessageV2.Assistant["error"] },
  ): MessageV2.WithParts =>
    ({
      info: {
        id,
        sessionID: "s",
        role: "assistant",
        summary: true,
        finish: input?.finish ?? "stop",
        error: input?.error,
        parentID: "p",
        modelID: "m",
        providerID: "p",
        mode: "",
        agent: "compaction",
        path: { cwd: "/", root: "/" },
        cost: 0,
        time: { created: 0 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [{ id: "t", sessionID: "s", messageID: id, type: "text", text } as unknown as MessageV2.Part],
    }) as unknown as MessageV2.WithParts
  const userMsg = (id: string): MessageV2.WithParts =>
    ({
      info: {
        id,
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
      },
      parts: [{ id: "u", sessionID: "s", messageID: id, type: "text", text: "hi" } as unknown as MessageV2.Part],
    }) as unknown as MessageV2.WithParts

  test("returns the newest summary message's text", () => {
    const msgs = [asstSummary("a1", "OLD HANDOFF"), userMsg("u1"), asstSummary("a2", "NEW HANDOFF")]
    expect(SessionCompaction.previousSummary(msgs)).toBe("NEW HANDOFF")
  })
  test("returns undefined when there is no prior summary", () => {
    expect(SessionCompaction.previousSummary([userMsg("u1")])).toBeUndefined()
  })
  test("ignores truncated and failed summaries when selecting a prior handoff", () => {
    const msgs = [
      asstSummary("a1", "LAST VERIFIED HANDOFF"),
      asstSummary("a2", "TRUNCATED HANDOFF", { finish: "length" }),
      asstSummary("a3", "FAILED HANDOFF", {
        error: { name: "UnknownError", data: { message: "summary rejected" } },
      }),
    ]
    expect(SessionCompaction.previousSummary(msgs)).toBe("LAST VERIFIED HANDOFF")
  })
})

describe("session.compaction.buildHandoffPrompt", () => {
  test("no prior summary → create prompt with the section structure", () => {
    const p = SessionCompaction.buildHandoffPrompt({})
    expect(p).toContain("## Objective")
    expect(p).toContain("### Delegated evidence")
    expect(p).toContain("Preserve this even when the original Task output was reduced")
    expect(p).not.toContain("<previous-summary>")
  })
  test("prior summary → update prompt embeds it and says update-not-regenerate", () => {
    const p = SessionCompaction.buildHandoffPrompt({ previousSummary: "PRIOR TEXT" })
    expect(p).toContain("<previous-summary>")
    expect(p).toContain("PRIOR TEXT")
    expect(p.toLowerCase()).toContain("update")
    expect(p).toContain("## Objective")
  })
  test("focus is appended in both branches", () => {
    expect(SessionCompaction.buildHandoffPrompt({ focus: "the deploy" })).toContain("the deploy")
    expect(SessionCompaction.buildHandoffPrompt({ previousSummary: "x", focus: "the deploy" })).toContain("the deploy")
  })
  test("the requests the head never reaches are quoted, the newest named as the Objective, in both branches", () => {
    const fresh = SessionCompaction.buildHandoffPrompt({ requests: ["Train the best churn model."] })
    expect(fresh).toContain("<newest-request>\nTrain the best churn model.\n</newest-request>")
    expect(fresh).toContain("the Objective IS the newest request")
    expect(fresh.indexOf("<newest-request>")).toBeLessThan(fresh.indexOf("## Objective"))
    const update = SessionCompaction.buildHandoffPrompt({
      previousSummary: "PRIOR",
      requests: ["Train the best churn model."],
    })
    expect(update).toContain("<previous-summary>")
    expect(update).toContain("replace any earlier Objective with it")
    // Prompts queued during one provider turn are all still waiting.
    const queued = SessionCompaction.buildHandoffPrompt({ requests: ["First ask.", "Second ask."] })
    expect(queued).toContain("2 newest requests")
    expect(queued.indexOf("First ask.")).toBeLessThan(queued.indexOf("Second ask."))
    expect(SessionCompaction.buildHandoffPrompt({ requests: ["  "] })).not.toContain("<newest-request>")
    expect(SessionCompaction.buildHandoffPrompt({})).not.toContain("<newest-request>")
  })
  test("a quoted request is an excerpt: the opening ask and the closing lines, never an attached dataset", () => {
    const message = {
      info: { id: "u", role: "user" },
      parts: [
        {
          id: "p1",
          messageID: "u",
          sessionID: "s",
          type: "text",
          text: `Fit the model.\n${"x".repeat(50_000)}\nReport AP.`,
        },
        { id: "p2", messageID: "u", sessionID: "s", type: "text", text: "ignored", ignored: true },
        { id: "p3", messageID: "u", sessionID: "s", type: "text", text: "synthetic", synthetic: true },
      ],
    } as unknown as MessageV2.WithParts
    const excerpt = SessionCompaction.requestText(message)
    expect(excerpt.length).toBeLessThan(SessionCompaction.REQUEST_EXCERPT_CHARS + 100)
    expect(excerpt.startsWith("Fit the model.")).toBe(true)
    expect(excerpt.endsWith("Report AP.")).toBe(true)
    expect(excerpt).toContain("characters omitted")
    expect(excerpt).not.toContain("ignored")
    expect(excerpt).not.toContain("synthetic")
    expect(SessionCompaction.requestText({ ...message, parts: message.parts.slice(1) })).toBe("")
  })
  test("the omitted count is the characters the excerpt really drops, tail and trimmed whitespace included", () => {
    // The excerpt is the kept head, a marker line, and the kept tail. Whatever the
    // marker line reports plus whatever the excerpt still quotes has to add back up
    // to the request: the count is the summarizer's only evidence of the request size.
    const quoted = (request: string, max?: number) => {
      const excerpt = SessionCompaction.requestText(
        { info: { id: "u", role: "user" }, parts: [{ type: "text", text: request }] } as unknown as MessageV2.WithParts,
        max,
      )
      const lines = excerpt.split("\n")
      const marker = lines.findIndex((line) => line.includes("characters omitted"))
      // The newlines around the marker belong to the excerpt, not to the request.
      const kept = lines.slice(0, marker).join("\n") + lines.slice(marker + 1).join("\n")
      const omitted = Number(lines[marker].match(/([\d,]+) characters omitted/)?.[1].replace(/,/g, ""))
      return { omitted, total: kept.length + omitted, request: request.length }
    }
    // Both cuts land inside a run of x, so the trims drop nothing and the count is
    // the whole request less the head and the tail, not less the head alone.
    const plain = `Fit the model.\n${"x".repeat(50_000)}\nReport AP.`
    expect(quoted(plain)).toEqual({ omitted: 48_026, total: 50_026, request: 50_026 })
    // Whitespace lands on both cut boundaries, so the honest count is neither the
    // request less max nor the request less the head: trimEnd drops 4 at the head
    // and trimStart drops 200 at the tail, on top of the tail itself.
    const padded = `${"H".repeat(1496)}    ${"b".repeat(50_000)}${" ".repeat(600)}${"T".repeat(300)}`
    expect(quoted(padded)).toEqual({ omitted: 50_604, total: 52_400, request: 52_400 })
    // A request that fits is quoted whole, with no marker to miscount.
    expect(
      SessionCompaction.requestText({
        info: { id: "u", role: "user" },
        parts: [{ type: "text", text: "Train the model." }],
      } as unknown as MessageV2.WithParts),
    ).toBe("Train the model.")
  })
})

test("a tiny request excerpt keeps only the requested characters", () => {
  const message = {
    info: { id: "u", role: "user" },
    parts: [{ type: "text", text: "abcdef" }],
  } as unknown as MessageV2.WithParts
  expect(SessionCompaction.requestText(message, 0)).toBe("")
  for (const max of [1, 2, 3]) {
    expect(SessionCompaction.requestText(message, max)).toBe(
      `${"abcdef".slice(0, max)}\n[… ${6 - max} characters omitted …]\n`,
    )
  }
})

describe("session.compaction.persistHandoff", () => {
  test("the compaction carrier preserves prior controls and applies explicit command controls", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const source = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "build",
        model: { providerID: "test", modelID: "test-model" },
        effort: "normal",
        tools: { task: false },
        delegation: false,
        variant: "careful",
        context: 128_000,
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: source.id,
        sessionID: session.id,
        type: "text",
        text: "preserve my controls",
      })
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "build",
        model: { providerID: "test", modelID: "test-model" },
        effort: "ultra",
        delegation: true,
        auto: false,
        handoffFile: "",
      })
      const messages = await Session.messages({ sessionID: session.id })
      const marker = messages.flatMap((message) => message.parts).find((part) => part.type === "compaction")
      const carrier = messages.find((message) => message.parts.includes(marker!))
      expect(marker?.type).toBe("compaction")
      if (marker?.type !== "compaction") throw new Error("missing compaction marker")
      expect(marker.handoffFile).toBe("")
      expect(carrier?.info.role).toBe("user")
      if (carrier?.info.role !== "user") throw new Error("missing compaction carrier")
      expect(carrier.info.internal).toEqual({
        type: "compaction",
        auto: false,
        epoch: carrier.info.id,
        transaction: carrier.info.id,
        handoffFile: "",
      })
      expect(carrier.info.tools).toEqual({ task: false })
      expect(carrier.info.effort).toBe("ultra")
      expect(carrier.info.delegation).toBe(true)
      expect(carrier.info.variant).toBe("careful")
      expect(carrier.info.context).toBe(128_000)
    })
  })

  test("ordinary and automatic compaction never create project handoff files", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionCompaction.persistHandoff({
        root: tmp.path,
        sessionID: session.id,
        summary: "durable transcript summary",
        file: undefined,
      })
    })

    expect(existsSync(path.join(tmp.path, ".openscience", "handoffs"))).toBe(false)
  })

  test("an explicit handoff with no path writes the managed per-session file", async () => {
    await using tmp = await tmpdir()
    const dir = path.join(tmp.path, ".openscience", "handoffs")
    // Asserted while the conversation exists: deleting it removes this file.
    await withSession(tmp.path, async (session) => {
      await SessionCompaction.persistHandoff({
        root: tmp.path,
        sessionID: session.id,
        summary: "handoff body",
        file: "",
      })
      expect(await Bun.file(path.join(dir, `${session.id}.md`)).text()).toBe("handoff body\n")
      expect(await Bun.file(path.join(dir, ".gitignore")).text()).toBe("*\n")
    })
  })

  test("deleting the conversation removes its managed handoff file; a file named for /handoff stays", async () => {
    await using tmp = await tmpdir()
    const dir = path.join(tmp.path, ".openscience", "handoffs")
    const sessionID = await withSession(tmp.path, async (session) => {
      await SessionCompaction.persistHandoff({ root: tmp.path, sessionID: session.id, summary: "managed", file: "" })
      await SessionCompaction.persistHandoff({
        root: tmp.path,
        sessionID: session.id,
        summary: "named",
        file: "notes/next.md",
      })
      expect(existsSync(path.join(dir, `${session.id}.md`))).toBe(true)
      return session.id
    })

    expect(existsSync(path.join(dir, `${sessionID}.md`))).toBe(false)
    expect(await Bun.file(path.join(tmp.path, "notes", "next.md")).text()).toBe("named\n")
  })

  test("an explicit handoff path writes only the requested project file", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionCompaction.persistHandoff({
        root: tmp.path,
        sessionID: session.id,
        summary: "custom handoff",
        file: "notes/next.md",
      })
    })

    expect(await Bun.file(path.join(tmp.path, "notes", "next.md")).text()).toBe("custom handoff\n")
    expect(existsSync(path.join(tmp.path, ".openscience", "handoffs"))).toBe(false)
  })

  test("an explicit handoff surfaces a missing write grant without creating a file", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (owner) => {
      const sibling = await Session.create({})
      await using cleanup = { [Symbol.asyncDispose]: () => Session.remove(sibling.id) }
      const root = await SessionFilesystem.workspace(sibling.id)
      await expect(
        SessionCompaction.persistHandoff({
          root,
          sessionID: owner.id,
          summary: "must not cross the private boundary",
          file: "handoff.md",
        }),
      ).rejects.toBeInstanceOf(SessionFilesystem.DeniedError)
      expect(existsSync(path.join(root, "handoff.md"))).toBe(false)
    })
  })
})

describe("session.compaction durable finalization", () => {
  test("replays an explicit handoff idempotently after a summary/finalization boundary", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        auto: false,
        handoffFile: "notes/next.md",
        trigger: "manual",
      })
      const created = await Session.messages({ sessionID: session.id })
      const carrier = created.find(
        (message): message is MessageV2.WithParts & { info: MessageV2.User } =>
          message.info.role === "user" && message.info.internal?.type === "compaction",
      )
      if (!carrier || carrier.info.internal?.type !== "compaction") throw new Error("missing carrier")
      carrier.info.internal.before = 100
      carrier.info.internal.headTokens = 80
      await Session.updateMessage(carrier.info)
      await finishSummary({ session, carrier: carrier.info, text: "durable handoff" })

      const pending = SessionLoopState.pendingCompaction(await Session.messages({ sessionID: session.id }))
      if (!pending) throw new Error("missing pending finalization")
      await SessionCompaction.recover(pending)
      await SessionCompaction.recover(pending)

      expect(await Bun.file(path.join(tmp.path, "notes", "next.md")).text()).toBe("durable handoff\n")
      const stored = await Session.messages({ sessionID: session.id })
      const finalized = stored
        .find((message) => message.info.id === carrier.info.id)
        ?.parts.filter((part) => part.id === SessionLoopState.partID(carrier.info.id, "finalization"))
      expect(finalized).toHaveLength(1)
      expect(SessionLoopState.pendingCompaction(stored)).toBeUndefined()
      expect(SessionLoopState.breaker(stored, 0.1)).toBe(0)
    })
  })

  test("recovers exactly one automatic continuation past ignored notices", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const model = { providerID: "test", modelID: "test-model" }
      const sourceID = await MessageV2.nextMessageID(session.id)
      const source = await Session.updateMessage({
        id: sourceID,
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "research",
        model,
        effort: "normal",
        context: 128_000,
        internal: SessionLoopState.prompt(sourceID),
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: source.id,
        sessionID: session.id,
        type: "text",
        text: "continue this research",
      })
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "research",
        model,
        auto: true,
        epoch: source.id,
        trigger: "proactive",
      })
      const created = await Session.messages({ sessionID: session.id })
      const carrier = created.find(
        (message): message is MessageV2.WithParts & { info: MessageV2.User } =>
          message.info.role === "user" && message.info.internal?.type === "compaction",
      )
      if (!carrier || carrier.info.internal?.type !== "compaction") throw new Error("missing carrier")
      carrier.info.internal.before = 100
      carrier.info.internal.headTokens = 10
      await Session.updateMessage(carrier.info)
      await finishSummary({ session, carrier: carrier.info, text: "brief" })

      const first = SessionLoopState.pendingCompaction(await Session.messages({ sessionID: session.id }))
      if (!first) throw new Error("missing pending compaction")
      // Simulate a process exit after durable finalization but before queuing
      // the synthetic continuation.
      await Session.updatePart({
        id: SessionLoopState.partID(carrier.info.id, "finalization"),
        messageID: carrier.info.id,
        sessionID: session.id,
        type: "text",
        text: "",
        synthetic: true,
        ignored: true,
        metadata: SessionLoopState.compactionFinalized({
          transaction: carrier.info.id,
          summaryID: first.summary.info.id,
          trigger: "proactive",
          before: 100,
          reclaimed: 10 - Token.estimate("brief"),
        }),
      })

      const noticeID = await MessageV2.nextMessageID(session.id)
      await Session.updateMessage({
        id: noticeID,
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "research",
        model,
        effort: "normal",
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: noticeID,
        sessionID: session.id,
        type: "text",
        text: "/status",
        ignored: true,
      })
      const reportID = await MessageV2.nextMessageID(session.id)
      await Session.updateMessage({
        id: reportID,
        sessionID: session.id,
        parentID: noticeID,
        role: "assistant",
        time: { created: Date.now(), completed: Date.now() },
        mode: "research",
        agent: "research",
        path: { cwd: tmp.path, root: tmp.path },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.modelID,
        providerID: model.providerID,
        finish: "stop",
      })

      SessionCompaction.resetBreaker(session.id)
      const interrupted = await Session.messages({ sessionID: session.id })
      expect(SessionCompaction.restoreBreaker(session.id, interrupted)).toEqual({ count: 1, tripped: false })
      const pending = SessionLoopState.pendingCompaction(interrupted)
      expect(pending).toMatchObject({ finalized: true, continuation: true })
      if (!pending) throw new Error("missing continuation recovery")
      await SessionCompaction.recover(pending)
      await SessionCompaction.recover(pending)

      const stored = await Session.messages({ sessionID: session.id })
      const continuations = stored.filter(
        (message) =>
          message.info.role === "user" &&
          message.info.internal?.type === "continuation" &&
          message.info.internal.kind === "compaction",
      )
      expect(continuations).toHaveLength(1)
      expect(continuations[0]?.info.role === "user" && continuations[0].info.context).toBe(128_000)
      expect(continuations[0]?.parts).toEqual([
        expect.objectContaining({
          id: SessionLoopState.partID(continuations[0]!.info.id, "continuation"),
          type: "text",
          synthetic: true,
        }),
      ])
      expect(SessionLoopState.pendingCompaction(stored)).toBeUndefined()
      expect(SessionLoopState.incomplete(stored)).toHaveLength(0)
    })
  })

  test("makes an empty completed summary terminal exactly once after restart", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const model = { providerID: "test", modelID: "test-model" }
      const sourceID = await MessageV2.nextMessageID(session.id)
      const source = await Session.updateMessage({
        id: sourceID,
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "research",
        model,
        effort: "normal",
        internal: SessionLoopState.prompt(sourceID),
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: source.id,
        sessionID: session.id,
        type: "text",
        text: "important original context",
      })
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "research",
        model,
        auto: true,
        epoch: source.id,
        trigger: "proactive",
      })
      const created = await Session.messages({ sessionID: session.id })
      const carrier = created.find(
        (message): message is MessageV2.WithParts & { info: MessageV2.User } =>
          message.info.role === "user" && message.info.internal?.type === "compaction",
      )
      if (!carrier) throw new Error("missing carrier")
      await finishSummary({ session, carrier: carrier.info, text: "" })

      const errors: MessageV2.Assistant["error"][] = []
      const unsubscribe = Bus.subscribe(Session.Event.Error, (event) => {
        if (event.properties.sessionID === session.id) errors.push(event.properties.error)
      })
      const pending = SessionLoopState.pendingCompaction(await Session.messages({ sessionID: session.id }))
      if (!pending) throw new Error("missing empty summary")
      expect(await SessionCompaction.recover(pending)).toBe("stop")
      // A second startup/recovery pass sees the stored terminal error and does
      // not emit another failure or queue another action.
      expect(await SessionCompaction.recover(pending)).toBeUndefined()
      unsubscribe()

      const stored = await Session.messages({ sessionID: session.id })
      const summary = stored.find((message) => message.info.id === pending.summary.info.id)
      expect(summary?.info.role).toBe("assistant")
      if (summary?.info.role !== "assistant") throw new Error("missing summary")
      expect(summary.info.error?.data.message).toContain("preserved the original context")
      expect(errors).toHaveLength(1)
      expect(SessionLoopState.pendingCompaction(stored)).toBeUndefined()
      expect(
        stored.filter(
          (message) =>
            message.info.role === "user" &&
            message.info.internal?.type === "continuation" &&
            message.info.internal.kind === "compaction",
        ),
      ).toHaveLength(0)
      expect(
        stored
          .find((message) => message.info.id === carrier.info.id)
          ?.parts.filter((part) => part.id === SessionLoopState.partID(carrier.info.id, "finalization")),
      ).toHaveLength(0)
      expect(
        (await MessageV2.filterCompacted(MessageV2.stream(session.id))).some(
          (message) => message.info.id === source.id,
        ),
      ).toBe(true)
      expect(SessionLoopState.terminalError({ user: carrier.info, assistant: summary.info })).toBe(true)
    })
  })

  test("does not finalize a handoff truncated by the model output limit", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const model = { providerID: "test", modelID: "test-model" }
      const sourceID = await MessageV2.nextMessageID(session.id)
      const source = await Session.updateMessage({
        id: sourceID,
        sessionID: session.id,
        role: "user",
        time: { created: Date.now() },
        agent: "research",
        model,
        effort: "normal",
        internal: SessionLoopState.prompt(sourceID),
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: source.id,
        sessionID: session.id,
        type: "text",
        text: "critical evidence that must survive compaction",
      })
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "research",
        model,
        auto: true,
        epoch: source.id,
        trigger: "proactive",
      })
      const created = await Session.messages({ sessionID: session.id })
      const carrier = created.find(
        (message): message is MessageV2.WithParts & { info: MessageV2.User } =>
          message.info.role === "user" && message.info.internal?.type === "compaction",
      )
      if (!carrier) throw new Error("missing carrier")
      await finishSummary({
        session,
        carrier: carrier.info,
        text: "## Objective\n- partially emitted handoff",
        finish: "length",
      })

      const pending = SessionLoopState.pendingCompaction(await Session.messages({ sessionID: session.id }))
      if (!pending) throw new Error("missing truncated summary")
      expect(await SessionCompaction.recover(pending)).toBe("stop")

      const stored = await Session.messages({ sessionID: session.id })
      const summary = stored.find((message) => message.info.id === pending.summary.info.id)
      expect(summary?.info.role).toBe("assistant")
      if (summary?.info.role !== "assistant") throw new Error("missing summary")
      expect(summary.info.error?.data.message).toContain("output limit")
      expect(
        stored
          .find((message) => message.info.id === carrier.info.id)
          ?.parts.filter((part) => part.id === SessionLoopState.partID(carrier.info.id, "finalization")),
      ).toHaveLength(0)
      expect(
        stored.filter(
          (message) =>
            message.info.role === "user" &&
            message.info.internal?.type === "continuation" &&
            message.info.internal.kind === "compaction",
        ),
      ).toHaveLength(0)
      expect(
        (await MessageV2.filterCompacted(MessageV2.stream(session.id))).some(
          (message) => message.info.id === source.id,
        ),
      ).toBe(true)
    })
  })
})

describe("session.compaction.selectTail", () => {
  const u = (id: string, text = "hi"): MessageV2.WithParts =>
    ({
      info: {
        id,
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
      } as unknown as MessageV2.WithParts["info"],
      parts: [{ id: `${id}p`, sessionID: "s", messageID: id, type: "text", text } as unknown as MessageV2.Part],
    }) as unknown as MessageV2.WithParts
  const a = (id: string, text: string): MessageV2.WithParts =>
    ({
      info: {
        id,
        sessionID: "s",
        role: "assistant",
        parentID: id.replace(/^a/, "u"),
        modelID: "m",
        providerID: "p",
        mode: "",
        agent: "a",
        summary: false,
        finish: "stop",
        cost: 0,
        time: { created: 0 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      } as unknown as MessageV2.WithParts["info"],
      parts: [{ id: `${id}p`, sessionID: "s", messageID: id, type: "text", text } as unknown as MessageV2.Part],
    }) as unknown as MessageV2.WithParts

  test("keeps at least the last user turn verbatim (force-last-user), summarizing the rest", () => {
    const msgs = [u("u1"), a("a1", "x".repeat(400)), u("u2"), a("a2", "y".repeat(400)), u("u3"), a("a3", "done")]
    const { tailStartId } = SessionCompaction.selectTail(msgs, { tailTurns: 1, tailTokens: 10_000 })
    expect(tailStartId).toBe("u3") // the last turn is preserved; u1/u2 turns get summarized
  })

  test("keeps up to tailTurns turns when the budget allows", () => {
    const msgs = [u("u1"), a("a1", "x"), u("u2"), a("a2", "y"), u("u3"), a("a3", "z")]
    const { tailStartId } = SessionCompaction.selectTail(msgs, { tailTurns: 2, tailTokens: 10_000 })
    expect(tailStartId).toBe("u2") // last 2 turns kept
  })

  test("token budget trims below tailTurns (but never below 1 turn)", () => {
    // each turn ~ 250 tokens (1000 chars / 4). budget 300 fits only the newest turn.
    const big = "z".repeat(1000)
    const msgs = [u("u1"), a("a1", big), u("u2"), a("a2", big), u("u3"), a("a3", big)]
    const { tailStartId } = SessionCompaction.selectTail(msgs, { tailTurns: 3, tailTokens: 300 })
    expect(tailStartId).toBe("u3")
  })

  test("returns {} when there is only one turn (nothing to summarize)", () => {
    expect(SessionCompaction.selectTail([u("u1"), a("a1", "hi")], { tailTurns: 2, tailTokens: 10_000 })).toEqual({})
  })

  test("returns {} when the tail would cover every turn", () => {
    const msgs = [u("u1"), a("a1", "hi"), u("u2"), a("a2", "hi")]
    expect(SessionCompaction.selectTail(msgs, { tailTurns: 5, tailTokens: 10_000 })).toEqual({})
  })

  test("messageTokens counts text + tool output", () => {
    expect(SessionCompaction.messageTokens(a("a1", "x".repeat(40)))).toBe(10)
  })

  test("messageTokens counts a non-image file (PDF) by page count, not 0", () => {
    // toModelMessages ships the full base64, but providers bill pages; the
    // tail budget must neither see a big PDF as ~0 nor as its transport bytes.
    const url = "data:application/pdf;base64," + "A".repeat(4000)
    const pdf = {
      info: {
        id: "u1",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
      },
      parts: [
        { id: "u1f", sessionID: "s", messageID: "u1", type: "file", mime: "application/pdf", filename: "x.pdf", url },
      ],
    } as unknown as MessageV2.WithParts
    expect(SessionCompaction.messageTokens(pdf)).toBe(MessageV2.PDF_PAGE_TOKENS)
    expect(SessionCompaction.messageTokens(pdf)).toBe(MessageV2.composition([pdf]).document)
  })

  test("messageTokens scores a compacted tool call as its 1-line summary, not the cleared body", () => {
    const tool = (compacted: boolean) =>
      ({
        info: {
          id: "a1",
          sessionID: "s",
          role: "assistant",
          parentID: "u",
          modelID: "m",
          providerID: "p",
          mode: "",
          agent: "a",
          summary: false,
          finish: "stop",
          cost: 0,
          time: { created: 0 },
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: "a1t",
            sessionID: "s",
            messageID: "a1",
            type: "tool",
            tool: "bash",
            callID: "c1",
            state: {
              status: "completed",
              input: { command: "ls" },
              output: "z".repeat(40000),
              title: "ls",
              metadata: {},
              time: { start: 0, end: 1, ...(compacted ? { compacted: 2 } : {}) },
            },
          },
        ],
      }) as unknown as MessageV2.WithParts
    expect(SessionCompaction.messageTokens(tool(true))).toBeLessThan(SessionCompaction.messageTokens(tool(false)))
    expect(SessionCompaction.messageTokens(tool(true))).toBeLessThan(100) // ~1-line summary, not the 10k-token body
  })

  test("keeps the last REAL turn verbatim even when a trailing empty compaction carrier is the newest 'turn'", () => {
    const carrier = {
      info: {
        id: "cc",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
      },
      parts: [{ id: "ccp", sessionID: "s", messageID: "cc", type: "compaction", auto: true }],
    } as unknown as MessageV2.WithParts
    const big = "z".repeat(40000)
    const msgs = [u("u1"), a("a1", "x"), u("u2"), a("a2", big), carrier]
    const { tailStartId } = SessionCompaction.selectTail(msgs, { tailTurns: 1, tailTokens: 4000 })
    expect(tailStartId).toBe("u2") // the last REAL turn, not the empty carrier
  })

  test.each(["local", "local-error", "provider-executed", "interrupted", "cancelled"])(
    "protected context classifies a %s stop result consistently with the loop",
    (mode) => {
      const response = a("a1", "Before tool settlement")
      const failed = ["local-error", "interrupted", "cancelled"].includes(mode)
      response.parts.push({
        id: "p1",
        sessionID: "s",
        messageID: "a1",
        type: "tool",
        tool: "fixture",
        callID: "call_fixture",
        ...(mode === "provider-executed" ? { metadata: { providerExecuted: true } } : {}),
        state: failed
          ? {
              status: "error",
              input: {},
              error: "Tool failure",
              metadata: { [mode]: true },
              time: { start: 1, end: 2 },
            }
          : {
              status: "completed",
              input: {},
              output: "Tool result",
              title: "Fixture",
              metadata: {},
              time: { start: 1, end: 2 },
            },
      })
      const messages = [u("u1"), response, u("u2", "New request")]
      expect(SessionCompaction.protectedContext(messages, "u2").map((message) => message.info.id)).toEqual(
        mode === "local" || mode === "local-error" ? ["u1", "a1", "u2"] : ["u2"],
      )
    },
  )

  test("keeps every queued unanswered user turn verbatim beyond the configured tail limit", () => {
    const carrier = {
      info: {
        id: "cc",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
      },
      parts: [{ id: "ccp", sessionID: "s", messageID: "cc", type: "compaction", auto: true }],
    } as unknown as MessageV2.WithParts
    const msgs = [u("u1"), a("a1", "answered"), u("u2", "first queued"), u("u3", "second queued"), carrier]

    const { tailStartId } = SessionCompaction.selectTail(msgs, { tailTurns: 1, tailTokens: 1 })

    expect(tailStartId).toBe("u2")
    expect(SessionCompaction.protectedContext(msgs, "cc").map((message) => message.info.id)).toEqual(["u2", "u3", "cc"])
  })

  test("runtime continuations extend the turn before them instead of counting as verbatim turns", () => {
    const carrier = {
      info: {
        id: "cc",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
        internal: { type: "compaction", auto: true, epoch: "u2", transaction: "cc" },
      },
      parts: [{ id: "ccp", sessionID: "s", messageID: "cc", type: "compaction", auto: true }],
    } as unknown as MessageV2.WithParts
    const reminder = (id: string) =>
      ({
        info: {
          id,
          sessionID: "s",
          role: "user",
          time: { created: 0 },
          agent: "a",
          model: { providerID: "p", modelID: "m" },
          internal: { type: "continuation", kind: "harness", text: "Study update", epoch: "u2", transaction: id },
        },
        parts: [{ id: `${id}p`, sessionID: "s", messageID: id, type: "text", text: "Study update", synthetic: true }],
      }) as unknown as MessageV2.WithParts
    const reply = (id: string, parentID: string, text: string) => {
      const message = a(id, text)
      ;(message.info as MessageV2.Assistant).parentID = parentID
      return message
    }
    // Two typed turns; the second drew two study reminders. With tailTurns 2
    // the tail is both typed turns, not the last two reminders.
    const msgs = [
      u("u1", "Run the EDA."),
      reply("a1", "u1", "EDA done."),
      u("u2", "Train the model."),
      reply("a2", "u2", "Baseline trained."),
      reminder("h1"),
      reply("a3", "h1", "Recorded run 1."),
      reminder("h2"),
      reply("a4", "h2", "Recorded run 2."),
      carrier,
    ]
    expect(SessionCompaction.selectTail(msgs, { tailTurns: 2, tailTokens: 10_000 })).toEqual({})
    expect(SessionCompaction.selectTail(msgs, { tailTurns: 1, tailTokens: 10_000 }).tailStartId).toBe("u2")
    // The typed requests in that tail are what the summarizer is told about;
    // the reminders and the carrier are not requests.
    expect(SessionCompaction.tailRequests(msgs, "u2").map((m) => m.info.id)).toEqual(["u2"])
    expect(SessionCompaction.tailRequests(msgs, "u1").map((m) => m.info.id)).toEqual(["u1", "u2"])
    expect(SessionCompaction.tailRequests(msgs, "h1")).toEqual([])
    expect(SessionCompaction.tailRequests(msgs, undefined)).toEqual([])
    expect(SessionCompaction.requestText(msgs[2])).toBe("Train the model.")
    expect(SessionCompaction.rootUser(msgs)?.info.id).toBe("u2")
    // A request too large to ride ahead of every summary pins nothing, and
    // never an older instruction in its place.
    const oversized = [...msgs.slice(0, 2), u("u2", "z".repeat(4 * SessionCompaction.PIN_TOKENS_MAX + 400)), carrier]
    expect(SessionCompaction.rootUser(oversized)).toBeUndefined()
  })

  test("a recovery continuation after a request rejected for size starts the tail, so that request is summarized", () => {
    const rejected = u("u2", "x".repeat(400_000))
    const rejection = a("a2", "")
    ;(rejection.info as MessageV2.Assistant).error = { name: "MessageContextWindowError", data: {} } as never
    ;(rejection.info as MessageV2.Assistant).finish = undefined
    const recovery = {
      info: {
        id: "r1",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
        internal: { type: "continuation", kind: "context", text: "not sent", epoch: "u2", transaction: "r1" },
      },
      parts: [{ id: "r1p", sessionID: "s", messageID: "r1", type: "text", text: "not sent", synthetic: true }],
    } as unknown as MessageV2.WithParts
    const carrier = {
      info: {
        id: "cc",
        sessionID: "s",
        role: "user",
        time: { created: 0 },
        agent: "a",
        model: { providerID: "p", modelID: "m" },
        internal: { type: "compaction", auto: true, epoch: "u2", transaction: "cc" },
      },
      parts: [{ id: "ccp", sessionID: "s", messageID: "cc", type: "compaction", auto: true }],
    } as unknown as MessageV2.WithParts
    const msgs = [u("u1"), a("a1", "hi"), rejected, rejection, recovery, carrier]
    expect(SessionCompaction.selectTail(msgs, { tailTurns: 2, tailTokens: 8_000 }).tailStartId).toBe("r1")
    expect(SessionCompaction.tailRequests(msgs, "r1")).toEqual([])
  })
})

describe("session.compaction.selectTail keeps the newest steps of a long turn", () => {
  const message = (id: string, info: Record<string, unknown>, part: Record<string, unknown>) =>
    ({
      info: { id, sessionID: "s", time: { created: 0 }, agent: "a", ...info },
      parts: [{ id: `${id}p`, sessionID: "s", messageID: id, ...part }],
    }) as unknown as MessageV2.WithParts
  const user = (id: string, text = "Read every file.") =>
    message(id, { role: "user", model: { providerID: "p", modelID: "m" } }, { type: "text", text })
  const runtime = (id: string, kind: string) =>
    message(
      id,
      { role: "user", internal: { type: "continuation", kind, text: "note", epoch: "m01", transaction: id } },
      { type: "text", text: "note", synthetic: true },
    )
  const carrier = (id: string) =>
    message(
      id,
      { role: "user", internal: { type: "compaction", auto: true, epoch: "m01", transaction: id } },
      { type: "compaction", auto: true },
    )
  const step = (id: string, tokens: number, finish = "tool-calls") =>
    message(id, { role: "assistant", parentID: "m01", finish }, { type: "text", text: "x".repeat(tokens * 4) })
  const summary = (id: string, parentID: string) =>
    message(id, { role: "assistant", parentID, finish: "stop", summary: true }, { type: "text", text: "## Objective" })
  const rejected = (id: string) => {
    const result = step(id, 0)
    Object.assign(result.info, { finish: undefined, error: { name: "MessageContextWindowError", data: {} } })
    result.parts = []
    return result
  }
  const select = (messages: MessageV2.WithParts[], options?: { tailTurns?: number; stepTokens?: number }) =>
    SessionCompaction.selectTail(messages, { tailTurns: 2, tailTokens: 1_000, stepTokens: 1_000, ...options })

  const long = [user("m01"), step("m02", 900), step("m03", 900), step("m04", 900)]

  test("after a size rejection", () => {
    const messages = [...long, rejected("m05"), runtime("m06", "context"), carrier("m07")]
    // `steps` is where they end: the summary still covers everything before it.
    expect(select(messages)).toEqual({ tailStartId: "m04", steps: 5 })
    expect(select(messages, { tailTurns: 1 }).tailStartId).toBe("m04")
    expect(select(messages, { stepTokens: undefined })).toEqual({ tailStartId: "m06" })
  })

  test("from the work a recovery note opened, once that work is itself too long", () => {
    const view = [
      user("m01"),
      carrier("m05"),
      summary("m06", "m05"),
      step("m02", 900),
      rejected("m03"),
      runtime("m04", "context"),
      runtime("m07", "compaction"),
    ]
    const messages = [...view, step("m08", 900), step("m09", 900), step("m10", 900), carrier("m11")]
    expect(select(messages)).toEqual({ tailStartId: "m10", steps: 10 })
    expect(select([...view, step("m08", 300), carrier("m09")])).toEqual({ tailStartId: "m04" })
  })

  test("in a session with one request, unless steps are not asked for", () => {
    const messages = [...long, carrier("m05")]
    expect(select(messages)).toEqual({ tailStartId: "m04", steps: 4 })
    expect(select(messages, { stepTokens: undefined })).toEqual({})
    expect(select(messages, { stepTokens: 0 })).toEqual({})
  })

  test("as many whole steps as fit", () => {
    const messages = [user("m01"), step("m02", 900), step("m03", 400), step("m04", 400), step("m05", 400)]
    expect(select([...messages, carrier("m06")]).tailStartId).toBe("m04")
  })

  test("none when the newest step alone is over the budget", () => {
    expect(select([user("m01"), step("m02", 3_000), step("m03", 1_100), carrier("m04")])).toEqual({})
  })

  test("only steps newer than the last summary", () => {
    // The view after one compaction that kept m03: the carrier and summary come first.
    const view = [user("m01"), carrier("m05"), summary("m06", "m05"), step("m03", 900), runtime("m07", "compaction")]
    expect(select([...view, carrier("m08")])).toEqual({})
    const next = [...view, step("m08", 900), step("m09", 300), step("m10", 300), carrier("m11")]
    expect(select(next).tailStartId).toBe("m09")
  })

  test("never opening on a recovery note or reaching the typed request", () => {
    const view = [user("m01"), carrier("m03"), summary("m04", "m03"), step("m02", 2_000), runtime("m05", "compaction")]
    expect(select([...view, step("m06", 100), carrier("m07")]).tailStartId).toBe("m06")
    expect(select([user("m01"), step("m02", 100), carrier("m03")])).toEqual({})
    // A worker's result or a study note belongs with the step that answers it.
    const noted = [user("m01"), step("m02", 2_000), runtime("m03", "harness"), step("m04", 100), carrier("m05")]
    expect(select(noted).tailStartId).toBe("m03")
  })

  test("always less than it leaves to summarize", () => {
    expect(select([user("m01"), step("m02", 300), step("m03", 900), carrier("m04")])).toEqual({})
  })

  test("from a finished turn, with the new request still last", () => {
    const messages = [...long.slice(0, 3), step("m04", 300, "stop"), user("m05", "Now plot it."), carrier("m06")]
    expect(select(messages)).toEqual({ tailStartId: "m04", steps: 4 })
    expect(SessionCompaction.tailRequests(messages, "m04").map((item) => item.info.id)).toEqual(["m05"])
    // A configured turn limit that is already met is not a budget to fill.
    expect(select(messages, { tailTurns: 1 })).toEqual({ tailStartId: "m05" })
  })

  test("within what the window has left after the fixed prompt", () => {
    expect(SessionCompaction.stepBudget({ usable: 68_000, fixed: 12_000, pinned: 200 })).toBe(13_600)
    expect(SessionCompaction.stepBudget({ usable: 20_000, fixed: 12_000, pinned: 0 })).toBe(3_000)
    expect(SessionCompaction.stepBudget({ usable: 20_000, fixed: 19_000, pinned: 0 })).toBe(0)
  })
})

describe("compaction.recentImages", () => {
  test("is a config knob whose default keeps one inline image", () => {
    expect(SessionCompaction.KEEP_RECENT_IMAGES).toBe(20)
    expect(SessionCompaction.recentImages({})).toBe(20)
    expect(SessionCompaction.recentImages({ compaction: {} })).toBe(20)
    expect(SessionCompaction.recentImages({ compaction: { recentImages: 4 } })).toBe(4)
    expect(SessionCompaction.recentImages({ compaction: { recentImages: 0 } })).toBe(0)
    expect(Config.Info.parse({ compaction: { recentImages: 3 } }).compaction?.recentImages).toBe(3)
    expect(() => Config.Info.parse({ compaction: { recentImages: -1 } })).toThrow()
    expect(() => Config.Info.parse({ compaction: { recentImages: 1.5 } })).toThrow()
  })
})

describe("session.compaction pinned root instruction", () => {
  test("the carrier pins the newest typed request and compacted views present it verbatim before the summary", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const assistantBase = {
        role: "assistant" as const,
        sessionID: session.id,
        modelID: "test-model",
        providerID: "test",
        mode: "research",
        agent: "research",
        path: { cwd: tmp.path, root: tmp.path },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      // Every typed prompt carries the loop's turn identity, as SessionPrompt
      // records it; a predicate that only matched messages without it would
      // never match production and pin nothing.
      const typed = async (text: string, created: number) => {
        const id = await MessageV2.nextMessageID(session.id)
        const user = await Session.updateMessage({
          id,
          sessionID: session.id,
          role: "user",
          time: { created },
          agent: "research",
          model: { providerID: "test", modelID: "test-model" },
          effort: "normal",
          internal: SessionLoopState.prompt(id),
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: user.id,
          sessionID: session.id,
          type: "text",
          text,
        })
        return user
      }
      const first = await typed("Run the EDA and write results/report.md.", 1)
      const reply = await Session.updateMessage({
        ...assistantBase,
        id: await MessageV2.nextMessageID(session.id),
        parentID: first.id,
        finish: "stop",
        time: { created: 2, completed: 2 },
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: reply.id,
        sessionID: session.id,
        type: "text",
        text: "EDA done.",
      })
      // The newest request is the task the current turn works from; a worker
      // wake-up after it is runtime text, not a request.
      const root = await typed("Now write results/summary.csv with columns id,score.", 3)
      const wake = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "user",
        time: { created: 4 },
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        effort: "normal",
        internal: SessionLoopState.prompt(root.id),
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: wake.id,
        sessionID: session.id,
        type: "text",
        synthetic: true,
        text: '<task id="ses_w" state="completed"><task_result>done</task_result></task>',
      })
      for (let turn = 0; turn < 3; turn++) {
        const assistant = await Session.updateMessage({
          ...assistantBase,
          id: await MessageV2.nextMessageID(session.id),
          parentID: turn === 0 ? root.id : wake.id,
          finish: "tool-calls",
          time: { created: 5 + turn, completed: 5 + turn },
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          messageID: assistant.id,
          sessionID: session.id,
          type: "text",
          text: `progress ${turn}`,
        })
      }
      await SessionCompaction.create({
        sessionID: session.id,
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        auto: true,
        trigger: "proactive",
      })
      const messages = await Session.messages({ sessionID: session.id })
      const carrier = messages.find((message) => message.parts.some((part) => part.type === "compaction"))!
      const marker = carrier.parts.find((part) => part.type === "compaction")
      expect(marker?.type === "compaction" && marker.rootID).toBe(root.id)
      expect(SessionCompaction.rootUser(messages)?.info.id).toBe(root.id)

      // A completed summary answering the carrier.
      const summary = await Session.updateMessage({
        ...assistantBase,
        id: await MessageV2.nextMessageID(session.id),
        parentID: carrier.info.id,
        summary: true,
        finish: "stop",
        time: { created: 20, completed: 21 },
      })
      await Session.updatePart({
        id: Identifier.ascending("part"),
        messageID: summary.id,
        sessionID: session.id,
        type: "text",
        text: "## Objective\n- summarized",
      })
      await Session.flushPendingParts(session.id)
      const view = await MessageV2.filterCompacted(MessageV2.stream(session.id))
      expect(view[0].info.id).toBe(root.id)
      expect(view[0].parts.some((part) => part.type === "text" && part.text.includes("results/summary.csv"))).toBe(true)
      expect(view[1].info.id).toBe(carrier.info.id)
      expect(view[2].info.id).toBe(summary.id)
      // The summarized turns are gone; the pinned request appears exactly once
      // and the older request is history for the handoff to record.
      expect(view.filter((message) => message.info.id === root.id)).toHaveLength(1)
      expect(view.some((message) => message.info.id === first.id)).toBe(false)
      expect(view.some((message) => message.parts.some((p) => p.type === "text" && p.text === "progress 1"))).toBe(
        false,
      )
    })
  })

  test("the handoff carries what the person said earlier, related to the newest request or not", () => {
    for (const prompt of [
      SessionCompaction.buildHandoffPrompt({ requests: ["Reply with the reading."] }),
      SessionCompaction.buildHandoffPrompt({ previousSummary: "PRIOR", requests: ["Reply with the reading."] }),
    ]) {
      expect(prompt).toContain("## User's facts & standing rules")
      expect(prompt).toContain("even when unrelated to the Objective")
    }
    expect(SessionCompaction.buildHandoffPrompt({ previousSummary: "PRIOR" })).toContain(
      "Never drop an item from User's facts & standing rules",
    )
  })

  test("the handoff template keeps deliverables verbatim and findings with numbers, in order", () => {
    const prompt = SessionCompaction.buildHandoffPrompt({})
    const order = [
      "## Objective",
      "## Deliverables (verbatim)",
      "## User's facts & standing rules",
      "## Constraints & Decisions",
      "## Findings so far",
      "## Work State",
      "## Next Move",
      "## Key Files & Artifacts",
    ].map((heading) => prompt.indexOf(heading))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })
})

describe("session.compaction.prune protections", () => {
  test("todowrite results survive pruning alongside skill loads and Results", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const user = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "user",
        time: { created: 1 },
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        effort: "normal",
      })
      const assistant = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "assistant",
        parentID: user.id,
        modelID: "test-model",
        providerID: "test",
        mode: "research",
        agent: "research",
        path: { cwd: tmp.path, root: tmp.path },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "tool-calls",
        time: { created: 2, completed: 3 },
      })
      const tool = (name: string, output: string, id: string): MessageV2.ToolPart => ({
        id,
        sessionID: session.id,
        messageID: assistant.id,
        type: "tool",
        tool: name,
        callID: `call_${id}`,
        state: { status: "completed", input: {}, title: name, output, metadata: {}, time: { start: 1, end: 2 } },
      })
      // A large body of old bash output, then a small checklist newer than nothing.
      const bulk = "x".repeat(4 * (SessionCompaction.PRUNE_PROTECT + SessionCompaction.PRUNE_MINIMUM) * 2)
      await Session.updatePart(tool("todowrite", "[ ] results/summary.csv", "prt_todo"))
      await Session.updatePart(tool("bash", bulk, "prt_bash_old"))
      await Session.updatePart(tool("bash", bulk, "prt_bash_new"))
      await Session.flushPendingParts(session.id)
      const reclaimed = await SessionCompaction.prune({ sessionID: session.id })
      expect(reclaimed).toBeGreaterThan(0)
      const parts = (await Session.messages({ sessionID: session.id }))
        .flatMap((message) => message.parts)
        .filter((part): part is MessageV2.ToolPart => part.type === "tool")
      const compacted = (id: string) => {
        const part = parts.find((candidate) => candidate.id === id)
        return part?.state.status === "completed" ? part.state.time.compacted !== undefined : undefined
      }
      expect(compacted("prt_bash_old")).toBe(true)
      expect(compacted("prt_todo")).toBe(false)
    })
  })

  test("a targeted prune clears only the shortfall, newest-eligible first, so the cached prefix stays long", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const user = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "user",
        time: { created: 1 },
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        effort: "normal",
      })
      const assistant = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "assistant",
        parentID: user.id,
        modelID: "test-model",
        providerID: "test",
        mode: "research",
        agent: "research",
        path: { cwd: tmp.path, root: tmp.path },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "tool-calls",
        time: { created: 2, completed: 3 },
      })
      // Six equal results of 25k tokens each, oldest first. The newest result
      // sits inside the protected 40k; the one before it crosses that line
      // and is the first eligible; a total prune would clear all five.
      const chunk = "y".repeat(4 * 25_000)
      const ids = ["prt_a", "prt_b", "prt_c", "prt_d", "prt_e", "prt_f"]
      for (const id of ids) {
        await Session.updatePart({
          id,
          sessionID: session.id,
          messageID: assistant.id,
          type: "tool",
          tool: "bash",
          callID: `call_${id}`,
          state: {
            status: "completed",
            input: {},
            title: "bash",
            output: chunk,
            metadata: {},
            time: { start: 1, end: 2 },
          },
        })
      }
      await Session.flushPendingParts(session.id)
      // The budget needs 30k back: the two newest eligible results cover it;
      // the three older ones stay, and with them the cached prefix up to there.
      const reclaimed = await SessionCompaction.prune({ sessionID: session.id, target: 30_000 })
      expect(reclaimed).toBe(50_000)
      const parts = (await Session.messages({ sessionID: session.id }))
        .flatMap((message) => message.parts)
        .filter((part): part is MessageV2.ToolPart => part.type === "tool")
      const compacted = (id: string) => {
        const part = parts.find((candidate) => candidate.id === id)
        return part?.state.status === "completed" ? part.state.time.compacted !== undefined : undefined
      }
      expect(ids.map(compacted)).toEqual([false, false, false, true, true, false])
    })
  })

  test("a routine prune mid-turn waits until the clearable output is worth the rewrite", async () => {
    await using tmp = await tmpdir()
    await withSession(tmp.path, async (session) => {
      const user = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "user",
        time: { created: 1 },
        agent: "research",
        model: { providerID: "test", modelID: "test-model" },
        effort: "normal",
      })
      const assistant = await Session.updateMessage({
        id: await MessageV2.nextMessageID(session.id),
        sessionID: session.id,
        role: "assistant",
        parentID: user.id,
        modelID: "test-model",
        providerID: "test",
        mode: "research",
        agent: "research",
        path: { cwd: tmp.path, root: tmp.path },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "tool-calls",
        time: { created: 2, completed: 3 },
      })
      // Four results of 25k tokens: the newest sits inside the protected 40k,
      // the one before it crosses the line, so 75k is clearable.
      const chunk = "y".repeat(4 * 25_000)
      const ids = ["prt_a", "prt_b", "prt_c", "prt_d"]
      for (const id of ids) {
        await Session.updatePart({
          id,
          sessionID: session.id,
          messageID: assistant.id,
          type: "tool",
          tool: "bash",
          callID: `call_${id}`,
          state: {
            status: "completed",
            input: {},
            title: "bash",
            output: chunk,
            metadata: {},
            time: { start: 1, end: 2 },
          },
        })
      }
      await Session.flushPendingParts(session.id)
      const compacted = async () =>
        (await Session.messages({ sessionID: session.id }))
          .flatMap((message) => message.parts)
          .filter((part): part is MessageV2.ToolPart => part.type === "tool")
          .map((part) => (part.state.status === "completed" ? part.state.time.compacted !== undefined : undefined))
      // A context of 300k: a third is 100k, and 75k clearable does not pay for
      // rewriting the rest, so nothing is touched and the cached prefix stays.
      expect(await SessionCompaction.prune({ sessionID: session.id, floor: 100_000 })).toBe(0)
      expect(await compacted()).toEqual([false, false, false, false])
      // A context of 150k: a third is 50k, 75k clears it.
      expect(await SessionCompaction.prune({ sessionID: session.id, floor: 50_000 })).toBe(75_000)
      expect(await compacted()).toEqual([true, true, true, false])
      expect(SessionCompaction.PRUNE_SHARE).toBeCloseTo(1 / 3)
    })
  })
})
