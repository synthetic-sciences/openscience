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

test("shows missing and selected Ace access without dispatching or disclosing credentials", async () => {
  let access: Awaited<ReturnType<typeof researchSearchAccess>> = { snapshot: null }
  const app = SearchSettingsRoutes({ access: async () => access })
  expect(await (await app.request("/")).json()).toEqual({ configured: false, route: "none" })
  access = {
    snapshot: { user_id: "user", account: "private-auth", api_key: "test-managed-key", organization_id: "team-alpha" },
  }
  const status = await (await app.request("/")).json()
  expect(status).toMatchObject({ configured: true, route: "ace", workspace: "team-alpha" })
  expect(JSON.stringify(status)).not.toContain("test-managed-key")
})
