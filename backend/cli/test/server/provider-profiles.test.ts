import { afterEach, expect, spyOn, test } from "bun:test"
import { Config } from "../../src/config/config"
import { saveProviderConnection } from "../../src/server/routes/provider-connection"
import { APICallError } from "ai"
import { RouteState } from "../../src/session/route-state"
import { WorkerSelect } from "../../src/session/worker-select"
import { WorkerLimit } from "../../src/session/worker-limit"
import { WorkerRecord } from "../../src/session/worker-record"
import { Auth } from "../../src/auth"
import { CodexAuthPlugin, refreshCodexAuth } from "../../src/plugin/codex"
import { Instance } from "../../src/project/instance"
import { ProviderAuth } from "../../src/provider/auth"
import { CodexModels } from "../../src/provider/codex-models"
import { ModelRejection } from "../../src/provider/model-rejection"
import { Provider } from "../../src/provider/provider"
import { ProviderRoutes } from "../../src/server/routes/provider"
import { tmpdir } from "../fixture/fixture"

const codex = "openai-codex"
const original = globalThis.fetch
const app = ProviderRoutes()
const request = (path: string, method = "GET", body?: object) =>
  app.request(path, {
    method,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  })

const oauth = (id: string): Auth.Oauth => ({
  type: "oauth",
  access: "fixture-access-" + id,
  refresh: "fixture-refresh-" + id,
  expires: Date.now() + 60_000,
})
function transport(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {}),
    { preconnect: original.preconnect },
  )
}
const add = (label: string) => Auth.changeProfile(codex, { kind: "add", label, credential: oauth(label) })

afterEach(async () => {
  globalThis.fetch = original
  for (const provider of [codex, "anthropic"] as const) {
    for (const profile of await Auth.profiles(provider)) {
      await ModelRejection.clear(provider, profile.id)
      await Auth.changeProfile(provider, { kind: "remove", id: profile.id })
    }
  }
  CodexModels.reset()
  await Instance.disposeAll()
})

test("a legacy key, a named profile and a reconnect remain distinct and expose no secrets", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const path = "/anthropic/profiles"
      const first = { type: "api" as const, key: "sk-ant-first-fixture" }
      const second = { label: " Lab ", key: "sk-ant-second-fixture" }
      await Auth.set("anthropic", first)
      expect(await (await request(path, "POST", second)).json()).toBe(true)
      const rows = Auth.Profile.array().parse(await (await request(path)).json())
      expect(rows).toEqual([
        { id: expect.any(String), label: "Lab", type: "api", active: true },
        { id: "default", label: "Anthropic", type: "api", active: false },
      ])
      expect(JSON.stringify(await (await request(path)).json())).not.toContain("sk-ant")
      expect(JSON.stringify(await Auth.all())).not.toContain(first.key)
      expect((await Provider.list()).anthropic.key).toBe(second.key)
      expect((await request(path, "POST", { ...second, label: "lab", key: "sk-other" })).status).toBe(400)
      expect((await request(path, "POST", { ...second, label: "Duplicate" })).status).toBe(400)
      expect((await request(path + "/default", "POST")).status).toBe(200)
      expect((await Provider.list()).anthropic.key).toBe(first.key)
      expect((await request(path + "/" + rows[0].id, "DELETE")).status).toBe(200)
      expect(await Auth.get("anthropic")).toEqual(first)
      expect((await request(path + "/" + rows[0].id, "POST")).status).toBe(400)
      expect((await request("/openai/profiles")).status).toBe(400)
      expect((await request("/openai-codex/profiles", "POST", second)).status).toBe(400)
    },
  })
})

test("removing the selected account does not switch to a stored credential", async () => {
  await add("One")
  await add("Two")
  const [second, first] = await Auth.profiles(codex)
  await Auth.changeProfile(codex, { kind: "remove", id: second.id })
  expect(await Auth.get(codex)).toBeUndefined()
  expect(await Auth.profiles(codex)).toEqual([first])
  await Auth.changeProfile(codex, { kind: "activate", id: first.id })
  expect(await Auth.get(codex)).toMatchObject({ access: "fixture-access-One" })
  await Auth.remove(codex)
  expect(await Auth.profiles(codex)).toEqual([])
})

test("a switch during refresh retains the rotated pair only on its original profile", async () => {
  await add("First")
  await add("Next")
  const [next, first] = await Auth.profiles(codex)
  const previous = await Auth.get(codex)
  if (previous.type !== "oauth") throw new Error("Expected an OAuth credential")
  const started = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  transport(() => {
    started.resolve()
    return response.promise
  })
  const refresh = refreshCodexAuth(previous)
  await started.promise
  await Auth.changeProfile(codex, { kind: "activate", id: first.id })
  response.resolve(
    Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 }),
  )
  await expect(refresh).rejects.toThrow("connection changed")
  expect(await Auth.get(codex)).toMatchObject({ access: "fixture-access-First" })
  await Auth.changeProfile(codex, { kind: "activate", id: next.id })
  expect(await Auth.get(codex)).toMatchObject({ access: "rotated-access", refresh: "rotated-refresh" })
})

test("an old SDK cannot dispatch using a different signed-in profile after a switch", async () => {
  await add("First")
  const plugin = await CodexAuthPlugin()
  const options = await plugin.auth!.loader!(() => Auth.get(codex), {
    id: codex,
    name: "ChatGPT",
    source: "custom",
    env: [],
    options: {},
    models: {},
  })
  const send = options.fetch as (input: string, init: RequestInit) => Promise<Response>
  await add("Second")
  let dispatched = false
  transport(() => {
    dispatched = true
    return new Response("unexpected")
  })
  await expect(send("https://api.openai.com/v1/responses", { method: "POST", body: "{}" })).rejects.toThrow(
    "connection changed",
  )
  expect(dispatched).toBe(false)
})

test("model availability, rejections and refresh throttling are scoped to a profile", async () => {
  await add("Personal")
  transport((_url, init) => {
    const account = new Headers(init.headers).get("authorization")?.endsWith("Personal") ? "personal" : "lab"
    return Response.json({ models: [{ slug: "model-" + account }] })
  })
  await CodexModels.refresh("boot")
  await ModelRejection.record(codex, "denied")
  await add("Lab")
  const [lab, personal] = await Auth.profiles(codex)
  expect((await CodexModels.current()).source).toBe("fallback")
  expect(await ModelRejection.rejected(codex, "denied")).toBe(false)
  await CodexModels.refresh("boot")
  expect((await CodexModels.current()).entries[0].id).toBe("model-lab")
  await Auth.changeProfile(codex, { kind: "activate", id: personal.id })
  CodexModels.reset()
  expect((await CodexModels.current()).entries[0].id).toBe("model-personal")
  expect(await ModelRejection.rejected(codex, "denied")).toBe(true)
  await Auth.changeProfile(codex, { kind: "activate", id: lab.id })
  expect((await CodexModels.current()).entries[0].id).toBe("model-lab")
})

test("named device grants are one-use and bound to their own flow and label", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const methods = (await ProviderAuth.methods())[codex]
      const method = methods.findIndex((entry) => entry.type === "oauth" && /device|headless/i.test(entry.label))
      expect(method).toBeGreaterThanOrEqual(0)
      let issued = 0
      transport((url, init) => {
        if (url.endsWith("/usercode")) {
          issued++
          return Response.json({ device_auth_id: "private-" + issued, user_code: "code-" + issued, interval: "1" })
        }
        if (url.endsWith("/deviceauth/token")) {
          const body = JSON.parse(String(init.body)) as { user_code: string }
          return Response.json({ authorization_code: body.user_code, code_verifier: "verifier" })
        }
        if (url.endsWith("/oauth/token")) {
          const code = new URLSearchParams(String(init.body)).get("code")
          return Response.json({ access_token: "secret-" + code, refresh_token: "refresh-" + code, expires_in: 3600 })
        }
        throw new Error("Unexpected request")
      })
      const path = "/openai-codex/oauth/"
      const start = async (label: string) =>
        ProviderAuth.Authorization.parse(await (await request(path + "authorize", "POST", { method, label })).json())
      const work = await start("Work")
      const home = await start("Home")
      expect(work.flowID).toBeDefined()
      expect(home.flowID).not.toBe(work.flowID)
      expect(JSON.stringify(work)).not.toContain("private-")
      const finish = async (flowID?: string) => request(path + "callback", "POST", { method, flowID })
      expect((await finish(home.flowID)).status).toBe(200)
      expect((await finish(work.flowID)).status).toBe(200)
      expect(await Auth.get(codex)).toMatchObject({ access: "secret-code-1" })
      const [active, inactive] = await Auth.profiles(codex)
      expect(active.label).toBe("Work")
      expect(inactive.label).toBe("Home")
      await expect(ProviderAuth.callback({ providerID: codex, method, flowID: work.flowID })).rejects.toThrow()
      expect((await request("/openai-codex/profiles/" + inactive.id, "POST")).status).toBe(200)
      expect(await Auth.get(codex)).toMatchObject({ access: "secret-code-2" })
      expect(await (await request("/openai-codex/profiles")).text()).not.toContain("secret-")
    },
  })
})

test("configuration conflicts reject a switch before storing the supplied key", async () => {
  await using tmp = await tmpdir({
    config: { provider: { anthropic: { options: { apiKey: "configured-fixture" } } } },
  })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const response = await request("/anthropic/profiles", "POST", { label: "Local", key: "local-fixture" })
      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain("fixture")
      expect(await Auth.profiles("anthropic")).toEqual([])
    },
  })
})

test("competing additions cannot overwrite a name, and private storage cannot be deleted as a provider", async () => {
  const results = await Promise.allSettled([add("Lab"), add("LAB")])
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  await add("Second")
  await expect(Auth.remove("$profiles/openai-codex")).rejects.toThrow("Reserved provider")
  await expect(Auth.set("$profiles/openai-codex", oauth("other"))).rejects.toThrow("Reserved provider")
  expect(await Auth.profiles(codex)).toHaveLength(2)
})

test("renewal preserves the active identity and disconnect cannot restore an old credential", async () => {
  await add("First")
  await add("Second")
  const before = await Auth.profiles(codex)
  const current = await Auth.get(codex)
  if (current.type !== "oauth") throw new Error("Expected OAuth")
  const rotated = oauth("new")
  expect(await Auth.renew(codex, current, rotated)).toBe(true)
  expect(await Auth.profiles(codex)).toEqual(before)
  expect(Auth.profileID(rotated)).toEqual(before[0].id)
  await Auth.changeProfile(codex, { kind: "remove", id: before[0].id })
  expect(await Auth.renew(codex, rotated, oauth("late"))).toBe(false)
  expect(await Auth.get(codex)).toBeUndefined()
  expect(await Auth.profiles(codex)).toEqual([before[1]])
})

test("legacy replacement stays single-slot until an account is named, then never overwrites other profiles", async () => {
  await Auth.set(codex, oauth("first"))
  await Auth.set(codex, oauth("second"))
  expect(await Auth.profiles(codex)).toEqual([{ id: "default", type: "oauth", label: "ChatGPT", active: true }])
  await add("ChatGPT 3")
  const [named, legacy] = await Auth.profiles(codex)
  await Auth.set(codex, oauth("third"))
  const [fresh, parked, other] = await Auth.profiles(codex)
  expect(fresh).toMatchObject({ active: true, label: "ChatGPT 4" })
  expect(parked).toEqual({ ...named, active: false })
  expect(other).toEqual(legacy)
  expect(new Set([fresh.id, parked.id, other.id]).size).toBe(3)
  await Auth.set(codex, oauth("ChatGPT 3"))
  expect(await Auth.profiles(codex)).toEqual([named, { ...fresh, active: false }, legacy])
  await Auth.changeProfile(codex, { kind: "activate", id: legacy.id })
  expect(await Auth.get(codex)).toMatchObject({ access: "fixture-access-second" })
})

test("legacy sign-in recognizes a known Codex account with a new token pair", async () => {
  const credential = { ...oauth("old"), accountId: "account-1" }
  await Auth.changeProfile(codex, { kind: "add", label: "Lab", credential })
  const [lab] = await Auth.profiles(codex)
  await Auth.set(codex, { ...oauth("personal"), accountId: "account-2" })
  const [personal] = await Auth.profiles(codex)
  expect(personal.id).not.toBe(lab.id)
  await Auth.set(codex, { ...oauth("new"), accountId: "account-1" })
  expect(await Auth.profiles(codex)).toEqual([lab, { ...personal, active: false }])
  const auth = await Auth.get(codex)
  expect(Auth.accountID(auth)).toBe("account-1")
  expect(auth).toMatchObject({ access: "fixture-access-new" })
  await expect(Auth.set(codex, { type: "api", key: "fixture" })).rejects.toThrow("connection method")
  expect(await Auth.get(codex)).toEqual(auth)
})

test("a legacy Anthropic key write keeps the old API profile and its SDK cannot send after switching", async () => {
  await using tmp = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const credential = { type: "api" as const, key: "fixture-key-lab" }
      await Auth.changeProfile("anthropic", { kind: "add", label: "Lab", credential })
      const [lab] = await Auth.profiles("anthropic")
      const model = Object.values((await Provider.list()).anthropic.models)[0]
      const language = await Provider.getLanguage(model)
      const owners: string[] = []
      const generate = () =>
        Promise.resolve(
          language.doGenerate({
            prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          }),
        )
      let sent = 0
      transport(async () => {
        sent++
        await Auth.set("anthropic", { type: "api", key: "fixture-key-personal" })
        return Response.json(
          { type: "error", error: { type: "not_found_error", message: "model: " + model.id } },
          { status: 404 },
        )
      })
      const response = await Provider.withRequestContext(
        { sessionID: "profile", messageID: "refusal", attempt: 1, onProfile: (id) => owners.push(id) },
        generate,
      ).catch((error: unknown) => error)
      expect(owners).toEqual([lab.id])
      if (!APICallError.isInstance(response)) throw new Error("Expected a provider refusal")
      expect(ModelRejection.match("anthropic", response)).toBe(true)
      expect(await ModelRejection.handle("anthropic", model.id, response, owners[0])).toBeUndefined()
      expect(await ModelRejection.rejected("anthropic", model.id)).toBe(false)
      const [personal, saved] = await Auth.profiles("anthropic")
      expect(personal.id).not.toBe(lab.id)
      expect(saved).toEqual({ ...lab, active: false })
      await expect(generate()).rejects.toThrow("connection changed")
      expect(sent).toBe(1)
      await Auth.set("anthropic", credential)
      expect(await Auth.profiles("anthropic")).toEqual([lab, { ...personal, active: false }])
    },
  })
})

test("device sign-ins without account IDs keep their own usage and in-flight worker cooldowns", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await Auth.changeProfile(codex, {
        kind: "add",
        label: "Personal",
        credential: { ...oauth("Personal"), expires: Date.now() + 3600_000 },
      })
      const entry = { providerID: codex, modelID: "m", route: "chatgpt" as const }
      const key = await WorkerSelect.coolingKey(entry, entry.route)
      const [personal] = await Auth.profiles(codex)
      expect(key).toBe(RouteState.accountKey(codex, personal.id))
      const sessionID = "profile-worker"
      const info = await WorkerRecord.start({
        sessionID,
        rootSessionID: "root",
        role: "deep",
        listRole: "deep",
        skipped: [],
        stretch: { entry, startedAt: Date.now(), reason: "first" },
      })
      using _worker = await WorkerLimit.register(sessionID, info, () => {})
      const plugin = await CodexAuthPlugin()
      const options = await plugin.auth!.loader!(() => Auth.get(codex), {
        id: codex,
        name: "ChatGPT",
        source: "custom",
        env: [],
        options: {},
        models: {},
      })
      const send = options.fetch as (input: string, init: RequestInit) => Promise<Response>
      const resetAt = Math.floor(Date.now() / 1000) + 600
      transport(
        () =>
          new Response("{}", {
            headers: {
              "x-codex-primary-window-minutes": "300",
              "x-codex-primary-used-percent": "100",
              "x-codex-primary-reset-at": String(resetAt),
            },
          }),
      )
      await send("https://api.openai.com/v1/responses", { method: "POST", body: "{}" })
      for (let attempt = 0; attempt < 100 && !(await RouteState.cooling(key)); attempt++) await Bun.sleep(5)
      expect((await RouteState.usage(key))?.windows[0].usedPercent).toBe(100)
      await add("Lab")
      const next = await WorkerSelect.coolingKey(entry, entry.route)
      expect(next).not.toBe(key)
      expect(await RouteState.usage(next)).toBeUndefined()
      const limit = await WorkerLimit.detect({
        sessionID,
        info,
        error: { name: "APIError", data: { statusCode: 429 } },
      })
      expect(limit?.until).toBe(resetAt * 1000)
      expect(await RouteState.cooling(next)).toBeUndefined()
      expect((await RouteState.cooling(key))?.until).toBe(resetAt * 1000)
    },
  })
})

test("a late Codex refusal cannot hide or clear models on the next account", async () => {
  await add("Personal")
  const [personal] = await Auth.profiles(codex)
  const started = Promise.withResolvers<void>()
  const result = Promise.withResolvers<Response>()
  transport(() => {
    started.resolve()
    return result.promise
  })
  const refused = new APICallError({
    message: "Model is not supported when using Codex",
    requestBodyValues: {},
    statusCode: 400,
    url: "https://example.test/responses",
    isRetryable: false,
  })
  const pending = ModelRejection.handle(codex, "model-personal", refused, personal.id)
  await started.promise
  await add("Lab")
  await ModelRejection.record(codex, "model-lab")
  result.resolve(Response.json({ models: [{ slug: "model-personal" }] }))
  expect(await pending).toBeUndefined()
  expect(await ModelRejection.rejected(codex, "model-personal")).toBe(false)
  await ModelRejection.clear(codex, personal.id)
  expect(await ModelRejection.rejected(codex, "model-lab")).toBe(true)
  expect((await CodexModels.current()).source).toBe("fallback")
  let requests = 0
  transport(() => {
    requests++
    return Response.json({})
  })
  expect(await ModelRejection.handle(codex, "other", refused, personal.id)).toBeUndefined()
  expect(requests).toBe(0)
  expect(await ModelRejection.rejected(codex, "other")).toBe(false)
})

test("a failed legacy connection update restores the full local profile selection", async () => {
  const provider = "anthropic"
  const active = { type: "api" as const, key: "fixture-active" }
  await Auth.changeProfile(provider, {
    kind: "add",
    label: "Personal",
    credential: { type: "api", key: "fixture-personal" },
  })
  await Auth.changeProfile(provider, { kind: "add", label: "Lab", credential: active })
  const before = await Auth.profiles(provider)
  await Config.setProvider(provider, { options: { timeout: 3000 } })
  // Simulate a config write failure after the credentials were successfully saved.
  const write = spyOn(Config, "setProvider").mockRejectedValueOnce(new Error("configuration write failed"))
  try {
    await expect(
      saveProviderConnection(provider, { key: "fixture-rejected", baseURL: "", api: "responses" }),
    ).rejects.toThrow("configuration write failed")
  } finally {
    write.mockRestore()
    await Config.removeProvider(provider)
  }
  expect(await Auth.profiles(provider)).toEqual(before)
  expect(await Auth.get(provider)).toEqual(active)
})
