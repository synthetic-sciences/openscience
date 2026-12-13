import { afterEach, expect, test } from "bun:test"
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
      await ModelRejection.clear(provider)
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
