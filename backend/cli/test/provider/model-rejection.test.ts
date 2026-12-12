import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

mock.module("../../src/bun/index", () => ({
  BunProc: {
    install: async (pkg: string) => {
      const at = pkg.lastIndexOf("@")
      return at > 0 ? pkg.substring(0, at) : pkg
    },
    run: async () => {
      throw new Error("BunProc.run should not be called in tests")
    },
    which: () => process.execPath,
    InstallFailedError: class extends Error {},
  },
}))
const mockPlugin = () => ({})
mock.module("openscience-copilot-auth", () => ({ default: mockPlugin }))
mock.module("openscience-anthropic-auth", () => ({ default: mockPlugin }))
mock.module("@gitlab/openscience-gitlab-auth", () => ({ default: mockPlugin }))

import { APICallError } from "ai"
import fs from "fs/promises"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { CodexModels } from "../../src/provider/codex-models"
import { ModelRejection } from "../../src/provider/model-rejection"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionRetry } from "../../src/session/retry"
import { Global } from "../../src/global"
import { Auth } from "../../src/auth"

const CODEX_GPT55 = "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."

const apiError = (statusCode: number, body: string, message = body) =>
  new APICallError({
    message,
    url: "https://example.test/v1/responses",
    requestBodyValues: {},
    statusCode,
    responseBody: body,
    isRetryable: false,
  })

const originalCurrent = CodexModels.current
beforeEach(async () => {
  await fs.rm(path.join(Global.Path.data, "model-rejections.json"), { force: true })
  ModelRejection.reset()
})
afterEach(async () => {
  CodexModels.current = originalCurrent
  await fs.rm(path.join(Global.Path.data, "model-rejections.json"), { force: true })
  ModelRejection.reset()
  Provider.invalidate()
})

describe("ModelRejection.match", () => {
  test("names a route's 'this model is not served' answers", () => {
    expect(ModelRejection.match("openai-codex", apiError(400, JSON.stringify({ detail: CODEX_GPT55 })))).toBe(true)
    expect(
      ModelRejection.match(
        "openai",
        apiError(
          404,
          JSON.stringify({ error: { message: "The model `gpt-9` does not exist", code: "model_not_found" } }),
        ),
      ),
    ).toBe(true)
    expect(
      ModelRejection.match(
        "anthropic",
        apiError(
          404,
          JSON.stringify({ type: "error", error: { type: "not_found_error", message: "model: claude-x" } }),
        ),
      ),
    ).toBe(true)
    expect(
      ModelRejection.match(
        "openrouter",
        apiError(400, JSON.stringify({ error: { message: "acme/zeta is not a valid model ID" } })),
      ),
    ).toBe(true)
  })

  test("never a failure for another reason, nor anything on the Wallet route", () => {
    expect(
      ModelRejection.match(
        "openai-codex",
        apiError(
          400,
          JSON.stringify({
            error: { code: "context_length_exceeded", message: "Your input exceeds the context window" },
          }),
        ),
      ),
    ).toBe(false)
    expect(ModelRejection.match("openai", apiError(429, JSON.stringify({ error: { code: "model_not_found" } })))).toBe(
      false,
    )
    expect(
      ModelRejection.match(
        "openai",
        apiError(400, JSON.stringify({ error: { message: "Invalid schema for function 'tools'" } })),
      ),
    ).toBe(false)
    expect(ModelRejection.match("synsci", apiError(400, JSON.stringify({ detail: CODEX_GPT55 })))).toBe(false)
  })

  test("a rejection is not retried", () => {
    const error = MessageV2.fromError(apiError(400, JSON.stringify({ detail: CODEX_GPT55 }), CODEX_GPT55), {
      providerID: "openai-codex",
    })
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })
})

async function withProviders(fn: () => Promise<void>) {
  const previous = await Auth.get("openai-codex")
  await using tmp = await tmpdir({
    config: {
      provider: {
        openai: { options: { apiKey: "openai-test" } },
        "openai-codex": { options: { apiKey: "codex-test" } },
      },
    },
  })
  try {
    await Auth.set("openai-codex", { type: "oauth", refresh: "r", access: "a", expires: Date.now() + 60_000 })
    Provider.invalidate()
    await Instance.provide({ directory: tmp.path, fn })
  } finally {
    if (previous) await Auth.set("openai-codex", previous)
    else await Auth.remove("openai-codex")
  }
}

describe("a rejected model", () => {
  test("is hidden on the route that rejected it only", async () => {
    await withProviders(async () => {
      const resolves = (providerID: string, modelID: string) =>
        Provider.getModel(providerID, modelID).then(
          () => true,
          () => false,
        )
      expect(await resolves("openai-codex", "gpt-6.2-astra")).toBe(true)
      await ModelRejection.record("openai-codex", "gpt-6.2-astra")
      Provider.invalidate()
      expect(await resolves("openai-codex", "gpt-6.2-astra")).toBe(false)
      expect(await resolves("openai", "gpt-6.2-astra")).toBe(true)
      expect(await resolves("openai-codex", "gpt-6.2-sol")).toBe(true)
    })
  })

  test("comes back when Codex's list changes, and a day-old rejection is ignored elsewhere", async () => {
    await ModelRejection.record("openai-codex", "gpt-6-astra")
    await ModelRejection.clear("openai-codex")
    expect(await ModelRejection.rejected("openai-codex", "gpt-6-astra")).toBe(false)

    await ModelRejection.record("openai", "gpt-6-astra", new Date(Date.now() - 25 * 60 * 60 * 1000))
    expect(await ModelRejection.rejected("openai", "gpt-6-astra")).toBe(false)
    await ModelRejection.record("openai", "gpt-6-sol")
    expect(await ModelRejection.rejected("openai", "gpt-6-sol")).toBe(true)
  })

  test("is explained by name, route and what to use instead", async () => {
    CodexModels.current = async () => ({
      source: "live",
      entries: [
        { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
        { id: "gpt-5.6-sol", successor: { id: "gpt-6.2-sol", retires: "2026-12-23T20:00:00Z" } },
      ],
    })
    await withProviders(async () => {
      const sol = (await Provider.getModel("openai", "gpt-6.2-sol")).name
      // Not on Codex's list at all: the route's newest model is suggested.
      expect(await ModelRejection.notice("openai-codex", "gpt-5.5")).toBe(
        `GPT-5.5 is no longer offered on ChatGPT sign-in. Choose another model, for example ${sol}.`,
      )
      // Retiring: Codex's own successor.
      await ModelRejection.record("openai-codex", "gpt-5.6-sol")
      expect(await ModelRejection.notice("openai-codex", "gpt-5.6-sol")).toContain(`for example ${sol}.`)
      // A model the route still offers has nothing to explain.
      expect(await ModelRejection.notice("openai-codex", "gpt-6.2-sol")).toBeUndefined()
    })
  })
})

describe("ModelRejection.handle", () => {
  test("a rejection is recorded, Codex's list is asked again, and the person is told what to use", async () => {
    let refreshed = 0
    const originalRefresh = CodexModels.refresh
    CodexModels.refresh = async () => {
      refreshed++
    }
    CodexModels.current = async () => ({ source: "live", entries: [{ id: "gpt-6.2-sol" }] })
    try {
      await withProviders(async () => {
        const notice = await ModelRejection.handle(
          "openai-codex",
          "gpt-6.2-astra",
          apiError(400, JSON.stringify({ detail: CODEX_GPT55 })),
        )
        expect(await ModelRejection.rejected("openai-codex", "gpt-6.2-astra")).toBe(true)
        expect(refreshed).toBe(1)
        expect(notice).toStartWith("GPT-6.2 Astra is no longer offered on ChatGPT sign-in.")
      })
    } finally {
      CodexModels.refresh = originalRefresh
    }
  })

  test("a changed list fetched because of the rejection does not erase it", async () => {
    const originalRefresh = CodexModels.refresh
    // As a changed list does: clears what ChatGPT sign-in rejected before.
    CodexModels.refresh = async () => ModelRejection.clear("openai-codex")
    CodexModels.current = async () => ({ source: "live", entries: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.2-astra" }] })
    try {
      await withProviders(async () => {
        const notice = await ModelRejection.handle(
          "openai-codex",
          "gpt-6.2-astra",
          apiError(400, JSON.stringify({ detail: CODEX_GPT55 })),
        )
        expect(await ModelRejection.rejected("openai-codex", "gpt-6.2-astra")).toBe(true)
        expect(notice).toStartWith("GPT-6.2 Astra is no longer offered on ChatGPT sign-in.")
      })
    } finally {
      CodexModels.refresh = originalRefresh
    }
  })

  test("any other failure is left alone", async () => {
    const notice = await ModelRejection.handle("openai-codex", "gpt-6.2-sol", apiError(429, "slow down"))
    expect(notice).toBeUndefined()
    expect(await ModelRejection.rejected("openai-codex", "gpt-6.2-sol")).toBe(false)
    expect(await ModelRejection.handle("openai-codex", "gpt-6.2-sol", new Error("boom"))).toBeUndefined()
  })
})

describe("SessionProcessor.rejection", () => {
  test("a turn the route refused for its model ends with the notice and is not retried", async () => {
    const { SessionProcessor } = await import("../../src/session/processor")
    const originalRefresh = CodexModels.refresh
    CodexModels.refresh = async () => {}
    CodexModels.current = async () => ({ source: "live", entries: [{ id: "gpt-6.2-sol" }] })
    try {
      await withProviders(async () => {
        const cause = apiError(400, JSON.stringify({ detail: CODEX_GPT55 }), CODEX_GPT55)
        const error = MessageV2.fromError(cause, { providerID: "openai-codex" })
        const explained = await SessionProcessor.rejection({ providerID: "openai-codex", id: "gpt-5.5" }, cause, error)
        expect(explained.name).toBe("APIError")
        expect((explained.data as { message: string }).message).toStartWith(
          "GPT-5.5 is no longer offered on ChatGPT sign-in. Choose another model, for example",
        )
        expect(SessionRetry.retryable(explained)).toBeUndefined()
        // Any other failure is returned as it was.
        const other = MessageV2.fromError(apiError(429, "slow down"), { providerID: "openai-codex" })
        expect(
          await SessionProcessor.rejection(
            { providerID: "openai-codex", id: "gpt-6.2-sol" },
            apiError(429, "x"),
            other,
          ),
        ).toBe(other)
      })
    } finally {
      CodexModels.refresh = originalRefresh
    }
  })
})

describe("ModelRejection.unavailable", () => {
  test("a model the signed-in route no longer offers is named with what to use; anything else keeps the generic help", async () => {
    CodexModels.current = async () => ({ source: "live", entries: [{ id: "gpt-6.2-sol" }] })
    await withProviders(async () => {
      const sol = (await Provider.getModel("openai", "gpt-6.2-sol")).name
      expect(await ModelRejection.unavailable("openai-codex", "gpt-5.5")).toBe(
        `GPT-5.5 is no longer offered on ChatGPT sign-in. Choose another model, for example ${sol}.`,
      )
      expect(await ModelRejection.unavailable("nowhere", "x")).toBe(
        "Model nowhere/x is not available. Add your own API key (`openscience keys add`) or connect a provider in Customize → Models, then choose a model.",
      )
    })
  })
})

describe("a model a route stopped offering", () => {
  test("is not found, with what replaced it as the suggestion", async () => {
    CodexModels.current = async () => ({
      source: "live",
      entries: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }],
    })
    await withProviders(async () => {
      const error = await Provider.getModel("openai-codex", "gpt-5.5").catch((e) => e)
      expect(Provider.ModelNotFoundError.isInstance(error)).toBe(true)
      expect(error.data.suggestions).toEqual(["gpt-6.2-sol"])
    })
  })
})
