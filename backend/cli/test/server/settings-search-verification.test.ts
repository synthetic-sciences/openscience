import { expect, test } from "bun:test"
import { SearchSettingsRoutes } from "../../src/server/routes/settings/search"
import { researchSearchAccess } from "../../src/tool/research-search"
import { ResearchSearch } from "../../src/research/search"

test("reads search configuration without spending and binds one live check to the reviewed credential", async () => {
  let key = "test-key-first"
  const requests: string[] = []
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      requests.push(req.headers.get("authorization") ?? "")
      return Response.json({ success: true, data: { web: [{ url: "https://example.com" }] }, creditsUsed: 1 })
    },
  })
  try {
    const app = SearchSettingsRoutes({
      access: async () => ({ key }),
      search: (input, options) =>
        ResearchSearch.search(input, {
          ...options,
          fetch: ((_, options) => fetch(upstream.url, options)) as typeof fetch,
        }),
    })
    const check = (binding: string) =>
      app.request("/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ binding }),
      })
    const status = await (await app.request("/")).json()
    expect(status).toMatchObject({ route: "firecrawl", configured: true })
    expect(JSON.stringify(status)).not.toContain(key)
    expect(requests).toEqual([])
    key = "test-key-next"
    expect(await (await check(status.binding)).json()).toMatchObject({ outcome: "changed" })
    expect(requests).toEqual([])
    const next = await (await app.request("/")).json()
    expect(await (await check(next.binding)).json()).toMatchObject({ outcome: "verified" })
    expect(requests).toHaveLength(1)
  } finally {
    upstream.stop(true)
  }
})

test("disabled and missing search credentials never authorize a live check", async () => {
  const app = SearchSettingsRoutes({ access: async () => ({ preference: "off", key: "secret", exaKey: "secret" }) })
  expect(await (await app.request("/")).json()).toEqual({ configured: false, route: "none", preference: "off" })
})

test("choosing an Exa key persists on this server, stays encrypted and can be recovered without spending", async () => {
  const { Global } = await import("../../src/global")
  const { CredentialsRoutes } = await import("../../src/server/routes/settings/credentials")
  const path = await import("node:path")
  const { rm } = await import("node:fs/promises")
  const filepath = path.join(Global.Path.data, "credentials.json")
  const preference = path.join(Global.Path.config, "search-provider.json")
  const previous = await Bun.file(filepath)
    .text()
    .catch(() => undefined)
  const previousPreference = await Bun.file(preference)
    .text()
    .catch(() => undefined)
  const key = "exa-test-only-local"
  const put = (body: unknown) => ({
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  try {
    await Bun.write(filepath, "{}")
    const app = SearchSettingsRoutes()
    for (const retired of ["parallel", "ace"]) {
      await Bun.write(preference, JSON.stringify({ provider: retired }))
      expect(await researchSearchAccess()).toEqual({ preference: "off" })
      expect((await app.request("/", put({ preference: retired }))).ok).toBe(false)
    }
    expect(await (await app.request("/", put({ preference: "exa" }))).json()).toMatchObject({
      route: "exa",
      preference: "exa",
      configured: false,
    })
    const stored = await CredentialsRoutes().request("/exa", put({ fields: { api_key: key } }))
    expect(stored.ok).toBe(true)
    expect(await stored.text()).not.toContain(key)
    expect(await Bun.file(filepath).text()).not.toContain(key)
    expect(Object.values(process.env)).not.toContain(key)
    expect(await researchSearchAccess()).toEqual({ preference: "exa", exaKey: key })
    const next = await (await SearchSettingsRoutes().request("/")).json()
    expect(next).toMatchObject({ route: "exa", preference: "exa", configured: true })
    expect(next.binding).toHaveLength(64)
    await Bun.write(
      filepath,
      JSON.stringify({ exa: { fields: { api_key: "unreadable" }, updated_at: new Date().toISOString() } }),
    )
    expect(await (await app.request("/")).json()).toMatchObject({
      route: "exa",
      configured: false,
      problem: "unreadable",
    })
    await expect(researchSearchAccess()).rejects.toThrow("no other funding source was used")
    expect(await (await app.request("/", put({ preference: "firecrawl" }))).json()).toMatchObject({
      route: "firecrawl",
      preference: "firecrawl",
      configured: false,
    })
    const verification = await app.request("/verify", { ...put({ binding: next.binding }), method: "POST" })
    expect(await verification.json()).toMatchObject({ outcome: "changed" })
  } finally {
    if (previous === undefined) await rm(filepath, { force: true })
    else await Bun.write(filepath, previous)
    if (previousPreference === undefined) await rm(preference, { force: true })
    else await Bun.write(preference, previousPreference)
  }
})
