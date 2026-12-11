import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Auth } from "../../src/auth"
import { Global } from "../../src/global"
import { CodexModels } from "../../src/provider/codex-models"
import { ModelRejection } from "../../src/provider/model-rejection"
import fixture from "../fixture/codex-models.json"
import { GlobalBus } from "../../src/bus/global"

const realFetch = globalThis.fetch
const cacheFile = path.join(Global.Path.cache, "codex-models.json")
let listCalls = 0

function serve(answer: () => Response) {
  listCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes("/backend-api/codex/models")) {
      listCalls++
      return answer()
    }
    // Any other address (e.g. a token refresh) is refused: no network in tests.
    return new Response("{}", { status: 400 })
  }) as typeof fetch
}

const ok = (body: unknown = fixture, etag = 'W/"one"') =>
  new Response(JSON.stringify(body), { status: 200, headers: { etag, "content-type": "application/json" } })

beforeEach(async () => {
  await fs.rm(cacheFile, { force: true })
  CodexModels.reset()
  await Auth.set("openai-codex", {
    type: "oauth",
    refresh: "refresh-test",
    access: "access-test",
    expires: Date.now() + 60 * 60_000,
    accountId: "account-test",
  })
})

afterEach(async () => {
  globalThis.fetch = realFetch
  // Later test files build ChatGPT sign-in models from the hand list.
  await fs.rm(cacheFile, { force: true })
  await Auth.remove("openai-codex")
  CodexModels.reset()
})

describe("CodexModels.parse", () => {
  test("keeps listed models and retiring ones, drops internal and too-new ones", () => {
    const entries = CodexModels.parse(fixture)
    const ids = entries.map((entry) => entry.id)
    expect(ids).toContain("gpt-6.2-sol")
    expect(ids).toContain("gpt-6.1-terra")
    expect(ids).toContain("gpt-6-luna")
    expect(ids).not.toContain("gpt-5.5")
    // Hidden with no successor: internal, never offered.
    expect(ids).not.toContain("gpt-reserve")
    expect(ids).not.toContain("codex-auto-review")
    // Hidden but still served until its retirement date.
    const retiring = entries.find((entry) => entry.id === "gpt-5.6-sol")
    expect(retiring?.successor).toEqual({ id: "gpt-6.2-sol", retires: "2026-12-23T20:00:00Z" })

    const sol = entries.find((entry) => entry.id === "gpt-6.2-sol")!
    expect(sol).toMatchObject({ name: "GPT-6.2-Sol", context: 500_000, maxContext: 872_000, images: true, fast: true })
    // "ultra" is a Codex orchestration mode, not a reasoning effort.
    expect(sol.efforts).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(sol.defaultEffort).toBe("low")

    expect(CodexModels.parse(fixture, "0.150.0").map((entry) => entry.id)).not.toContain("gpt-6.2-sol")
  })
})

describe("CodexModels.current", () => {
  test("no cache and the list can't be fetched: today's hand list", async () => {
    serve(() => new Response("down", { status: 503 }))
    await CodexModels.refresh("boot")
    const list = await CodexModels.current()
    expect(list.source).toBe("fallback")
    expect(list.entries.map((entry) => entry.id)).toEqual([...CodexModels.FALLBACK])
  })

  test("a fetched list is cached and served", async () => {
    serve(() => ok())
    await CodexModels.refresh("boot")
    const list = await CodexModels.current()
    expect(list.source).toBe("live")
    expect(list.entries.map((entry) => entry.id)).toContain("gpt-6-luna")
    CodexModels.reset()
    expect((await CodexModels.current()).source).toBe("cache")
  })

  test("an expired sign-in (401) keeps the cached list and throws nothing", async () => {
    serve(() => ok())
    await CodexModels.refresh("boot")
    CodexModels.reset()
    serve(() => new Response("unauthorized", { status: 401 }))
    await CodexModels.refresh("boot")
    const list = await CodexModels.current()
    expect(list.source).toBe("cache")
    expect(list.entries.map((entry) => entry.id)).toContain("gpt-6.2-sol")
  })
})

describe("CodexModels.noteEtag", () => {
  test("a changed models ETag refetches once, however often it is seen within a minute", async () => {
    serve(() => ok())
    await CodexModels.noteEtag("a")
    expect(listCalls).toBe(0)
    await CodexModels.noteEtag("b")
    await CodexModels.noteEtag("c")
    expect(listCalls).toBe(1)
  })

  test("an unchanged ETag fetches nothing", async () => {
    serve(() => ok())
    await CodexModels.noteEtag("a")
    await CodexModels.noteEtag("a")
    await CodexModels.noteEtag(null)
    expect(listCalls).toBe(0)
  })
})

describe("CodexModels.refresh", () => {
  test("a changed list drops the provider state; an identical one does not", async () => {
    const { Provider } = await import("../../src/provider/provider")
    let invalidations = 0
    const original = Provider.invalidate
    Provider.invalidate = () => {
      invalidations++
      original()
    }
    try {
      serve(() => ok())
      await CodexModels.refresh("boot")
      expect(invalidations).toBe(1)
      CodexModels.reset()
      await CodexModels.refresh("boot")
      expect(invalidations).toBe(1)
    } finally {
      Provider.invalidate = original
    }
  })
})

test("a changed list clears ChatGPT sign-in's rejections; other routes keep theirs", async () => {
  await ModelRejection.record("openai-codex", "gpt-6.2-sol")
  await ModelRejection.record("openai", "gpt-6.2-sol")
  serve(() => ok())
  await CodexModels.refresh("boot")
  expect(await ModelRejection.rejected("openai-codex", "gpt-6.2-sol")).toBe(false)
  expect(await ModelRejection.rejected("openai", "gpt-6.2-sol")).toBe(true)
  await ModelRejection.clear("openai")
})

test("a changed list tells open apps to reload their model picker; an unchanged one doesn't", async () => {
  const seen: string[] = []
  const listen = (event: { payload: { type: string } }) => seen.push(event.payload.type)
  GlobalBus.on("event", listen)
  try {
    serve(() => ok())
    await CodexModels.refresh("boot")
    expect(seen).toEqual(["global.disposed"])
    CodexModels.reset()
    serve(() => ok())
    await CodexModels.refresh("boot")
    expect(seen).toEqual(["global.disposed"])
  } finally {
    GlobalBus.off("event", listen)
  }
})

test("ensure() waits for the list when there is no fresh copy, and skips the request when there is", async () => {
  serve(() => ok())
  await CodexModels.ensure()
  expect(listCalls).toBe(1)
  expect((await CodexModels.current()).source).toBe("live")
  CodexModels.reset()
  serve(() => ok())
  await CodexModels.ensure()
  expect(listCalls).toBe(0)
  expect((await CodexModels.current()).source).toBe("cache")
})
