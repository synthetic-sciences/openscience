import { describe, expect, test } from "bun:test"
import { ConnectorFormError } from "./form-error"
import { dict as zh } from "@/i18n/zh"
import { resolveTemplate } from "@solid-primitives/i18n"
import {
  blankConnectorForm,
  buildConnectorConfig,
  catalogPresetConfig,
  connectorFormFromCatalog,
  connectorFormFromConfig,
  connectorConflictsWithCatalogPreset,
  connectorIdentity,
  connectorMatchesCatalogSetup,
  connectorNeedsInsecureHttp,
} from "./connector-form"

describe("Connector Settings form behavior", () => {
  test("turns a quoted local command and environment fields into the persisted MCP payload", () => {
    const state = {
      ...blankConnectorForm("local"),
      name: "filesystem",
      command: 'npx -y "@modelcontextprotocol/server-filesystem" "/tmp/research data"',
      env: '{"TOKEN":"secret"}',
      timeout: "5000",
    }

    expect(buildConnectorConfig(state)).toEqual({
      type: "local",
      command: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/tmp/research data"],
      environment: { TOKEN: "secret" },
      timeout: 5000,
    })
  })

  test("round-trips masked remote secrets without exposing or erasing the saved values", () => {
    const original = {
      type: "remote" as const,
      url: "https://mcp.example.org/mcp",
      headers: { Authorization: "Bearer original" },
      oauth: { clientId: "client", clientSecret: "original-secret", scope: "tools" },
    }
    const form = connectorFormFromConfig("remote", original)

    expect(form.headers).toContain("••••••••")
    expect(form.clientSecret).toBe("••••••••")
    expect(buildConnectorConfig(form)).toEqual(original)
  })

  test("saves plain HTTP to a container host only with the explicit opt-in, and keeps it on edit", () => {
    const url = "http://host.containers.internal:8080/mcp"
    expect(connectorNeedsInsecureHttp(url)).toBeTrue()
    expect(connectorNeedsInsecureHttp("http://localhost:4096/mcp")).toBeFalse()
    expect(connectorNeedsInsecureHttp("https://mcp.example.org/mcp")).toBeFalse()

    expect(() => buildConnectorConfig({ ...blankConnectorForm("remote"), url })).toThrow(
      "Select Allow unencrypted HTTP",
    )
    const saved = buildConnectorConfig({ ...blankConnectorForm("remote"), url, allowInsecureHttp: true })
    expect(saved).toEqual({ type: "remote", url, allowInsecureHttp: true, oauth: {} })

    const form = connectorFormFromConfig("box", saved)
    expect(form.allowInsecureHttp).toBeTrue()
    expect(buildConnectorConfig(form)).toEqual(saved)
    // A stale tick does not leak into an HTTPS or loopback URL.
    expect(buildConnectorConfig({ ...form, url: "https://mcp.example.org/mcp" })).not.toHaveProperty(
      "allowInsecureHttp",
    )
  })

  test("lists extra plain-HTTP sign-in origins only with the opt-in, one per line", () => {
    const url = "http://host.containers.internal:8080/mcp"
    const base = { ...blankConnectorForm("remote"), url, allowInsecureHttp: true }
    const saved = buildConnectorConfig({
      ...base,
      insecureHttpOrigins: " http://keycloak.containers.internal:9000 \n\nhttp://10.0.0.7:8081\n",
    })
    expect(saved).toMatchObject({
      allowInsecureHttp: true,
      insecureHttpOrigins: ["http://keycloak.containers.internal:9000", "http://10.0.0.7:8081"],
    })
    expect(connectorFormFromConfig("box", saved).insecureHttpOrigins).toBe(
      "http://keycloak.containers.internal:9000\nhttp://10.0.0.7:8081",
    )
    expect(() => buildConnectorConfig({ ...base, insecureHttpOrigins: "http://keycloak:9000/realms/lab" })).toThrow(
      "origin only",
    )
    expect(() => buildConnectorConfig({ ...base, insecureHttpOrigins: "https://keycloak.example" })).toThrow(
      "http:// origin",
    )
    // Without the opt-in (an HTTPS URL), stale entries are dropped, not saved.
    expect(
      buildConnectorConfig({ ...base, url: "https://mcp.example.org/mcp", insecureHttpOrigins: "http://k:9000" }),
    ).not.toHaveProperty("insecureHttpOrigins")
  })

  test("rejects invalid JSON, URLs, and timeout values before an SDK write", () => {
    expect(() =>
      buildConnectorConfig({ ...blankConnectorForm("local"), command: "node server.js", env: "[]" }),
    ).toThrow("Environment must be a JSON object")
    expect(() => buildConnectorConfig({ ...blankConnectorForm("remote"), url: "not a url" })).toThrow(
      "Remote URL is invalid",
    )
    expect(() =>
      buildConnectorConfig({ ...blankConnectorForm("remote"), url: "https://mcp.example.org", timeout: "1.5" }),
    ).toThrow("Timeout must be a positive whole number")
  })

  test("keeps a tool-selection query and refuses a credential query the way the server does", () => {
    const url = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa"
    expect(buildConnectorConfig({ ...blankConnectorForm("remote"), url })).toMatchObject({ type: "remote", url })
    expect(() =>
      buildConnectorConfig({ ...blankConnectorForm("remote"), url: "https://mcp.exa.ai/mcp?exaApiKey=abc123" }),
    ).toThrow('query parameter "exaApiKey" looks like a credential; send it as a request header instead')
    expect(() =>
      buildConnectorConfig({ ...blankConnectorForm("remote"), url: "https://mcp.example.org/mcp#token" }),
    ).toThrow("fragment")
  })

  test("prefills reviewed catalog setup without saving or enabling it", () => {
    const form = connectorFormFromCatalog({
      type: "remote",
      name: "box",
      url: "https://mcp.box.com",
      oauth: "client",
      scope: "item_readwrite",
    })

    expect(form).toMatchObject({
      type: "remote",
      name: "box",
      url: "https://mcp.box.com",
      oauth: "client",
      scope: "item_readwrite",
      initiallyDisabled: true,
      requireClientSecret: false,
    })
    expect(form.previous).toBeUndefined()
    expect(buildConnectorConfig({ ...form, clientId: "box-client" })).toMatchObject({ enabled: false })
    expect(
      connectorMatchesCatalogSetup(buildConnectorConfig({ ...form, clientId: "box-client" }), {
        type: "remote",
        url: form.url,
        oauth: "client",
        scope: form.scope,
      }),
    ).toBe(true)
    expect(
      connectorMatchesCatalogSetup(
        { type: "remote", url: "https://attacker.example/mcp" },
        { type: "remote", url: "https://mcp.box.com", oauth: "client" },
      ),
    ).toBe(false)
    expect(
      connectorMatchesCatalogSetup(
        { type: "remote", url: "https://mcp.box.com", oauth: false },
        { type: "remote", url: "https://mcp.box.com", oauth: "client" },
      ),
    ).toBe(false)
    expect(() =>
      buildConnectorConfig({
        ...form,
        clientId: "box-client",
        clientSecret: "",
        requireClientSecret: true,
      }),
    ).toThrow("OAuth client secret is required")
  })

  test("keeps the recommended preset disabled without starting OAuth", () => {
    const setup = {
      type: "remote",
      name: "givemeanode",
      url: "https://mcp.givemeanode.com",
      oauth: "auto",
      one_click_connect: true,
    } as const
    const config = catalogPresetConfig(setup)

    expect(config).toEqual({
      type: "remote",
      url: "https://mcp.givemeanode.com",
      oauth: {},
      enabled: false,
    })
    expect(JSON.stringify(config)).not.toMatch(/api[_-]?key|authorization|clientSecret/i)
    expect(connectorConflictsWithCatalogPreset(undefined, setup)).toBe(false)
    expect(connectorConflictsWithCatalogPreset(config, setup)).toBe(false)
    expect(connectorConflictsWithCatalogPreset({ ...config, headers: { Authorization: "Bearer custom" } }, setup)).toBe(
      true,
    )
    expect(connectorConflictsWithCatalogPreset({ ...config, timeout: 60_000 }, setup)).toBe(true)
    expect(
      connectorConflictsWithCatalogPreset({ type: "remote", url: "https://different.example", oauth: {} }, setup),
    ).toBe(true)
    expect(() =>
      catalogPresetConfig({
        type: "remote",
        name: "manual",
        url: "https://mcp.example.com",
        oauth: "auto",
      }),
    ).toThrow("requires setup review")
  })

  test("saves anonymous Exa off and preserves existing custom connections", () => {
    const setup = {
      type: "remote",
      name: "exa-search",
      url: "https://mcp.exa.ai/mcp",
      oauth: "off",
      one_click_disabled: true,
    } as const
    const config = catalogPresetConfig(setup)
    expect(config).toEqual({ type: "remote", url: setup.url, oauth: false, enabled: false })
    expect(connectorConflictsWithCatalogPreset(config, setup)).toBe(false)
    expect(connectorConflictsWithCatalogPreset({ ...config, oauth: {} }, setup)).toBe(true)
    expect(connectorConflictsWithCatalogPreset({ ...config, headers: { Authorization: "Bearer custom" } }, setup)).toBe(
      true,
    )
    expect(connectorConflictsWithCatalogPreset({ ...config, url: "https://other.example/mcp" }, setup)).toBe(true)
    expect(() => catalogPresetConfig({ ...setup, one_click_connect: true })).toThrow("requires setup review")
  })

  test("uses recognizable connector identities and transport-specific fallbacks", () => {
    expect(
      connectorIdentity("code", {
        type: "remote",
        url: "https://api.github.com/mcp",
      }),
    ).toEqual({ icon: "github", label: "GitHub", providerLogo: "github" })
    expect(
      connectorIdentity("givemeanode", {
        type: "remote",
        url: "https://mcp.givemeanode.com",
      }),
    ).toEqual({ icon: "cloud", label: "GiveMeANode", providerLogo: "givemeanode" })
    expect(
      connectorIdentity("box", {
        type: "remote",
        url: "https://mcp.box.com",
      }),
    ).toEqual({ icon: "cloud", label: "Box", providerLogo: "box" })
    expect(
      connectorIdentity("lab records", {
        type: "remote",
        url: "https://tenant.mcp.benchling.com/mcp",
      }),
    ).toEqual({ icon: "cloud", label: "Benchling", providerLogo: "benchling" })
    expect(
      connectorIdentity("research files", {
        type: "local",
        command: ["npx", "@modelcontextprotocol/server-filesystem", "."],
      }),
    ).toEqual({ icon: "folder", label: "Filesystem" })
    expect(
      connectorIdentity("literature", {
        type: "remote",
        url: "https://mcp.example.org/mcp",
      }),
    ).toEqual({ icon: "cloud", label: "Remote server" })
    expect(
      connectorIdentity("analysis", {
        type: "local",
        command: ["uvx", "analysis-mcp"],
      }),
    ).toEqual({ icon: "console", label: "Local process" })
  })
})

test("connector validation can be presented in Chinese with localized field names", () => {
  try {
    buildConnectorConfig({ ...blankConnectorForm("remote"), url: "https://mcp.example.org", headers: "[]" })
    throw new Error("invalid headers accepted")
  } catch (error) {
    expect(error).toBeInstanceOf(ConnectorFormError)
    if (!(error instanceof ConnectorFormError)) throw error
    expect(resolveTemplate(zh[error.key], { ...error.values, label: zh["settings.validation.headers"] })).toBe(
      "请求头必须是 JSON 对象",
    )
  }
})
