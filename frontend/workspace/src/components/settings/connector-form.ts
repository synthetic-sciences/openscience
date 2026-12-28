import { ConnectorFormError } from "./form-error"
import type { Config } from "@synsci/sdk/v2/client"
import { McpUrl } from "@synsci/util/mcp-url"
import { formatConnectorCommand, parseConnectorCommand } from "./connector-command"

type McpConfig = NonNullable<Config["mcp"]>[string]
export type McpType = "local" | "remote"
export type OAuthMode = "off" | "auto" | "client"
export type ConfiguredMcp = Extract<McpConfig, { type: McpType }>
type ConnectorIdentityIcon = "cloud" | "console" | "discord" | "folder" | "github" | "server"

export interface ConnectorIdentity {
  icon: ConnectorIdentityIcon
  label: string
  providerLogo?: string
}

const MASK = "••••••••"

export interface ConnectorFormState {
  name: string
  type: McpType
  command: string
  url: string
  env: string
  headers: string
  oauth: OAuthMode
  clientId: string
  clientSecret: string
  scope: string
  timeout: string
  /** The explicit opt-in to plain HTTP to a non-loopback host. */
  allowInsecureHttp: boolean
  /** Extra plain-HTTP sign-in origins, one per line. */
  insecureHttpOrigins: string
  initiallyDisabled: boolean
  requireClientSecret: boolean
  previous?: ConfiguredMcp
}

export interface CatalogConnectorSetup {
  type: "remote"
  name: string
  url: string
  oauth: "auto" | "client" | "off"
  scope?: string
  confidential_client?: boolean
  one_click_disabled?: boolean
  one_click_connect?: boolean
}

export function blankConnectorForm(type: McpType): ConnectorFormState {
  return {
    name: "",
    type,
    command: "",
    url: "",
    env: "",
    headers: "",
    oauth: "auto",
    clientId: "",
    clientSecret: "",
    scope: "",
    timeout: "",
    allowInsecureHttp: false,
    insecureHttpOrigins: "",
    initiallyDisabled: false,
    requireClientSecret: false,
  }
}

/** Whether the form's URL is plain HTTP to a host other than localhost, the
 * case that needs the "Allow unencrypted HTTP" opt-in. */
export function connectorNeedsInsecureHttp(url: string) {
  const trimmed = url.trim()
  return URL.canParse(trimmed) && McpUrl.insecureHttp(new URL(trimmed))
}

export function connectorFormFromCatalog(setup: CatalogConnectorSetup): ConnectorFormState {
  return {
    ...blankConnectorForm("remote"),
    name: setup.name,
    url: setup.url,
    oauth: setup.oauth,
    scope: setup.scope ?? "",
    initiallyDisabled: true,
    requireClientSecret: setup.confidential_client === true,
  }
}

/** Build the only state a reviewed one-click preset may persist. It lands off;
 * enabling it or starting browser OAuth remains a separate user action. */
export function catalogPresetConfig(setup: CatalogConnectorSetup) {
  if (
    (!setup.one_click_disabled && !setup.one_click_connect) ||
    setup.oauth === "client" ||
    (setup.one_click_connect && setup.oauth !== "auto")
  ) {
    throw new Error("This catalog entry requires setup review")
  }
  const disabled = buildConnectorConfig(connectorFormFromCatalog(setup))
  if (disabled.type !== "remote" || disabled.enabled !== false) {
    throw new Error("Catalog preset must be saved disabled")
  }
  return disabled
}

export function connectorConflictsWithCatalogPreset(config: ConfiguredMcp | undefined, setup: CatalogConnectorSetup) {
  if (!config) return false
  return (
    !connectorMatchesCatalogSetup(config, setup) ||
    config.type !== "remote" ||
    Boolean(config.headers && Object.keys(config.headers).length) ||
    Boolean(config.timeout)
  )
}

export function connectorMatchesCatalogSetup(
  config: ConfiguredMcp | undefined,
  setup: {
    type: "remote"
    url: string
    oauth: "auto" | "client" | "off"
    scope?: string
    confidential_client?: boolean
  },
) {
  if (config?.type !== "remote") return false
  try {
    if (new URL(config.url).href !== new URL(setup.url).href) return false
    if (setup.oauth === "off") return config.oauth === false
    if (setup.oauth === "auto") {
      return config.oauth !== false && (!config.oauth || !("clientId" in config.oauth))
    }
    if (!config.oauth || !("clientId" in config.oauth) || !config.oauth.clientId) return false
    if (setup.confidential_client && !config.oauth.clientSecret) return false
    return setup.scope === undefined || config.oauth.scope === setup.scope
  } catch {
    return false
  }
}

/**
 * Gives common connectors a recognizable identity without pretending every
 * MCP server has a bespoke brand asset. Unknown entries fall back to their
 * transport, so a remote server never looks identical to a local process.
 */
export function connectorIdentity(name: string, config: ConfiguredMcp): ConnectorIdentity {
  const target = config.type === "remote" ? config.url : [name, ...config.command].join(" ")
  const haystack = `${name} ${target}`.toLowerCase()

  if (haystack.includes("givemeanode") || haystack.includes("mcp.givemeanode.com")) {
    return { icon: "cloud", label: "GiveMeANode", providerLogo: "givemeanode" }
  }
  if (haystack.includes("github")) return { icon: "github", label: "GitHub", providerLogo: "github" }
  if (haystack.includes("benchling")) return { icon: "cloud", label: "Benchling", providerLogo: "benchling" }
  if (haystack.includes("dropbox")) return { icon: "cloud", label: "Dropbox", providerLogo: "dropbox" }
  if (name.trim().toLowerCase() === "box" || haystack.includes("mcp.box.com")) {
    return { icon: "cloud", label: "Box", providerLogo: "box" }
  }
  if (name.trim().toLowerCase() === "aws-s3" || haystack.includes("aws-mcp.")) {
    return { icon: "cloud", label: "Amazon S3", providerLogo: "aws" }
  }
  if (haystack.includes("discord")) return { icon: "discord", label: "Discord" }
  if (/file[ -]?system|local[ -]?files|workspace[ -]?files/u.test(haystack)) {
    return { icon: "folder", label: "Filesystem" }
  }
  if (/postgres|database|supabase|sqlite/u.test(haystack)) {
    return { icon: "server", label: "Database server" }
  }
  if (config.type === "remote") return { icon: "cloud", label: "Remote server" }
  return { icon: "console", label: "Local process" }
}

export function connectorFormFromConfig(name: string, config: ConfiguredMcp): ConnectorFormState {
  const base = blankConnectorForm(config.type)
  base.name = name
  base.previous = config
  base.timeout = config.timeout ? String(config.timeout) : ""
  if (config.type === "local") {
    base.command = formatConnectorCommand(config.command)
    base.env = config.environment ? JSON.stringify(maskRecord(config.environment), null, 2) : ""
    return base
  }
  base.url = config.url
  base.allowInsecureHttp = config.allowInsecureHttp === true
  base.insecureHttpOrigins = (config.insecureHttpOrigins ?? []).join("\n")
  base.headers = config.headers ? JSON.stringify(maskRecord(config.headers), null, 2) : ""
  if (config.oauth === false) base.oauth = "off"
  else if (config.oauth && "clientId" in config.oauth && config.oauth.clientId) {
    base.oauth = "client"
    base.clientId = config.oauth.clientId
    base.clientSecret = config.oauth.clientSecret ? MASK : ""
    base.scope = config.oauth.scope ?? ""
  } else base.oauth = "auto"
  return base
}

function maskRecord(value: Record<string, string>) {
  return Object.fromEntries(Object.keys(value).map((key) => [key, MASK]))
}

export function maskConnectorConfig(value: ConfiguredMcp): ConfiguredMcp {
  if (value.type === "local") {
    return {
      ...value,
      environment: value.environment ? maskRecord(value.environment) : undefined,
    }
  }
  return {
    ...value,
    headers: value.headers ? maskRecord(value.headers) : undefined,
    oauth:
      value.oauth && typeof value.oauth === "object"
        ? {
            ...value.oauth,
            clientSecret: value.oauth.clientSecret ? MASK : undefined,
          }
        : value.oauth,
  }
}

function restoreRecord(value: Record<string, string> | undefined, previous: Record<string, string> | undefined) {
  if (!value) return undefined
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (entry !== MASK) return [key, entry]
      const stored = previous?.[key]
      if (stored === undefined) throw new ConnectorFormError("settings.validation.masked", { key })
      return [key, stored]
    }),
  )
}

function parseRecord(text: string, label: string) {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const parsed = (() => {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      throw new ConnectorFormError("settings.validation.json", { label })
    }
  })()
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new ConnectorFormError("settings.validation.object", { label })
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") throw new ConnectorFormError("settings.validation.string", { label, key })
  }
  return parsed as Record<string, string>
}

export function buildConnectorConfig(state: ConnectorFormState): ConfiguredMcp {
  const timeout = state.timeout.trim() ? Number(state.timeout) : undefined
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout <= 0)) {
    throw new ConnectorFormError("settings.validation.timeout")
  }
  const enabled = state.previous?.enabled ?? (state.initiallyDisabled ? false : undefined)
  if (state.type === "local") {
    const command = parseConnectorCommand(state.command)
    if (command.length === 0) throw new ConnectorFormError("settings.validation.command")
    const previous = state.previous?.type === "local" ? state.previous : undefined
    const environment = restoreRecord(parseRecord(state.env, "Environment"), previous?.environment)
    return {
      type: "local",
      command,
      ...(environment ? { environment } : {}),
      ...(enabled === false ? { enabled } : {}),
      ...(timeout ? { timeout } : {}),
    }
  }
  if (!URL.canParse(state.url.trim())) throw new ConnectorFormError("settings.validation.remote")
  const allowInsecureHttp = state.allowInsecureHttp && connectorNeedsInsecureHttp(state.url)
  if (connectorNeedsInsecureHttp(state.url) && !allowInsecureHttp)
    throw new ConnectorFormError("settings.validation.insecureHttp")
  const insecureHttpOrigins = allowInsecureHttp
    ? state.insecureHttpOrigins
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : []
  for (const origin of insecureHttpOrigins) {
    const problem = McpUrl.insecureOriginProblem(origin)
    if (problem) throw new ConnectorFormError("settings.validation.insecureOrigin", { problem }, problem)
  }
  const problem = McpUrl.endpointProblem(state.url.trim(), { allowInsecureHttp })
  if (problem) throw new ConnectorFormError("settings.validation.remote", {}, problem)
  const previous = state.previous?.type === "remote" ? state.previous : undefined
  const headers = restoreRecord(parseRecord(state.headers, "Headers"), previous?.headers)
  const oauth = typeof previous?.oauth === "object" ? previous.oauth : undefined
  const secret = state.clientSecret.trim() === MASK ? oauth?.clientSecret : state.clientSecret.trim()
  if (state.oauth === "client" && !state.clientId.trim()) throw new ConnectorFormError("settings.validation.clientId")
  if (state.oauth === "client" && state.requireClientSecret && !secret)
    throw new ConnectorFormError("settings.validation.clientSecret")
  return {
    type: "remote",
    url: state.url.trim(),
    ...(allowInsecureHttp ? { allowInsecureHttp } : {}),
    ...(insecureHttpOrigins.length > 0 ? { insecureHttpOrigins } : {}),
    ...(headers ? { headers } : {}),
    ...(enabled === false ? { enabled } : {}),
    ...(timeout ? { timeout } : {}),
    ...(state.oauth === "off"
      ? { oauth: false }
      : state.oauth === "client"
        ? {
            oauth: {
              clientId: state.clientId.trim(),
              ...(secret ? { clientSecret: secret } : {}),
              ...(state.scope.trim() ? { scope: state.scope.trim() } : {}),
            },
          }
        : { oauth: {} }),
  }
}
