import type { Hono } from "hono"
import { getPathNoStrict } from "hono/utils/url"

export function normalizeBasePath(value = "") {
  if (!value || value === "/") return ""
  const path = value.replace(/\/$/, "")
  if (
    !path.startsWith("/") ||
    path
      .slice(1)
      .split("/")
      .some((part) => !/^[A-Za-z0-9._~-]+$/.test(part) || part === "." || part === "..")
  ) {
    throw new Error("Expected --base-path to be an absolute URL path such as /lab/openscience")
  }
  return path
}

export function mountPath(env: unknown) {
  return env && typeof env === "object" && "basePath" in env && typeof env.basePath === "string" ? env.basePath : ""
}

// Keep the original Bun request for socket upgrades, aborts and streaming bodies.
// Internal callers omit the mount and continue to use the root API contract.
export const routePath: Hono["getPath"] = (request, options) =>
  getPathNoStrict(request).slice(mountPath(options?.env).length) || "/"

export function mountedFetch(app: Hono, basePath: string): Hono["fetch"] {
  if (!basePath) return app.fetch
  return (request, server) => {
    const url = new URL(request.url)
    if (url.pathname === basePath) {
      return new Response(null, { status: 308, headers: { location: basePath + "/" + url.search } })
    }
    if (!url.pathname.startsWith(basePath + "/")) return new Response("Not found", { status: 404 })
    return app.fetch(request, { server, basePath })
  }
}
