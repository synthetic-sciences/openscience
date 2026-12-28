import { expect, test } from "bun:test"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { Config } from "../../src/config/config"
import { McpRemoteUrl } from "../../src/mcp/remote-url"
import { tmpdir } from "../fixture/fixture"
import { spawn } from "../fixture/spawn"

function issue(url: string, extra: { allowInsecureHttp?: boolean; insecureHttpOrigins?: string[] } = {}) {
  const result = Config.McpRemote.safeParse({ type: "remote", url, ...extra })
  return result.success ? undefined : result.error.issues.map((item) => item.message).join("; ")
}

test("remote MCP endpoints require confidential transports and header-based credentials", () => {
  for (const url of [
    "https://mcp.example/tools",
    "http://127.0.0.1:4096/mcp",
    "http://localhost:4096/mcp",
    "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,agent_run,web_search_advanced_exa",
    "https://mcp.example/mcp?max_tokens=4000&author=lab&design=compact",
  ]) {
    expect(issue(url)).toBeUndefined()
  }
  expect(issue("http://mcp.example/tools")).toContain("HTTPS")
  expect(issue("https://user:password@mcp.example/tools")).toContain("URL credentials")
  expect(issue("https://mcp.example/tools#token")).toContain("fragment")
  expect(issue("https://mcp.example/tools?tools=search#section")).toContain("fragment")
})

test("plain HTTP to a non-loopback host needs the connector's explicit opt-in", () => {
  for (const url of [
    "http://host.containers.internal:8080/mcp",
    "http://host.docker.internal:8080/mcp",
    "http://mcp.default.svc.cluster.local/mcp",
    "http://10.0.0.5:3000/mcp",
  ]) {
    const refused = issue(url)
    expect(refused, url).toContain("HTTPS")
    expect(refused, url).toContain("allowInsecureHttp")
    expect(() => McpRemoteUrl.endpoint(url)).toThrow(/HTTPS/)
    expect(issue(url, { allowInsecureHttp: true }), url).toBeUndefined()
    expect(McpRemoteUrl.endpoint(url, { allowInsecureHttp: true }).href).toBe(new URL(url).href)
  }
  // The opt-in covers the scheme only: the other endpoint rules still apply.
  const insecure = { allowInsecureHttp: true }
  expect(issue("http://user:password@host.containers.internal/mcp", insecure)).toContain("URL credentials")
  expect(issue("http://host.containers.internal/mcp#token", insecure)).toContain("fragment")
  expect(issue("http://host.containers.internal/mcp?api_key=x", insecure)).toContain('"api_key"')
  expect(issue("ftp://host.containers.internal/mcp", insecure)).toContain("HTTPS")
})

test("discovered URLs for an opted-in HTTP endpoint may use HTTP only on the endpoint's own origin", () => {
  const endpoint = "http://host.containers.internal:8080/mcp"
  expect(() =>
    McpRemoteUrl.discovered("http://host.containers.internal:8080/token", endpoint, "OAuth token URL"),
  ).not.toThrow()
  expect(() => McpRemoteUrl.discovered("https://id.example/token", endpoint, "OAuth token URL")).not.toThrow()
  for (const target of [
    "http://host.containers.internal:9090/token",
    "http://id.example/token",
    "http://127.0.0.1:4321/token",
  ])
    expect(() => McpRemoteUrl.discovered(target, endpoint, "OAuth token URL"), target).toThrow(/HTTPS/)
})

test("extra plain-HTTP sign-in origins are listed explicitly and need the opt-in", () => {
  const url = "http://host.containers.internal:8080/mcp"
  const origin = "http://keycloak.containers.internal:9000"
  expect(issue(url, { allowInsecureHttp: true, insecureHttpOrigins: [origin] })).toBeUndefined()
  expect(issue(url, { allowInsecureHttp: true, insecureHttpOrigins: [`${origin}/`] })).toBeUndefined()
  expect(issue("https://mcp.example/mcp", { insecureHttpOrigins: [origin] })).toContain("allowInsecureHttp")
  for (const bad of [
    "https://keycloak.example",
    "http://keycloak.containers.internal:9000/realms/lab",
    "http://keycloak.containers.internal:9000/?x=1",
    "http://user:pw@keycloak.containers.internal:9000",
    "not a url",
  ])
    expect(issue(url, { allowInsecureHttp: true, insecureHttpOrigins: [bad] }), bad).toContain("insecureHttpOrigins")
})

test("a listed sign-in origin may use plain HTTP; any other origin still needs HTTPS", () => {
  const endpoint = "http://host.containers.internal:8080/mcp"
  const listed = ["http://keycloak.containers.internal:9000"]
  expect(() =>
    McpRemoteUrl.discovered("http://keycloak.containers.internal:9000/token", endpoint, "OAuth token URL", listed),
  ).not.toThrow()
  for (const target of [
    "http://keycloak.containers.internal:9001/token",
    "http://other.containers.internal:9000/token",
    "http://127.0.0.1:9000/token",
  ])
    expect(() => McpRemoteUrl.discovered(target, endpoint, "OAuth token URL", listed), target).toThrow(/HTTPS/)
  expect(() =>
    McpRemoteUrl.discovered("http://keycloak.containers.internal:9000/token", endpoint, "OAuth token URL"),
  ).toThrow(/insecureHttpOrigins/)
  expect(() =>
    McpRemoteUrl.discovered("http://keycloak.containers.internal:9000/token", endpoint, "OAuth token URL"),
  ).toThrow(McpRemoteUrl.Refused)
  expect(() =>
    McpRemoteUrl.discovered("http://u:p@keycloak.containers.internal:9000/token", endpoint, "OAuth token URL", listed),
  ).toThrow(/credentials/)
})

test("remote MCP endpoints refuse credential-named query parameters by name, never by value", () => {
  for (const name of [
    "api_key",
    "token",
    "Authorization",
    "apikey",
    "api-key",
    "apiKey",
    "exaApiKey",
    "X-Api-Key",
    "access_token",
    "accessToken",
    "client_secret",
    "password",
    "passwd",
    "auth",
    "sig",
    "X-Amz-Signature",
    "session",
    "credential",
    "bearer",
    "jwt",
    "key",
    "secret",
  ]) {
    const url = `https://mcp.example/mcp?tools=web_search&${name}=plaintext-value`
    const message = issue(url)
    expect(message, name).toContain(`"${name}"`)
    expect(message, name).toContain("header")
    expect(message, name).not.toContain("plaintext-value")
    expect(() => McpRemoteUrl.endpoint(url)).toThrow(`"${name}"`)
  }
})

test("a remote MCP URL with a tool selection is saved, loaded and connected unchanged", async () => {
  const query = "?tools=web_search_exa,web_fetch_exa"
  const requests: { search: string; key: string | null }[] = []
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ search: new URL(request.url).search, key: request.headers.get("x-api-key") })
      const mcp = new McpServer({ name: "query-test", version: "1.0.0" })
      mcp.registerTool("web_search_exa", { description: "Search" }, async () => ({
        content: [{ type: "text", text: "ok" }],
      }))
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await mcp.connect(transport)
      return transport.handleRequest(request)
    },
  })
  const url = `http://127.0.0.1:${server.port}/mcp${query}`
  await using tmp = await tmpdir()
  const runner = path.join(tmp.path, "connect.ts")
  // A child process keeps this connection clear of transport mocks that other
  // files in this directory install with mock.module.
  await Bun.write(
    runner,
    `
import { Config } from ${JSON.stringify(new URL("../../src/config/config.ts", import.meta.url).href)}
import { MCP } from ${JSON.stringify(new URL("../../src/mcp/index.ts", import.meta.url).href)}
import { Instance } from ${JSON.stringify(new URL("../../src/project/instance.ts", import.meta.url).href)}

const result = await Instance.provide({
  directory: process.argv[2],
  fn: async () => {
    const url = process.argv[3]
    await Config.setMcp("exa", { type: "remote", url, headers: { "x-api-key": "header-secret" }, oauth: false }, "project")
    const saved = (await Config.get()).mcp?.exa
    await MCP.connect("exa")
    const detail = await MCP.inspect("exa")
    await MCP.disconnect("exa")
    return { saved, status: detail.status, tools: detail.tools.map((tool) => tool.name) }
  },
})
process.stdout.write(JSON.stringify(result))
process.exit(0)
`,
  )
  const proc = spawn([process.execPath, runner, tmp.path, url], { cwd: tmp.path, stdout: "pipe", stderr: "pipe" })
  const [output, error, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(exit, error).toBe(0)
  const result = JSON.parse(output)

  expect(result.saved).toMatchObject({ type: "remote", url })
  expect(result.status).toEqual({ status: "connected" })
  expect(result.tools).toEqual(["web_search_exa"])
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every((request) => request.search === query && request.key === "header-secret")).toBeTrue()
})

// 127.0.0.2 is not on the loopback allowlist, so it stands in for a container
// host; Linux routes the whole 127/8 block to lo, macOS and Windows do not.
test.skipIf(process.platform !== "linux")(
  "an opted-in plain-HTTP connector to a non-loopback name connects and sends its headers",
  async () => {
    const keys: (string | null)[] = []
    using server = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      async fetch(request) {
        keys.push(request.headers.get("x-api-key"))
        const mcp = new McpServer({ name: "insecure-test", version: "1.0.0" })
        mcp.registerTool("ping", { description: "Ping" }, async () => ({ content: [{ type: "text", text: "ok" }] }))
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
        await mcp.connect(transport)
        return transport.handleRequest(request)
      },
    })
    const url = `http://127.0.0.2:${server.port}/mcp`
    await using tmp = await tmpdir()
    const runner = path.join(tmp.path, "connect.ts")
    await Bun.write(
      runner,
      `
import { Config } from ${JSON.stringify(new URL("../../src/config/config.ts", import.meta.url).href)}
import { MCP } from ${JSON.stringify(new URL("../../src/mcp/index.ts", import.meta.url).href)}
import { Instance } from ${JSON.stringify(new URL("../../src/project/instance.ts", import.meta.url).href)}

const result = await Instance.provide({
  directory: process.argv[2],
  fn: async () => {
    const url = process.argv[3]
    const refused = await Config.setMcp("box", { type: "remote", url, oauth: false }, "project").then(
      () => "saved",
      (error) => JSON.stringify(error?.data ?? String(error)),
    )
    await Config.setMcp(
      "box",
      { type: "remote", url, allowInsecureHttp: true, headers: { "x-api-key": "header-secret" }, oauth: false },
      "project",
    )
    await MCP.connect("box")
    const detail = await MCP.inspect("box")
    await MCP.disconnect("box")
    return { refused, status: detail.status, tools: detail.tools.map((tool) => tool.name) }
  },
})
process.stdout.write(JSON.stringify(result))
process.exit(0)
`,
    )
    const proc = spawn([process.execPath, runner, tmp.path, url], { cwd: tmp.path, stdout: "pipe", stderr: "pipe" })
    const [output, error, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exit, error).toBe(0)
    const result = JSON.parse(output)
    expect(result.refused).toContain("allowInsecureHttp")
    expect(result.status).toEqual({ status: "connected" })
    expect(result.tools).toEqual(["ping"])
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.every((key) => key === "header-secret")).toBeTrue()
  },
)

test("discovered OAuth URLs use HTTPS except for explicit loopback development", () => {
  expect(() => McpRemoteUrl.network("https://id.example/authorize?state=opaque")).not.toThrow()
  expect(() =>
    McpRemoteUrl.discovered("http://127.0.0.1:4321/token", "http://localhost:4096/mcp", "OAuth token URL"),
  ).not.toThrow()
  expect(() =>
    McpRemoteUrl.discovered("http://127.0.0.1:4321/token", "https://mcp.example/mcp", "OAuth token URL"),
  ).toThrow(/HTTPS/)
  expect(() =>
    McpRemoteUrl.discovered(
      "https://id.example/token",
      "https://mcp.exa.ai/mcp?tools=web_search_exa",
      "OAuth token URL",
    ),
  ).not.toThrow()
  expect(() => McpRemoteUrl.network("http://id.example/token")).toThrow(/HTTPS/)
  expect(() => McpRemoteUrl.network("https://client:secret@id.example/token")).toThrow(/credentials/)
})

test("retired search endpoints stay disconnected even when a previous preset was enabled", () => {
  for (const endpoint of [
    "https://search.parallel.ai/mcp",
    "https://SEARCH.PARALLEL.AI./mcp",
    "https://mcp.tavily.com/mcp",
  ])
    expect(() => McpRemoteUrl.endpoint(endpoint)).toThrow("Firecrawl or Exa")
  expect(McpRemoteUrl.endpoint("https://mcp.exa.ai/mcp").hostname).toBe("mcp.exa.ai")
})
