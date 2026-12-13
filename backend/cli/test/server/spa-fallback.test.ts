import { describe, expect, test } from "bun:test"
import path from "path"
import { Instance } from "../../src/project/instance"
import { Server } from "../../src/server/server"
import { Log } from "../../src/util/log"
import { WEB_INDEX } from "../../src/web/assets"
import { mountedFetch, normalizeBasePath } from "../../src/web/base-path"

const projectRoot = path.join(__dirname, "../..")
Log.init({ print: false })

// The manifest is gitignored, so a fresh clone has none and the SPA test
// skips. CI builds frontend/workspace before this suite runs, and a skip there
// would hide a workflow that stopped building it, so fail instead.
const spa = process.env.CI ? test : test.skipIf(!WEB_INDEX)

describe("spa fallback", () => {
  test("validates a mount before a listener can use it", () => {
    expect(normalizeBasePath("/")).toBe("")
    expect(normalizeBasePath("/lab-1/app_2.0/")).toBe("/lab-1/app_2.0")
    for (const path of ["relative", "//example.org", "/a//b", "/a/..", "/./x", "/a%2fb", "/a?b", "/a#b", "/a\\b"]) {
      expect(() => normalizeBasePath(path)).toThrow("--base-path")
    }
  })

  test("a mounted listener matches whole segments and preserves the API and origin guards", async () => {
    const mounted = mountedFetch(Server.App(), "/lab/app")
    const call = (path: string, init?: RequestInit) => mounted(new Request("http://localhost" + path, init))
    const redirect = await call("/lab/app?project=one%20two")
    expect(redirect.status).toBe(308)
    expect(redirect.headers.get("location")).toBe("/lab/app/?project=one%20two")
    expect((await call("/global/health")).status).toBe(404)
    expect((await call("/lab/application/global/health")).status).toBe(404)
    expect((await call("/lab/app/global/health", { headers: { origin: "https://untrusted.example" } })).status).toBe(
      403,
    )
    expect(await (await call("/lab/app/global/health/")).json()).toMatchObject({ healthy: true })
    const missing = await call("/lab/app/api/missing")
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ path: "/api/missing" })
    expect((await Server.App().request("http://localhost/global/health")).status).toBe(200)
  })

  spa("direct visits and deep links serve the mounted bundle with working assets", async () => {
    const mounted = mountedFetch(Server.App(), "/lab/app")
    for (const path of ["/", "/index.html", "/prj_example/session/new"]) {
      const page = await mounted(new Request("http://localhost/lab/app" + path))
      expect(page.status).toBe(200)
      expect(page.headers.get("cache-control")).toBe("no-cache")
      const document = await page.text()
      expect(document).toContain('data-openscience-base-path="/lab/app"')
      const assets = Array.from(document.matchAll(/(?:href|src)="([^"]+)"/g), (match) => match[1]!)
      expect(assets.some((url) => url.endsWith(".js"))).toBe(true)
      expect(assets.every((url) => url.startsWith("/lab/app/"))).toBe(true)
      const script = assets.find((url) => url.includes("/assets/") && url.endsWith(".js"))!
      const response = await mounted(new Request("http://localhost" + script))
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("javascript")
      expect(response.headers.get("cache-control")).toContain("immutable")
    }
  })

  test("unmatched API-shaped request under /settings gets a JSON 404, not SPA HTML", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const fetch = Server.internalFetch()
        const response = await fetch("http://openscience.internal/settings/nonexistent", {
          headers: { "content-type": "application/json" },
        })

        expect(response.status).toBe(404)
        expect(response.headers.get("content-type")).toContain("application/json")

        const text = await response.text()
        expect(text.startsWith("<")).toBe(false)
        expect(JSON.parse(text)).toEqual({ error: "not_found", path: "/settings/nonexistent" })
      },
    })
  })

  spa("browser navigation to an unmatched route still gets the SPA index.html", async () => {
    if (!WEB_INDEX) {
      throw new Error(
        "src/web/assets.generated.ts is missing: build frontend/workspace, then run script/generate-web-assets.ts",
      )
    }
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const fetch = Server.internalFetch()
        const response = await fetch("http://openscience.internal/definitely/not/a/route", {
          headers: { accept: "text/html" },
        })

        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).toContain("text/html")
        expect(response.headers.get("content-security-policy")).toContain("default-src 'self'")

        const text = await response.text()
        expect(text.toLowerCase().startsWith("<!doctype")).toBe(true)
      },
    })
  })

  test("unmatched /api/* request returns a structured 404", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const fetch = Server.internalFetch()
        const response = await fetch("http://openscience.internal/api/also-nonexistent")

        expect(response.status).toBe(404)
        expect(response.headers.get("content-type")).toContain("application/json")
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(await response.json()).toEqual({
          error: "not_found",
          detail: "API route not found",
          path: "/api/also-nonexistent",
        })
      },
    })
  })

  test("GET /settings/local/ (trailing slash) resolves to the real route, not the catch-all", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const fetch = Server.internalFetch()
        const response = await fetch("http://openscience.internal/settings/local/", {
          headers: { "content-type": "application/json" },
        })

        expect(response.status).toBe(200)
        expect(response.headers.get("content-type")).toContain("application/json")

        const body = await response.json()
        expect(Array.isArray(body.presets)).toBe(true)
      },
    })
  })
})
