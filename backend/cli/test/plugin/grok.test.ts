import { afterEach, beforeEach, expect, test } from "bun:test"
import { Auth } from "../../src/auth"
import { GROK_ENDPOINT, GROK_PROVIDER, GrokAuthPlugin } from "../../src/plugin/grok"
import { Instance } from "../../src/project/instance"
import { Provider } from "../../src/provider/provider"
import { ProviderAuth } from "../../src/provider/auth"
import { tmpdir } from "../fixture/fixture"

const original = globalThis.fetch
const key = "OPENSCIENCE_XAI_OAUTH_CLIENT_ID"
const prior = process.env[key]
const fixture: Auth.Oauth = { type: "oauth", access: "old-access", refresh: "refresh", expires: 1 }
const device = {
  verification_uri: "https://auth.x.ai/activate",
  device_code: "private-code",
  user_code: "ABCD-1234",
  interval: 1,
  expires_in: 60,
}

function transport(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {}),
    { preconnect: original.preconnect },
  )
}

beforeEach(() => {
  process.env[key] = "test-registration"
})

afterEach(async () => {
  globalThis.fetch = original
  if (prior === undefined) delete process.env[key]
  else process.env[key] = prior
  await Auth.remove(GROK_PROVIDER)
  await Auth.remove("xai")
  await Instance.disposeAll()
})

async function loader() {
  const plugin = await GrokAuthPlugin()
  const options = await plugin.auth!.loader!(() => Auth.get(GROK_PROVIDER), {
    id: GROK_PROVIDER,
    name: "Grok",
    source: "custom",
    env: [],
    options: {},
    models: {},
  })
  return options.fetch as (url: string, init?: RequestInit) => Promise<Response>
}

test("Grok sign-in is absent unless this installation has its own client", async () => {
  delete process.env[key]
  expect((await GrokAuthPlugin()).auth).toBeUndefined()
})

test("device authorization keeps the private code off the UI and the metered route intact", async () => {
  await using dir = await tmpdir({ git: true })
  await Auth.set("xai", { type: "api", key: "separate-metered-route" })
  await Instance.provide({
    directory: dir.path,
    fn: async () => {
      expect((await ProviderAuth.methods())[GROK_PROVIDER]?.[0]?.type).toBe("oauth")
      let polls = 0
      transport((url, init) => {
        const body = new URLSearchParams(String(init.body))
        expect(body.get("client_id")).toBe("test-registration")
        expect(init.redirect).toBe("error")
        if (url === "https://auth.x.ai/oauth2/device/code") return Response.json(device)
        expect(url).toBe("https://auth.x.ai/oauth2/token")
        expect(body.get("device_code")).toBe(device.device_code)
        if (++polls === 1) return Response.json({ error: "authorization_pending" }, { status: 400 })
        return Response.json({ access_token: "fresh", refresh_token: "new-refresh", expires_in: 3600 })
      })
      const request = { providerID: GROK_PROVIDER, method: 0 }
      const result = await ProviderAuth.authorize(request)
      expect(result?.instructions).toContain(device.user_code)
      expect(JSON.stringify(result)).not.toContain(device.device_code)
      await ProviderAuth.callback(request)
      expect(polls).toBe(2)
      expect(await Auth.get(GROK_PROVIDER)).toMatchObject({ type: "oauth", access: "fresh", refresh: "new-refresh" })
      expect(await Auth.get("xai")).toMatchObject({ type: "api", key: "separate-metered-route" })
      await expect(ProviderAuth.callback(request)).rejects.toThrow("already been used")
      globalThis.fetch = original
      const providers = await Provider.list()
      expect(providers.xai?.source).toBe("api")
      const model = Object.values(providers[GROK_PROVIDER]?.models ?? {})[0]
      expect(model?.api.url).toBe(GROK_ENDPOINT)
      expect(model?.cost.input).toBe(0)
      const language = await Provider.getLanguage(model!)
      expect(language.modelId).toBe(model!.api.id)
    },
  })
})

test("a lookalike verification link cannot be offered to the person", async () => {
  transport(() => Response.json({ ...device, verification_uri: "https://auth.x.ai.example.com/activate" }))
  const method = (await GrokAuthPlugin()).auth!.methods[0]!
  if (method.type !== "oauth") throw new Error("Missing device authorization")
  await expect(method.authorize()).rejects.toThrow("Unexpected")
})

test("concurrent expired requests share renewal, refuse redirects and never send tokens to another endpoint", async () => {
  await Auth.set(GROK_PROVIDER, fixture)
  const request = await loader()
  let refreshes = 0
  let calls = 0
  transport(async (url, init) => {
    expect(init.redirect).toBe("error")
    if (url === "https://auth.x.ai/oauth2/token") {
      refreshes++
      expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("refresh")
      await Bun.sleep(40)
      return Response.json({ access_token: "renewed", expires_in: 3600 })
    }
    expect(url).toBe(GROK_ENDPOINT + "/responses")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer renewed")
    calls++
    return new Response("ok")
  })
  for (const url of [
    "https://api.x.ai/v1/responses",
    GROK_ENDPOINT + "/files",
    "https://cli-chat-proxy.grok.com.example.com/v1/responses",
  ]) {
    await expect(request(url)).rejects.toThrow("only authorizes")
  }
  await Promise.all([request(GROK_ENDPOINT + "/responses"), request(GROK_ENDPOINT + "/responses")])
  expect(refreshes).toBe(1)
  expect(calls).toBe(2)
  expect(await Auth.get(GROK_PROVIDER)).toMatchObject({ access: "renewed", refresh: "refresh" })
})

test("disconnect during renewal cannot restore access or send a model request", async () => {
  await Auth.set(GROK_PROVIDER, fixture)
  const request = await loader()
  transport(async (url) => {
    expect(url).toBe("https://auth.x.ai/oauth2/token")
    await Auth.remove(GROK_PROVIDER)
    return Response.json({ access_token: "late", refresh_token: "late-refresh", expires_in: 3600 })
  })
  await expect(request(GROK_ENDPOINT + "/responses")).rejects.toThrow("connection changed")
  expect(await Auth.get(GROK_PROVIDER)).toBeUndefined()
  await expect(request(GROK_ENDPOINT + "/responses")).rejects.toThrow("disconnected")
})

test("restarting a device login retires its previous code before the first poll", async () => {
  transport(() => Response.json(device))
  const method = (await GrokAuthPlugin()).auth!.methods[0]!
  if (method.type !== "oauth") throw new Error("Missing device authorization")
  const first = await method.authorize()
  if (first.method !== "auto") throw new Error("Missing device poll")
  await method.authorize()
  await expect(first.callback()).rejects.toThrow("newer Grok sign-in")
})
