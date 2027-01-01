import { BUILTIN_AGENTS } from "@/agent/builtin"
import { Log } from "../util/log"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import z from "zod"
import { Filesystem } from "../util/filesystem"
import { ModelsDev } from "../provider/models"
import { mergeDeep, pipe, unique } from "remeda"
import { Global } from "../global"
import fs from "fs/promises"
import { lazy } from "@synsci/util/lazy"
import { NamedError } from "@synsci/util/error"
import { McpUrl } from "@synsci/util/mcp-url"
import { Flag } from "../flag/flag"
import { Auth } from "../auth"
import {
  type ParseError as JsoncParseError,
  applyEdits,
  findNodeAtLocation,
  modify,
  parse as parseJsonc,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser"
import { Instance } from "../project/instance"
import { LSPServer } from "../lsp/server"
import { ConfigMarkdown } from "./markdown"
import { RunPaths } from "@/sandbox/run-paths"
import { HostPath } from "@/sandbox/host-path"
import { existsSync } from "fs"
import { Bus } from "@/bus"
import { GlobalBus } from "@/bus/global"
import { Event } from "../server/event"
import { ProjectTrust } from "../project/trust"
import { State } from "../project/state"
import { McpSecretStorage } from "../mcp/secret-storage"
import { McpRemoteUrl } from "../mcp/remote-url"
import { CredentialLifecycle } from "../credentials/lifecycle"
import { WorkerSettings } from "./worker-settings"
import { SubagentBudget } from "../session/subagent-budget"

export namespace Config {
  const log = Log.create({ service: "config" })
  export const Scope = z.enum(["project", "global"])
  export type Scope = z.infer<typeof Scope>

  // Managed settings directory for enterprise deployments (highest priority, admin-controlled)
  // These settings override all user and project settings
  function getManagedConfigDir(): string {
    const dir = (() => {
      switch (process.platform) {
        case "darwin":
          return "/Library/Application Support/openscience"
        case "win32":
          return path.join(process.env.ProgramData || "C:\\ProgramData", "openscience")
        default:
          return "/etc/openscience"
      }
    })()
    // Enterprise machines provisioned before the OpenScience rename may still
    // use the legacy "synsc" directory; keep honoring it until re-provisioned.
    if (existsSync(dir)) return dir
    const old = dir.replace(/openscience$/, "synsc")
    return existsSync(old) ? old : dir
  }

  const managedConfigDir = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR || getManagedConfigDir()

  // Config filenames, oldest first: later merges win, so the legacy names load
  // as the base and openscience.json(c) overrides them.
  const CONFIG_FILES = ["synsc.jsonc", "synsc.json", "openscience.jsonc", "openscience.json"]

  // Custom merge function that concatenates array fields instead of replacing them
  function mergeConfigConcatArrays(target: Info, source: Info): Info {
    const merged = mergeDeep(target, source)
    if (target.plugin && source.plugin) {
      merged.plugin = Array.from(new Set([...target.plugin, ...source.plugin]))
    }
    if (target.instructions && source.instructions) {
      merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
    }
    if (target.skills?.paths && source.skills?.paths) {
      merged.skills = { ...merged.skills, paths: Array.from(new Set([...target.skills.paths, ...source.skills.paths])) }
    }
    return merged
  }

  let globalRevision = 0

  const loadState = async () => {
    const revision = globalRevision
    const auth = await Auth.all()

    // Load remote/well-known config first as the base layer (lowest precedence)
    // This allows organizations to provide default configs that users can override
    let result: Info = {}
    let execution: Info = {}
    for (const [key, value] of Object.entries(auth)) {
      if (value.type === "wellknown") {
        process.env[value.key] = value.token
        log.debug("fetching remote config", { url: `${key}/.well-known/openscience` })
        // A transient outage/DNS failure on a well-known host must NOT reject
        // Config.get() and brick the whole CLI (it's only the lowest-precedence
        // base layer) — mirror the synced-config resilience: log and continue.
        try {
          // Bounded so an unreachable host cannot stall Config.get() indefinitely.
          const response = await fetch(`${key}/.well-known/openscience`, { signal: AbortSignal.timeout(10_000) })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const wellknown = (await response.json()) as any
          const remoteConfig = wellknown.config ?? {}
          const remote = await load(JSON.stringify(remoteConfig), `${key}/.well-known/openscience`)
          result = mergeConfigConcatArrays(result, remote)
          execution = mergeConfigConcatArrays(execution, remote)
          log.debug("loaded remote config from well-known", { url: key })
        } catch (e) {
          log.warn("failed to fetch remote config; continuing without it", {
            url: key,
            error: e instanceof Error ? e.message : String(e),
          })
        }
      }
    }

    // Legacy home files are defaults beneath canonical user and project config.
    const homeDirectories = Flag.OPENSCIENCE_CONFIG_DIR
      ? []
      : await Array.fromAsync(
          Filesystem.up({
            targets: [".synsc", ".openscience"],
            start: Global.Path.home,
            stop: Global.Path.home,
          }),
        )
    const skipped: SkippedAgent[] = []
    const homeSet = new Set(homeDirectories.map((dir) => path.resolve(dir)))
    for (const dir of homeDirectories) {
      for (const file of CONFIG_FILES) {
        const config = await loadFile(path.join(dir, file))
        result = mergeConfigConcatArrays(result, config)
        execution = mergeConfigConcatArrays(execution, config)
      }
      const commands = await loadCommand(dir)
      const agents = mergeDeep(await loadAgent(dir, skipped), await loadMode(dir))
      const plugins = await loadPlugin(dir)
      result.command = mergeDeep(result.command ?? {}, commands)
      result.agent = mergeDeep(result.agent ?? {}, agents)
      result.plugin = [...(result.plugin ?? []), ...plugins]
      execution.command = mergeDeep(execution.command ?? {}, commands)
      execution.agent = mergeDeep(execution.agent ?? {}, agents)
      execution.plugin = [...(execution.plugin ?? []), ...plugins]
    }

    // Global user config overrides remote config
    const user = await global()
    result = mergeConfigConcatArrays(result, user)
    execution = mergeConfigConcatArrays(execution, user)

    // Custom config path overrides global
    if (Flag.OPENSCIENCE_CONFIG) {
      const custom = await loadFile(Flag.OPENSCIENCE_CONFIG)
      result = mergeConfigConcatArrays(result, custom)
      execution = mergeConfigConcatArrays(execution, custom)
      log.debug("loaded custom config", { path: Flag.OPENSCIENCE_CONFIG })
    }

    // Project config has highest precedence (overrides global and remote)
    if (!Flag.OPENSCIENCE_DISABLE_PROJECT_CONFIG) {
      for (const file of CONFIG_FILES) {
        const found = await Filesystem.findUp(file, Instance.directory, Instance.worktree)
        for (const resolved of found.toReversed()) {
          result = mergeConfigConcatArrays(result, await loadFile(resolved))
        }
      }
    }

    result.agent = result.agent || {}
    result.mode = result.mode || {}
    result.plugin = result.plugin || []

    // Filesystem.up yields the nearest directory first and the merge below is
    // later-wins, so walking the list as returned let the worktree-wide
    // .openscience override the one written for the directory the run is in.
    const projectDirectories = !Flag.OPENSCIENCE_DISABLE_PROJECT_CONFIG
      ? (
          await Array.fromAsync(
            Filesystem.up({
              targets: [".openscience", ".synsc"],
              start: Instance.directory,
              stop: Instance.worktree,
            }),
          )
        ).toReversed()
      : []
    const projectSet = new Set(projectDirectories.map((dir) => path.resolve(dir)))
    const directories = [
      ...homeDirectories,
      Global.Path.config,
      // Only scan project .openscience/ directories when project discovery is enabled
      // (".synsc" is the pre-rename name, still honored)
      ...projectDirectories,
    ]

    if (Flag.OPENSCIENCE_CONFIG_DIR) {
      directories.push(Flag.OPENSCIENCE_CONFIG_DIR)
      log.debug("loading config from OPENSCIENCE_CONFIG_DIR", { path: Flag.OPENSCIENCE_CONFIG_DIR })
    }

    for (const dir of unique(directories)) {
      if (homeSet.has(path.resolve(dir))) continue
      const local = projectSet.has(path.resolve(dir))
      if (dir.endsWith(".openscience") || dir.endsWith(".synsc") || dir === Flag.OPENSCIENCE_CONFIG_DIR) {
        for (const file of CONFIG_FILES) {
          log.debug(`loading config from ${path.join(dir, file)}`)
          const config = await loadFile(path.join(dir, file))
          result = mergeConfigConcatArrays(result, config)
          if (!local) execution = mergeConfigConcatArrays(execution, config)
          // to satisfy the type checker
          result.agent ??= {}
          result.mode ??= {}
          result.plugin ??= []
        }
      }

      const commands = await loadCommand(dir)
      const agents = await loadAgent(dir, skipped, local)
      const modes = await loadMode(dir)
      const plugins = await loadPlugin(dir)
      result.command = mergeDeep(result.command ?? {}, commands)
      result.agent = mergeDeep(result.agent, agents)
      result.agent = mergeDeep(result.agent, modes)
      result.plugin.push(...plugins)
      if (!local) {
        execution.command = mergeDeep(execution.command ?? {}, commands)
        execution.agent = mergeDeep(execution.agent ?? {}, agents)
        execution.agent = mergeDeep(execution.agent, modes)
        execution.plugin = [...(execution.plugin ?? []), ...plugins]
      }
    }

    // Inline config content has highest precedence
    if (Flag.OPENSCIENCE_CONFIG_CONTENT) {
      let inline: Info
      try {
        inline = JSON.parse(Flag.OPENSCIENCE_CONFIG_CONTENT)
      } catch (error) {
        throw new JsonError(
          {
            path: "OPENSCIENCE_CONFIG_CONTENT",
            message: error instanceof Error ? error.message : String(error),
          },
          { cause: error },
        )
      }
      result = mergeConfigConcatArrays(result, inline)
      execution = mergeConfigConcatArrays(execution, inline)
      log.debug("loaded custom config from OPENSCIENCE_CONFIG_CONTENT")
    }

    // Another file can define the same agent. Without the wrong one it could do
    // more than its author wanted, so the whole agent goes.
    for (const item of skipped) {
      for (const target of item.local ? [result] : [result, execution]) {
        delete target.agent?.[item.name]
        delete target.mode?.[item.name]
      }
    }

    // Load managed config files LAST (highest priority) - enterprise admin-controlled.
    // Kept separate from directories array to avoid write operations when installing plugins
    // which would fail on system directories requiring elevated permissions
    // This way it only loads config file and not skills/plugins/commands.
    // System policy remains the final authority on managed installations.
    if (existsSync(managedConfigDir)) {
      for (const file of CONFIG_FILES) {
        const managed = await loadFile(path.join(managedConfigDir, file))
        result = mergeConfigConcatArrays(result, managed)
        execution = mergeConfigConcatArrays(execution, managed)
      }
    }

    // Migrate deprecated mode field to agent field
    for (const [name, mode] of Object.entries(result.mode ?? {})) {
      result.agent = mergeDeep(result.agent ?? {}, {
        [name]: {
          ...mode,
          mode: "primary" as const,
        },
      })
    }
    for (const [name, mode] of Object.entries(execution.mode ?? {})) {
      execution.agent = mergeDeep(execution.agent ?? {}, {
        [name]: {
          ...mode,
          mode: "primary" as const,
        },
      })
    }

    if (Flag.OPENSCIENCE_PERMISSION) {
      result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.OPENSCIENCE_PERMISSION))
      execution.permission = mergeDeep(execution.permission ?? {}, JSON.parse(Flag.OPENSCIENCE_PERMISSION))
    }

    // Backwards compatibility: legacy top-level `tools` config
    for (const target of [result, execution]) {
      if (!target.tools) continue
      const perms: Record<string, Config.PermissionAction> = {}
      for (const [tool, enabled] of Object.entries(target.tools)) {
        const action: Config.PermissionAction = enabled ? "allow" : "deny"
        if (tool === "write" || tool === "edit" || tool === "patch" || tool === "multiedit") {
          perms.edit = action
          continue
        }
        perms[tool] = action
      }
      target.permission = mergeDeep(perms, target.permission ?? {})
    }

    if (!result.username) result.username = os.userInfo().username

    if (!result.keybinds) result.keybinds = Info.shape.keybinds.parse({})

    // Apply flag overrides for compaction settings
    if (Flag.OPENSCIENCE_DISABLE_AUTOCOMPACT) {
      result.compaction = { ...result.compaction, auto: false }
    }
    if (Flag.OPENSCIENCE_DISABLE_PRUNE) {
      result.compaction = { ...result.compaction, prune: false }
    }

    result.plugin = deduplicatePlugins(result.plugin ?? [])
    execution.plugin = deduplicatePlugins(execution.plugin ?? [])

    return {
      config: result,
      execution,
      directories,
      skipped,
      executableDirectories: directories.filter((dir) => !projectSet.has(path.resolve(dir))),
      globalRevision: revision,
    }
  }

  const cachedState = Instance.state(loadState)

  export async function state() {
    while (true) {
      const current = await cachedState()
      if (current.globalRevision === globalRevision) return current
      State.clear(Instance.directory, loadState)
    }
  }

  function rel(item: string, patterns: string[]) {
    for (const pattern of patterns) {
      const index = item.indexOf(pattern)
      if (index === -1) continue
      return item.slice(index + pattern.length)
    }
  }

  function trim(file: string) {
    const ext = path.extname(file)
    return ext.length ? file.slice(0, -ext.length) : file
  }

  const COMMAND_GLOB = new Bun.Glob("{command,commands}/**/*.md")
  async function loadCommand(dir: string) {
    const result: Record<string, Command> = {}
    for await (const item of COMMAND_GLOB.scan({
      absolute: true,
      followSymlinks: true,
      dot: true,
      cwd: dir,
    })) {
      const md = await ConfigMarkdown.parse(item).catch(async (err) => {
        if (err instanceof RunPaths.RefusedError) return undefined
        const message = ConfigMarkdown.FrontmatterError.isInstance(err)
          ? err.data.message
          : `Failed to parse command ${item}`
        const { Session } = await import("@/session")
        Bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        log.error("failed to load command", { command: item, err })
        return undefined
      })
      if (!md) continue

      const patterns = [
        "/.openscience/command/",
        "/.openscience/commands/",
        "/.synsc/command/",
        "/.synsc/commands/",
        "/command/",
        "/commands/",
      ]
      const file = rel(item, patterns) ?? path.basename(item)
      const name = trim(file)

      const config = {
        name,
        ...md.data,
        template: md.content.trim(),
      }
      const parsed = Command.safeParse(config)
      if (parsed.success) {
        result[config.name] = parsed.data
        continue
      }
      throw new InvalidError({ path: item, issues: parsed.error.issues }, { cause: parsed.error })
    }
    return result
  }

  const AGENT_GLOB = new Bun.Glob("{agent,agents}/**/*.md")
  /** An agent file with a wrong field. Its agent is left out, whatever else defines it. */
  export type SkippedAgent = { name: string; path: string; issues: string; local: boolean }

  /** The names of fields come from the file, and a terminal acts on control characters. */
  export const printable = (text: string) =>
    text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"))

  async function loadAgent(dir: string, skipped: SkippedAgent[], local = false) {
    const result: Record<string, Agent> = {}

    for await (const item of AGENT_GLOB.scan({
      absolute: true,
      followSymlinks: true,
      dot: true,
      cwd: dir,
    })) {
      const md = await ConfigMarkdown.parse(item).catch(async (err) => {
        if (err instanceof RunPaths.RefusedError) return undefined
        const message = ConfigMarkdown.FrontmatterError.isInstance(err)
          ? err.data.message
          : `Failed to parse agent ${item}`
        const { Session } = await import("@/session")
        Bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        log.error("failed to load agent", { agent: item, err })
        return undefined
      })
      if (!md) continue

      const patterns = [
        "/.openscience/agent/",
        "/.openscience/agents/",
        "/.synsc/agent/",
        "/.synsc/agents/",
        "/agent/",
        "/agents/",
      ]
      const file = rel(item, patterns) ?? path.basename(item)
      const agentName = trim(file)

      const config = {
        name: agentName,
        ...md.data,
        prompt: md.content.trim(),
      }
      const parsed = Agent.safeParse(config)
      if (parsed.success) {
        result[config.name] = parsed.data
        continue
      }
      // A cloned project or another tool can bring such a file, which must not
      // close OpenScience for the project. One that changes a built-in agent
      // can be there to limit it, so that agent does not start without it.
      if (BUILTIN_AGENTS.includes(config.name) || BUILTIN_AGENTS.includes(agentName))
        throw new InvalidError({ path: item, issues: parsed.error.issues }, { cause: parsed.error })
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
      skipped.push({
        name: typeof config.name === "string" ? config.name : agentName,
        path: item,
        issues,
        local,
      })
      log.warn("skipped an agent that is not valid", { agent: item, issues })
    }
    return result
  }

  const MODE_GLOB = new Bun.Glob("{mode,modes}/*.md")
  async function loadMode(dir: string) {
    const result: Record<string, Agent> = {}
    for await (const item of MODE_GLOB.scan({
      absolute: true,
      followSymlinks: true,
      dot: true,
      cwd: dir,
    })) {
      const md = await ConfigMarkdown.parse(item).catch(async (err) => {
        if (err instanceof RunPaths.RefusedError) return undefined
        const message = ConfigMarkdown.FrontmatterError.isInstance(err)
          ? err.data.message
          : `Failed to parse mode ${item}`
        const { Session } = await import("@/session")
        Bus.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        log.error("failed to load mode", { mode: item, err })
        return undefined
      })
      if (!md) continue

      const config = {
        name: path.basename(item, ".md"),
        ...md.data,
        prompt: md.content.trim(),
      }
      const parsed = Agent.safeParse(config)
      if (parsed.success) {
        result[config.name] = {
          ...parsed.data,
          mode: "primary" as const,
        }
        continue
      }
    }
    return result
  }

  const PLUGIN_GLOB = new Bun.Glob("{plugin,plugins}/*.{ts,js}")
  async function loadPlugin(dir: string) {
    const plugins: string[] = []

    for await (const item of PLUGIN_GLOB.scan({
      absolute: true,
      followSymlinks: true,
      dot: true,
      cwd: dir,
    })) {
      plugins.push(pathToFileURL(item).href)
    }
    return plugins
  }

  /**
   * Extracts a canonical plugin name from a plugin specifier.
   * - For file:// URLs: extracts filename without extension
   * - For npm packages: extracts package name without version
   *
   * @example
   * getPluginName("file:///path/to/plugin/foo.js") // "foo"
   * getPluginName("oh-my-openscience@2.4.3") // "oh-my-openscience"
   * getPluginName("@scope/pkg@1.0.0") // "@scope/pkg"
   */
  export function getPluginName(plugin: string): string {
    if (plugin.startsWith("file://")) {
      return path.parse(new URL(plugin).pathname).name
    }
    const lastAt = plugin.lastIndexOf("@")
    if (lastAt > 0) {
      return plugin.substring(0, lastAt)
    }
    return plugin
  }

  /**
   * Deduplicates plugins by name, with later entries (higher priority) winning.
   * Priority order (highest to lowest):
   * 1. Local plugin/ directory
   * 2. Local openscience.json
   * 3. Global plugin/ directory
   * 4. Global openscience.json
   *
   * Since plugins are added in low-to-high priority order,
   * we reverse, deduplicate (keeping first occurrence), then restore order.
   */
  export function deduplicatePlugins(plugins: string[]): string[] {
    // seenNames: canonical plugin names for duplicate detection
    // e.g., "oh-my-openscience", "@scope/pkg"
    const seenNames = new Set<string>()

    // uniqueSpecifiers: full plugin specifiers to return
    // e.g., "oh-my-openscience@2.4.3", "file:///path/to/plugin.js"
    const uniqueSpecifiers: string[] = []

    for (const specifier of plugins.toReversed()) {
      const name = getPluginName(specifier)
      if (!seenNames.has(name)) {
        seenNames.add(name)
        uniqueSpecifiers.push(specifier)
      }
    }

    return uniqueSpecifiers.toReversed()
  }

  export const McpLocal = z
    .object({
      type: z.literal("local").describe("Type of MCP server connection"),
      command: z.string().array().describe("Command and arguments to run the MCP server"),
      environment: z
        .record(z.string(), z.string())
        .optional()
        .describe("Environment variables to set when running the MCP server"),
      enabled: z.boolean().optional().describe("Enable or disable the MCP server on startup"),
      timeout: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Timeout in ms for MCP server requests. Defaults to 5000 (5 seconds) if not specified."),
    })
    .strict()
    .meta({
      ref: "McpLocalConfig",
    })

  export const McpOAuth = z
    .object({
      clientId: z
        .string()
        .optional()
        .describe("OAuth client ID. If not provided, dynamic client registration (RFC 7591) will be attempted."),
      clientSecret: z.string().optional().describe("OAuth client secret (if required by the authorization server)"),
      scope: z.string().optional().describe("OAuth scopes to request during authorization"),
    })
    .strict()
    .meta({
      ref: "McpOAuthConfig",
    })
  export type McpOAuth = z.infer<typeof McpOAuth>

  export const McpRemote = z
    .object({
      type: z.literal("remote").describe("Type of MCP server connection"),
      url: z
        .string()
        .describe(
          "HTTPS URL of the remote MCP server. Plain HTTP is allowed for loopback hosts, and for other hosts with allowInsecureHttp",
        ),
      allowInsecureHttp: z
        .boolean()
        .optional()
        .describe(
          "Allow a plain http:// URL to a non-loopback host, such as host.docker.internal, host.containers.internal or a Kubernetes service. Requests, headers and OAuth tokens to this server are not encrypted, so use it only on a network you trust.",
        ),
      insecureHttpOrigins: z
        .array(z.string())
        .optional()
        .describe(
          "Other plain-HTTP origins (http://host:port) that OAuth sign-in may use, such as a sign-in server in another container. Needs allowInsecureHttp. Tokens sent to these origins are not encrypted.",
        ),
      enabled: z.boolean().optional().describe("Enable or disable the MCP server on startup"),
      headers: z.record(z.string(), z.string()).optional().describe("Headers to send with the request"),
      oauth: z
        .union([McpOAuth, z.literal(false)])
        .optional()
        .describe(
          "OAuth authentication configuration for the MCP server. Set to false to disable OAuth auto-detection.",
        ),
      timeout: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Timeout in ms for MCP server requests. Defaults to 5000 (5 seconds) if not specified."),
    })
    .strict()
    .superRefine((value, ctx) => {
      const problem = McpUrl.endpointProblem(value.url, { allowInsecureHttp: value.allowInsecureHttp })
      if (problem) ctx.addIssue({ code: "custom", path: ["url"], message: problem })
      const origins = value.insecureHttpOrigins ?? []
      if (origins.length > 0 && value.allowInsecureHttp !== true)
        ctx.addIssue({
          code: "custom",
          path: ["insecureHttpOrigins"],
          message: "insecureHttpOrigins needs allowInsecureHttp: true",
        })
      origins.forEach((origin, index) => {
        const message = McpUrl.insecureOriginProblem(origin)
        if (message) ctx.addIssue({ code: "custom", path: ["insecureHttpOrigins", index], message })
      })
    })
    .meta({
      ref: "McpRemoteConfig",
    })

  export const Mcp = z.discriminatedUnion("type", [McpLocal, McpRemote])
  export type Mcp = z.infer<typeof Mcp>
  export const MCP_SECRET_MASK = "••••••••"

  function redactRecord(value: Record<string, string> | undefined) {
    if (!value) return undefined
    return Object.fromEntries(Object.keys(value).map((key) => [key, MCP_SECRET_MASK]))
  }

  function restoreRecord(
    value: Record<string, string> | undefined,
    previous: Record<string, string> | undefined,
    label: string,
  ) {
    if (!value) return undefined
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        if (entry !== MCP_SECRET_MASK) return [key, entry]
        const stored = previous?.[key]
        if (stored === undefined) throw new Error(`Replace the masked value for ${label}.${key} before saving`)
        return [key, stored]
      }),
    )
  }

  export function redactMcp(value: Mcp): Mcp {
    if (value.type === "local") {
      return {
        ...value,
        environment: redactRecord(value.environment),
      }
    }
    const oauth =
      value.oauth && typeof value.oauth === "object"
        ? {
            ...value.oauth,
            clientSecret: value.oauth.clientSecret ? MCP_SECRET_MASK : undefined,
          }
        : value.oauth
    return {
      ...value,
      headers: redactRecord(value.headers),
      oauth,
    }
  }

  export function restoreMcp(value: Mcp, previous?: Mcp): Mcp {
    if (value.type === "local") {
      const sameCommand =
        previous?.type === "local" && JSON.stringify(previous.command) === JSON.stringify(value.command)
      const stored = sameCommand ? previous.environment : undefined
      return {
        ...value,
        environment: restoreRecord(value.environment, stored, "environment"),
      }
    }
    const stored = (() => {
      if (previous?.type !== "remote") return undefined
      try {
        return McpRemoteUrl.endpoint(previous.url, previous).toString() ===
          McpRemoteUrl.endpoint(value.url, value).toString()
          ? previous
          : undefined
      } catch {
        return undefined
      }
    })()
    const oauth = (() => {
      if (!value.oauth || typeof value.oauth !== "object") return value.oauth
      if (value.oauth.clientSecret !== MCP_SECRET_MASK) return value.oauth
      const secret =
        stored?.oauth && typeof stored.oauth === "object" && stored.oauth.clientId === value.oauth.clientId
          ? stored.oauth.clientSecret
          : undefined
      if (!secret) throw new Error("Replace the masked value for oauth.clientSecret before saving")
      return {
        ...value.oauth,
        clientSecret: secret,
      }
    })()
    return {
      ...value,
      headers: restoreRecord(value.headers, stored?.headers, "headers"),
      oauth,
    }
  }

  // Provider blocks carry the user's own keys and auth headers. The served
  // config has {env:…} references already resolved, so they must never leave
  // the process in the clear.
  // Works on the raw record rather than a parsed Provider so a block the strict
  // schema rejects still cannot slip its key through unredacted.
  function stringRecord(value: unknown): Record<string, string> | undefined {
    if (!isRecord(value)) return undefined
    return Object.fromEntries(Object.entries(value).filter(([, entry]) => typeof entry === "string")) as Record<
      string,
      string
    >
  }

  function mapProviderSecrets(
    entry: unknown,
    secret: (value: string) => string | undefined,
    record: (value: Record<string, string>) => Record<string, string>,
  ): unknown {
    if (!isRecord(entry)) return entry
    const result: Record<string, unknown> = { ...entry }
    if (isRecord(entry.options)) {
      const options: Record<string, unknown> = { ...entry.options }
      if (typeof options.apiKey === "string" && options.apiKey) {
        const next = secret(options.apiKey)
        if (next === undefined) delete options.apiKey
        else options.apiKey = next
      }
      const headers = stringRecord(options.headers)
      if (headers) options.headers = record(headers)
      result.options = options
    }
    if (isRecord(entry.models)) {
      result.models = Object.fromEntries(
        Object.entries(entry.models).map(([id, model]) => {
          if (!isRecord(model)) return [id, model]
          const headers = stringRecord(model.headers)
          return [id, headers ? { ...model, headers: record(headers) } : model]
        }),
      )
    }
    return result
  }

  function redactProvider(entry: unknown) {
    return mapProviderSecrets(
      entry,
      () => MCP_SECRET_MASK,
      (headers) => redactRecord(headers) ?? {},
    )
  }

  // A masked provider secret means "leave what is on disk alone". Dropping it
  // from the patch keeps the file's own form, whether a literal or an {env:…}
  // reference, where copying the resolved value back would leak the literal.
  function restoreProvider(entry: unknown) {
    return mapProviderSecrets(
      entry,
      (value) => (value === MCP_SECRET_MASK ? undefined : value),
      (headers) => Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== MCP_SECRET_MASK)),
    )
  }

  function mapProviders(value: Info, map: (entry: unknown) => unknown): Info {
    if (!value.provider) return value
    return {
      ...value,
      provider: Object.fromEntries(
        Object.entries(value.provider).map(([id, entry]) => [id, map(entry)]),
      ) as Info["provider"],
    }
  }

  export function redact(value: Info): Info {
    const withProviders = mapProviders(value, redactProvider)
    if (!withProviders.mcp) return withProviders
    return {
      ...withProviders,
      mcp: Object.fromEntries(
        Object.entries(withProviders.mcp).map(([name, entry]) => {
          const parsed = Mcp.safeParse(entry)
          return [name, parsed.success ? redactMcp(parsed.data) : entry]
        }),
      ),
    }
  }

  export function restore(value: Info, previous: Info): Info {
    const withProviders = mapProviders(value, restoreProvider)
    if (!withProviders.mcp) return withProviders
    return {
      ...withProviders,
      mcp: Object.fromEntries(
        Object.entries(withProviders.mcp).map(([name, entry]) => {
          const parsed = Mcp.safeParse(entry)
          if (!parsed.success) return [name, entry]
          const stored = Mcp.safeParse(previous.mcp?.[name])
          return [name, restoreMcp(parsed.data, stored.success ? stored.data : undefined)]
        }),
      ),
    }
  }

  export const PermissionAction = z.enum(["ask", "allow", "deny"]).meta({
    ref: "PermissionActionConfig",
  })
  export type PermissionAction = z.infer<typeof PermissionAction>

  export const PermissionObject = z.record(z.string(), PermissionAction).meta({
    ref: "PermissionObjectConfig",
  })
  export type PermissionObject = z.infer<typeof PermissionObject>

  export const PermissionRule = z.union([PermissionAction, PermissionObject]).meta({
    ref: "PermissionRuleConfig",
  })
  export type PermissionRule = z.infer<typeof PermissionRule>

  // Capture original key order before zod reorders, then rebuild in original order
  const permissionPreprocess = (val: unknown) => {
    if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      return { __originalKeys: Object.keys(val), ...val }
    }
    return val
  }

  const permissionTransform = (x: unknown): Record<string, PermissionRule> => {
    if (typeof x === "string") return { "*": x as PermissionAction }
    const obj = x as { __originalKeys?: string[] } & Record<string, unknown>
    const { __originalKeys, ...rest } = obj
    if (!__originalKeys) return rest as Record<string, PermissionRule>
    const result: Record<string, PermissionRule> = {}
    for (const key of __originalKeys) {
      if (key in rest) result[key] = rest[key] as PermissionRule
    }
    return result
  }

  export const Permission = z
    .preprocess(
      permissionPreprocess,
      z
        .object({
          __originalKeys: z.string().array().optional(),
          read: PermissionRule.optional(),
          edit: PermissionRule.optional(),
          glob: PermissionRule.optional(),
          grep: PermissionRule.optional(),
          list: PermissionRule.optional(),
          bash: PermissionRule.optional(),
          task: PermissionRule.optional(),
          external_directory: PermissionRule.optional(),
          todowrite: PermissionAction.optional(),
          todoread: PermissionAction.optional(),
          question: PermissionAction.optional(),
          webfetch: PermissionAction.optional(),
          websearch: PermissionAction.optional(),
          codesearch: PermissionAction.optional(),
          lsp: PermissionRule.optional(),
          doom_loop: PermissionAction.optional(),
          skill: PermissionRule.optional(),
        })
        .catchall(PermissionRule)
        .or(PermissionAction),
    )
    .transform(permissionTransform)
    .meta({
      ref: "PermissionConfig",
    })
  export type Permission = z.infer<typeof Permission>

  export const Sandbox = z
    .object({
      enabled: z
        .boolean()
        .optional()
        .describe(
          "Run the agent's shell commands, kernels, and local jobs inside an OS sandbox (macOS Seatbelt / Linux bubblewrap / Windows MXC) that confines writes to authorized project roots. Enabled by default; an explicit false selects full host access.",
        ),
      network: z
        .enum(["allow", "deny", "allowlist"])
        .optional()
        .describe(
          "Whether sandboxed commands may reach the network. 'allowlist': only the hosts allowed in the Network settings, on ports 80 and 443. Default: deny.",
        ),
      allowWrite: z
        .array(z.string())
        .optional()
        .describe("Extra absolute paths — beyond the workspace and temp dirs — the sandbox may write to."),
      onUnavailable: z
        .enum(["warn", "error", "allow"])
        .optional()
        .describe(
          "Behaviour when no sandbox backend exists on this platform: 'error' (default) refuses to run, 'warn' runs unsandboxed with a notice, and 'allow' runs unsandboxed silently.",
        ),
      requireProjectTrust: z
        .boolean()
        .optional()
        .describe(
          "Require explicit project trust before any execution, even when a verified OS sandbox is available. Default: false.",
        ),
    })
    .meta({
      ref: "SandboxConfig",
    })
  export type Sandbox = z.infer<typeof Sandbox>

  export const Command = z.object({
    template: z.string(),
    description: z.string().optional(),
    agent: z.string().optional(),
    model: z.string().optional(),
    subtask: z.boolean().optional(),
  })
  export type Command = z.infer<typeof Command>

  export const Skills = z.object({
    paths: z.array(z.string()).optional().describe("Additional paths to skill folders"),
    disabled: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "Skills excluded from agent discovery and loading. Does not change skill permissions or uninstall files.",
      ),
  })
  export type Skills = z.infer<typeof Skills>

  export const Agent = z
    .object({
      model: z.string().optional(),
      variant: z
        .string()
        .optional()
        .describe("Model variant (reasoning effort) used when this agent runs on its own configured model"),
      skills: z
        .array(z.string())
        .optional()
        .describe("Skill categories indexed in this agent's <domain-skills> block (specialist agents)"),
      temperature: z.number().optional(),
      top_p: z.number().optional(),
      prompt: z.string().optional(),
      tools: z.record(z.string(), z.boolean()).optional().describe("@deprecated Use 'permission' field instead"),
      disable: z.boolean().optional(),
      description: z.string().optional().describe("Description of when to use the agent"),
      mode: z.enum(["subagent", "primary", "all"]).optional(),
      hidden: z
        .boolean()
        .optional()
        .describe("Hide this subagent from the @ autocomplete menu (default: false, only applies to mode: subagent)"),
      options: z.record(z.string(), z.any()).optional(),
      color: z
        .union([
          z.string().regex(/^#[0-9a-fA-F]{6}$/, "Invalid hex color format"),
          z.enum(["primary", "secondary", "accent", "success", "warning", "error", "info"]),
        ])
        .optional()
        .describe(
          "Hex color code (e.g., #FF5733) or a theme color (primary, secondary, accent, success, warning, error, info)",
        ),
      steps: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Maximum number of agentic iterations before forcing text-only response"),
      maxSteps: z.number().int().positive().optional().describe("@deprecated Use 'steps' field instead."),
      permission: Permission.optional(),
    })
    .catchall(z.any())
    .transform((agent, ctx) => {
      const knownKeys = new Set([
        "name",
        "model",
        "variant",
        "skills",
        "prompt",
        "description",
        "temperature",
        "top_p",
        "mode",
        "hidden",
        "color",
        "steps",
        "maxSteps",
        "options",
        "permission",
        "disable",
        "tools",
      ])

      // Extract unknown properties into options
      const options: Record<string, unknown> = { ...agent.options }
      for (const [key, value] of Object.entries(agent)) {
        if (!knownKeys.has(key)) options[key] = value
      }

      // Convert legacy tools config to permissions
      const permission: Permission = {}
      for (const [tool, enabled] of Object.entries(agent.tools ?? {})) {
        const action = enabled ? "allow" : "deny"
        // write, edit, patch, multiedit all map to edit permission
        if (tool === "write" || tool === "edit" || tool === "patch" || tool === "multiedit") {
          permission.edit = action
        } else {
          permission[tool] = action
        }
      }
      Object.assign(permission, agent.permission)

      // Convert legacy maxSteps to steps
      const steps = agent.steps ?? agent.maxSteps

      return { ...agent, options, permission, steps } as typeof agent & {
        options?: Record<string, unknown>
        permission?: Permission
        steps?: number
      }
    })
    .meta({
      ref: "AgentConfig",
    })
  export type Agent = z.infer<typeof Agent>

  export const Keybinds = z
    .object({
      leader: z.string().optional().default("ctrl+x").describe("Leader key for keybind combinations"),
      app_exit: z.string().optional().default("ctrl+c,ctrl+d,<leader>q").describe("Exit the application"),
      editor_open: z.string().optional().default("<leader>e").describe("Open external editor"),
      theme_list: z.string().optional().default("<leader>t").describe("List available themes"),
      sidebar_toggle: z.string().optional().default("<leader>b").describe("Toggle sidebar"),
      scrollbar_toggle: z.string().optional().default("none").describe("Toggle session scrollbar"),
      username_toggle: z.string().optional().default("none").describe("Toggle username visibility"),
      status_view: z.string().optional().default("<leader>s").describe("View status"),
      session_export: z.string().optional().default("<leader>x").describe("Export session to editor"),
      session_new: z.string().optional().default("<leader>n").describe("Create a new session"),
      session_list: z.string().optional().default("<leader>l").describe("List all sessions"),
      session_timeline: z.string().optional().default("<leader>g").describe("Show session timeline"),
      session_fork: z.string().optional().default("none").describe("Fork session from message"),
      session_rename: z.string().optional().default("ctrl+r").describe("Rename session"),
      session_delete: z.string().optional().default("ctrl+d").describe("Delete session"),
      stash_delete: z.string().optional().default("ctrl+d").describe("Delete stash entry"),
      model_provider_list: z.string().optional().default("ctrl+a").describe("Open provider list from model dialog"),
      model_favorite_toggle: z.string().optional().default("ctrl+f").describe("Toggle model favorite status"),
      session_interrupt: z.string().optional().default("escape").describe("Interrupt current session"),
      session_compact: z.string().optional().default("<leader>c").describe("Compact the session"),
      messages_page_up: z.string().optional().default("pageup,ctrl+alt+b").describe("Scroll messages up by one page"),
      messages_page_down: z
        .string()
        .optional()
        .default("pagedown,ctrl+alt+f")
        .describe("Scroll messages down by one page"),
      messages_line_up: z.string().optional().default("ctrl+alt+y").describe("Scroll messages up by one line"),
      messages_line_down: z.string().optional().default("ctrl+alt+e").describe("Scroll messages down by one line"),
      messages_half_page_up: z.string().optional().default("ctrl+alt+u").describe("Scroll messages up by half page"),
      messages_half_page_down: z
        .string()
        .optional()
        .default("ctrl+alt+d")
        .describe("Scroll messages down by half page"),
      messages_first: z.string().optional().default("ctrl+g,home").describe("Navigate to first message"),
      messages_last: z.string().optional().default("ctrl+alt+g,end").describe("Navigate to last message"),
      messages_next: z.string().optional().default("none").describe("Navigate to next message"),
      messages_previous: z.string().optional().default("none").describe("Navigate to previous message"),
      messages_last_user: z.string().optional().default("none").describe("Navigate to last user message"),
      messages_copy: z.string().optional().default("<leader>y").describe("Copy message"),
      messages_undo: z.string().optional().default("<leader>u").describe("Undo message"),
      messages_redo: z.string().optional().default("<leader>r").describe("Redo message"),
      messages_toggle_conceal: z
        .string()
        .optional()
        .default("<leader>h")
        .describe("Toggle code block concealment in messages"),
      tool_details: z.string().optional().default("none").describe("Toggle tool details visibility"),
      model_list: z.string().optional().default("<leader>m").describe("List available models"),
      model_cycle_recent: z.string().optional().default("f2").describe("Next recently used model"),
      model_cycle_recent_reverse: z.string().optional().default("shift+f2").describe("Previous recently used model"),
      model_cycle_favorite: z.string().optional().default("none").describe("Next favorite model"),
      model_cycle_favorite_reverse: z.string().optional().default("none").describe("Previous favorite model"),
      command_list: z.string().optional().default("ctrl+p").describe("List available commands"),
      agent_list: z.string().optional().default("<leader>a").describe("List agents"),
      agent_cycle: z.string().optional().default("tab").describe("Next agent"),
      agent_cycle_reverse: z.string().optional().default("shift+tab").describe("Previous agent"),
      variant_cycle: z.string().optional().default("ctrl+t").describe("Cycle model variants"),
      research_cycle: z.string().optional().default("ctrl+r").describe("Cycle research depth"),
      input_clear: z.string().optional().default("ctrl+c").describe("Clear input field"),
      input_paste: z.string().optional().default("ctrl+v").describe("Paste from clipboard"),
      input_submit: z.string().optional().default("return").describe("Submit input"),
      input_newline: z
        .string()
        .optional()
        .default("shift+return,ctrl+return,alt+return,ctrl+j")
        .describe("Insert newline in input"),
      input_move_left: z.string().optional().default("left,ctrl+b").describe("Move cursor left in input"),
      input_move_right: z.string().optional().default("right,ctrl+f").describe("Move cursor right in input"),
      input_move_up: z.string().optional().default("up").describe("Move cursor up in input"),
      input_move_down: z.string().optional().default("down").describe("Move cursor down in input"),
      input_select_left: z.string().optional().default("shift+left").describe("Select left in input"),
      input_select_right: z.string().optional().default("shift+right").describe("Select right in input"),
      input_select_up: z.string().optional().default("shift+up").describe("Select up in input"),
      input_select_down: z.string().optional().default("shift+down").describe("Select down in input"),
      input_line_home: z.string().optional().default("ctrl+a").describe("Move to start of line in input"),
      input_line_end: z.string().optional().default("ctrl+e").describe("Move to end of line in input"),
      input_select_line_home: z
        .string()
        .optional()
        .default("ctrl+shift+a")
        .describe("Select to start of line in input"),
      input_select_line_end: z.string().optional().default("ctrl+shift+e").describe("Select to end of line in input"),
      input_visual_line_home: z.string().optional().default("alt+a").describe("Move to start of visual line in input"),
      input_visual_line_end: z.string().optional().default("alt+e").describe("Move to end of visual line in input"),
      input_select_visual_line_home: z
        .string()
        .optional()
        .default("alt+shift+a")
        .describe("Select to start of visual line in input"),
      input_select_visual_line_end: z
        .string()
        .optional()
        .default("alt+shift+e")
        .describe("Select to end of visual line in input"),
      input_buffer_home: z.string().optional().default("home").describe("Move to start of buffer in input"),
      input_buffer_end: z.string().optional().default("end").describe("Move to end of buffer in input"),
      input_select_buffer_home: z
        .string()
        .optional()
        .default("shift+home")
        .describe("Select to start of buffer in input"),
      input_select_buffer_end: z.string().optional().default("shift+end").describe("Select to end of buffer in input"),
      input_delete_line: z.string().optional().default("ctrl+shift+d").describe("Delete line in input"),
      input_delete_to_line_end: z.string().optional().default("ctrl+k").describe("Delete to end of line in input"),
      input_delete_to_line_start: z.string().optional().default("ctrl+u").describe("Delete to start of line in input"),
      input_backspace: z.string().optional().default("backspace,shift+backspace").describe("Backspace in input"),
      input_delete: z.string().optional().default("ctrl+d,delete,shift+delete").describe("Delete character in input"),
      input_undo: z.string().optional().default("ctrl+-,super+z").describe("Undo in input"),
      input_redo: z.string().optional().default("ctrl+.,super+shift+z").describe("Redo in input"),
      input_word_forward: z
        .string()
        .optional()
        .default("alt+f,alt+right,ctrl+right")
        .describe("Move word forward in input"),
      input_word_backward: z
        .string()
        .optional()
        .default("alt+b,alt+left,ctrl+left")
        .describe("Move word backward in input"),
      input_select_word_forward: z
        .string()
        .optional()
        .default("alt+shift+f,alt+shift+right")
        .describe("Select word forward in input"),
      input_select_word_backward: z
        .string()
        .optional()
        .default("alt+shift+b,alt+shift+left")
        .describe("Select word backward in input"),
      input_delete_word_forward: z
        .string()
        .optional()
        .default("alt+d,alt+delete,ctrl+delete")
        .describe("Delete word forward in input"),
      input_delete_word_backward: z
        .string()
        .optional()
        .default("ctrl+w,ctrl+backspace,alt+backspace")
        .describe("Delete word backward in input"),
      history_previous: z.string().optional().default("up").describe("Previous history item"),
      history_next: z.string().optional().default("down").describe("Next history item"),
      session_child_cycle: z.string().optional().default("<leader>right").describe("Next child session"),
      session_child_cycle_reverse: z.string().optional().default("<leader>left").describe("Previous child session"),
      session_parent: z.string().optional().default("<leader>up").describe("Go to parent session"),
      terminal_suspend: z.string().optional().default("ctrl+z").describe("Suspend terminal"),
      terminal_title_toggle: z.string().optional().default("none").describe("Toggle terminal title"),
      theme_mode_toggle: z.string().optional().default("<leader>m").describe("Toggle dark/light mode"),
      tips_toggle: z.string().optional().default("<leader>h").describe("Toggle tips on home screen"),
    })
    .strict()
    .meta({
      ref: "KeybindsConfig",
    })

  export const Server = z
    .object({
      port: z.number().int().positive().optional().describe("Port to listen on"),
      hostname: z.string().optional().describe("Hostname to listen on"),
      mdns: z.boolean().optional().describe("Enable mDNS service discovery"),
      cors: z.array(z.string()).optional().describe("Additional domains to allow for CORS"),
    })
    .strict()
    .meta({
      ref: "ServerConfig",
    })

  export const Layout = z.enum(["auto", "stretch"]).meta({
    ref: "LayoutConfig",
  })
  export type Layout = z.infer<typeof Layout>

  export const Provider = ModelsDev.Provider.partial()
    .extend({
      whitelist: z.array(z.string()).optional(),
      blacklist: z.array(z.string()).optional(),
      models: z
        .record(
          z.string(),
          ModelsDev.Model.partial().extend({
            variants: z
              .record(
                z.string(),
                z
                  .object({
                    disabled: z.boolean().optional().describe("Disable this variant for the model"),
                  })
                  .catchall(z.any()),
              )
              .optional()
              .describe("Variant-specific configuration"),
          }),
        )
        .optional(),
      options: z
        .object({
          apiKey: z.string().optional(),
          requiresCredential: z
            .boolean()
            .optional()
            .describe("Keep saved connection settings inactive without a credential."),
          baseURL: z.string().optional(),
          tokenCommand: z
            .string()
            .optional()
            .describe(
              "Shell command whose stdout is a short-lived bearer token. Sent as 'Authorization: Bearer <token>' on every request and re-minted automatically before the token's JWT exp (or every request for a non-JWT token). Use for providers behind rotating/SSO-minted credentials.",
            ),
          enterpriseUrl: z.string().optional().describe("GitHub Enterprise URL for copilot authentication"),
          setCacheKey: z.boolean().optional().describe("Enable promptCacheKey for this provider (default false)"),
          timeout: z
            .union([
              z
                .number()
                .int()
                .positive()
                .max(2_147_483_647)
                .describe(
                  "Optional total wall-clock timeout in milliseconds for a provider request. No total timeout is applied by default; active long-running generations are allowed to finish.",
                ),
              z.literal(false).describe("Explicitly disable the optional total wall-clock timeout."),
            ])
            .optional()
            .describe(
              "Optional total wall-clock timeout in milliseconds for a provider request. No total timeout is applied by default. The response stays open until completion, explicit cancellation, or a configured deadline; connectTimeout separately bounds the wait for response headers.",
            ),
          idleTimeout: z
            .union([
              z
                .number()
                .int()
                .positive()
                .max(2_147_483_647)
                .describe(
                  "Maximum provider response-body inactivity in milliseconds; resets on every body chunk, including keepalives and streamed private reasoning. Remote endpoints, including the managed Ace gateway, default to 600000 (10 minutes); local endpoints default to disabled.",
                ),
              z.literal(false).describe("Disable the provider inactivity watchdog."),
            ])
            .optional()
            .describe(
              "Maximum provider response-body inactivity in milliseconds. Remote endpoints, including the managed Ace gateway, default to 600000 (10 minutes); local endpoints (loopback or .local base URLs and bundled local providers) default to disabled. Set false to disable.",
            ),
          connectTimeout: z
            .union([z.number().int().positive().max(2_147_483_647), z.literal(false)])
            .optional()
            .describe(
              "Maximum wait for provider response headers in milliseconds, including connection setup and upstream admission. Defaults to 300000 (5 minutes), to 600000 (10 minutes) for the managed Ace gateway, which sends headers only once the upstream body begins, and to disabled for local endpoints (loopback or .local base URLs and the ollama, lmstudio, llamacpp, vllm and jan providers), which send headers only after prompt processing. Set false to disable.",
            ),
          outputIdleTimeout: z
            .union([z.number().int().positive().max(2_147_483_647), z.literal(false)])
            .optional()
            .describe(
              "Optional maximum wait for new readable model output or tool-call activity in milliseconds. Disabled by default because providers can reason without publishing text. When configured, transport keepalives do not reset it; tool execution and local processing suspend it. Set false to disable.",
            ),
        })
        .catchall(z.any())
        .optional(),
    })
    .strict()
    .meta({
      ref: "ProviderConfig",
    })
  export type Provider = z.infer<typeof Provider>

  export const Info = z
    .object({
      $schema: z.string().optional().describe("JSON schema reference for configuration validation"),
      theme: z.string().optional().describe("Theme name to use for the interface"),
      keybinds: Keybinds.optional().describe("Custom keybind configurations"),
      logLevel: Log.Level.optional().describe("Log level"),
      server: Server.optional().describe("Server configuration for openscience serve and web commands"),
      command: z.record(z.string(), Command).optional().describe("Command configuration"),
      skills: Skills.optional().describe("Additional skill folder paths"),
      watcher: z
        .object({
          ignore: z.array(z.string()).optional(),
        })
        .optional(),
      plugin: z.string().array().optional(),
      snapshot: z.boolean().optional(),
      autoupdate: z
        .union([z.boolean(), z.literal("notify")])
        .optional()
        .describe(
          "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
        ),
      disabled_providers: z.array(z.string()).optional().describe("Disable providers that are loaded automatically"),
      enabled_providers: z
        .array(z.string())
        .optional()
        .describe("When set, ONLY these providers will be enabled. All other providers will be ignored"),
      model: z.string().describe("Model to use in the format of provider/model, eg anthropic/claude-2").optional(),
      small_model: z
        .string()
        .describe("Small model to use for tasks like title generation in the format of provider/model")
        .optional(),
      default_agent: z
        .string()
        .optional()
        .describe(
          "Default agent to use when none is specified. Must be a primary agent. Falls back to 'research' if not set or if the specified agent is invalid.",
        ),
      subagents: (SubagentBudget.Settings as unknown as z.ZodType<SubagentBudget.Settings>)
        .optional()
        .describe("User-approved limits and model policy for bounded Task subagents; main-agent calls are excluded"),
      subagent_depth: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("How many levels of subagents a session may nest (default 1: only the lead dispatches workers)"),
      harness: z
        .object({
          "headless-policy": z.boolean().optional(),
          redirect: z.boolean().optional(),
          deliverables: z.boolean().optional(),
          acceptance: z.boolean().optional(),
          unattended: z
            .boolean()
            .optional()
            .describe(
              "Under autonomous autonomy, a final answer that asks the user to upload, provide, confirm or choose is answered once: proceed on the inputs as supplied, state the assumption, deliver; a turn that asked before calling any tool is told to stop instead when the message asked for no work",
            ),
          review: z
            .boolean()
            .optional()
            .describe(
              "When the deliverable is a written report, one fresh-context read of the request against the report before the turn ends, and one continuation with what the report does not address",
            ),
          budget: z.boolean().optional(),
          cost: z
            .union([z.boolean(), z.object({ max_usd: z.number().positive().optional() })])
            .optional()
            .describe("Spend visibility beside the time budget; an optional soft ceiling injects a wrap-up reminder"),
          visual: z
            .boolean()
            .optional()
            .describe(
              "Tell the agent once, before its next request, when the person takes over or hands back the built-in browser",
            ),
          "durable-jobs": z.boolean().optional(),
          workers: z.boolean().optional(),
        })
        .optional()
        .describe("Harness units, each on by default; set one to false to remove its behaviour"),
      billing: z
        .object({
          llm: z
            .enum(["managed", "byok"])
            .nullable()
            .optional()
            .describe(
              "How LLM inference is paid for. 'managed' pays from the purchased Wallet; 'byok' uses only user-owned keys, subscriptions, or local models.",
            ),
          compute: z
            .literal("byok")
            .optional()
            .catch("byok")
            .describe(
              "@deprecated Retained so existing 2.x config files keep parsing. Compute always uses user-owned routes.",
            ),
        })
        .optional()
        .describe("Provider access configuration for Ace or user-owned credentials."),
      username: z
        .string()
        .optional()
        .describe("Custom username to display in conversations instead of system username"),
      mode: z
        .object({
          build: Agent.optional(),
          plan: Agent.optional(),
        })
        .catchall(Agent)
        .optional()
        .describe("@deprecated Use `agent` field instead."),
      agent: z
        .object({
          // primary
          plan: Agent.optional(),
          build: Agent.optional(),
          write: Agent.optional(),
          // subagent
          explore: Agent.optional(),
          // specialized
          title: Agent.optional(),
          compaction: Agent.optional(),
        })
        .catchall(Agent)
        .optional()
        .describe("Agent configuration"),
      provider: z
        .record(z.string(), Provider)
        .optional()
        .describe("Custom provider configurations and model overrides"),
      mcp: z
        .record(
          z.string(),
          z.union([
            Mcp,
            z
              .object({
                enabled: z.boolean(),
              })
              .strict(),
          ]),
        )
        .optional()
        .describe("MCP (Model Context Protocol) server configurations"),
      formatter: z
        .union([
          z.literal(false),
          z.record(
            z.string(),
            z.object({
              disabled: z.boolean().optional(),
              command: z.array(z.string()).optional(),
              environment: z.record(z.string(), z.string()).optional(),
              extensions: z.array(z.string()).optional(),
            }),
          ),
        ])
        .optional(),
      lsp: z
        .union([
          z.literal(false),
          z.record(
            z.string(),
            z.union([
              z.object({
                disabled: z.literal(true),
              }),
              z.object({
                command: z.array(z.string()),
                extensions: z.array(z.string()).optional(),
                disabled: z.boolean().optional(),
                env: z.record(z.string(), z.string()).optional(),
                initialization: z.record(z.string(), z.any()).optional(),
              }),
            ]),
          ),
        ])
        .optional()
        .refine(
          (data) => {
            if (!data) return true
            if (typeof data === "boolean") return true
            const serverIds = new Set(Object.values(LSPServer).map((s) => s.id))

            return Object.entries(data).every(([id, config]) => {
              if (config.disabled) return true
              if (serverIds.has(id)) return true
              return Boolean(config.extensions)
            })
          },
          {
            error: "For custom LSP servers, 'extensions' array is required.",
          },
        ),
      instructions: z.array(z.string()).optional().describe("Additional instruction files or patterns to include"),
      layout: Layout.optional().describe("@deprecated Always uses stretch layout."),
      permission: Permission.optional(),
      sandbox: Sandbox.optional().describe("OS-level execution sandbox for the agent's shell commands."),
      tools: z.record(z.string(), z.boolean()).optional(),
      enterprise: z
        .object({
          url: z.string().optional().describe("Enterprise URL"),
        })
        .optional(),
      compaction: z
        .object({
          auto: z.boolean().optional().describe("Enable automatic compaction when context is full (default: true)"),
          prune: z.boolean().optional().describe("Enable pruning of old tool outputs (default: true)"),
          pruneInputs: z
            .boolean()
            .optional()
            .describe(
              "Experimental. When a tool call is pruned, also shorten its long string arguments (a patch body, a script) to a preview in what the model re-reads. The stored input stays complete and a write that reproduces a preview is refused. Default: false.",
            ),
          threshold: z
            .number()
            .min(0)
            .max(1)
            .optional()
            .describe("@deprecated Ignored. Automatic compaction uses the model's usable context capacity."),
          fallbackContext: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Assumed context window (tokens) when a provider reports 0 (default: 128000)"),
          tailTurns: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Minimum recent turns kept verbatim during compaction (default: 2)"),
          tailTokens: z
            .number()
            .int()
            .positive()
            .optional()
            .describe(
              "Token budget for the verbatim recent tail during compaction (default: clamp(0.20*usable, 8000, 32000))",
            ),
          recentImages: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe(
              "How many recent images travel in full with each model request; once the cap is exceeded the older half are released together and become text placeholders that can be read again (default: 20)",
            ),
        })
        .optional(),
      experimental: z
        .object({
          batch_tool: z.boolean().optional().describe("Enable the batch tool"),
          primary_tools: z
            .array(z.string())
            .optional()
            .describe("Tools that should only be available to primary agents."),
          continue_loop_on_deny: z.boolean().optional().describe("Continue the agent loop when a tool call is denied"),
          plan_mode: z.boolean().optional().describe("Replace TodoWrite with PlanWrite and show plan panel in sidebar"),
          agent_messages: z
            .object({
              to_subagent: z.boolean().optional().describe("An agent can write to its running subagents"),
              to_parent: z.boolean().optional().describe("A subagent can write to the agent that started it"),
              between_subagents: z.boolean().optional().describe("Subagents of the same agent can write to each other"),
            })
            .strict()
            .optional()
            .describe("Messages that agents of one task can send to each other while they work"),
          mcp_timeout: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Timeout in milliseconds for model context protocol (MCP) requests"),
        })
        .optional(),
    })
    .strict()
    .meta({
      ref: "Config",
    })

  export type Info = z.output<typeof Info>

  export const global = lazy(async () => {
    // Same order as CONFIG_FILES: openscience.json merges last, and
    // globalConfigFile writes it in preference to the jsonc when both exist.
    let result: Info = pipe(
      {},
      mergeDeep(await loadFile(path.join(Global.Path.config, "config.json"))),
      mergeDeep(await loadFile(path.join(Global.Path.config, "openscience.jsonc"))),
      mergeDeep(await loadFile(path.join(Global.Path.config, "openscience.json"))),
    )
    const worker = await WorkerSettings.read()
    if (worker.error)
      log.warn("worker.json is unreadable; using defaults", { path: WorkerSettings.file(), error: worker.error })
    if (worker.settings) result.subagents = worker.settings

    const legacy = path.join(Global.Path.config, "config")
    if (existsSync(legacy)) {
      await import(pathToFileURL(legacy).href, {
        with: {
          type: "toml",
        },
      })
        .then(async (mod) => {
          const { provider, model, ...rest } = mod.default
          // Same order as the merge above, so a migration that rewrites
          // config.json carries the same values the live loader would pick.
          const files = ["config.json", "openscience.jsonc", "openscience.json"].map((name) =>
            path.join(Global.Path.config, name),
          )
          await CredentialLifecycle.serialized(async () => {
            // Re-read every source under the shared config lease. The initial
            // lazy-load snapshot may be stale if another process wrote MCP
            // authority while the TOML module was loading.
            let current: Info = {}
            for (const file of files) {
              const raw = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return undefined
                throw error
              })
              if (!raw) continue
              const protectedText = await sealedConfigText(raw, file)
              if (protectedText !== raw) await durableConfigWrite(file, protectedText)
              current = mergeDeep(current, await McpSecretStorage.reveal(parseConfig(protectedText, file)))
            }
            if (provider && model) current.model = `${provider}/${model}`
            result = mergeDeep(current, rest)
            const target = path.join(Global.Path.config, "config.json")
            const protectedText = await sealedConfigText(JSON.stringify(result, null, 2), target)
            await durableConfigWrite(target, protectedText)
          })
          await fs.unlink(legacy)
        })
        .catch(() => {})
    }

    return result
  })

  async function loadFile(filepath: string): Promise<Info> {
    log.info("loading", { path: filepath })
    let text = await HostPath.text(filepath).catch((err) => {
      if (err.code === "ENOENT" || err instanceof RunPaths.RefusedError) return
      throw new JsonError({ path: filepath }, { cause: err })
    })
    if (!text) return {}
    text = await protectConfigText(text, filepath)
    if (!text) return {}
    return load(text, filepath)
  }

  async function sealedConfigText(text: string, filepath: string): Promise<string> {
    const errors: JsoncParseError[] = []
    const value = parseJsonc(text, errors, { allowTrailingComma: true }) as unknown
    if (errors.length || !value || typeof value !== "object" || Array.isArray(value)) return text
    let result = text
    for (const item of McpSecretStorage.paths(value)) {
      const sealed = await McpSecretStorage.seal(item.value, item.context)
      if (sealed === item.value) continue
      result = applyEdits(
        result,
        modify(result, item.path, sealed, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        }),
      )
    }
    if (result === text) return text

    const checked = parseJsonc(result, [], { allowTrailingComma: true }) as unknown
    const revealed = await McpSecretStorage.reveal(checked)
    const expected = Object.fromEntries(
      await Promise.all(
        McpSecretStorage.paths(value).map(async (item) => [
          item.path.join("\u0000"),
          await McpSecretStorage.open(item.value, item.context),
        ]),
      ),
    )
    const actual = Object.fromEntries(
      McpSecretStorage.paths(revealed).map((item) => [item.path.join("\u0000"), item.value]),
    )
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new JsonError({ path: filepath, message: "Encrypted MCP fields did not round-trip exactly" })
    }
    return result
  }

  async function durableConfigWrite(filepath: string, text: string): Promise<void> {
    const parsed = parseConfig(text, filepath)
    await McpSecretStorage.reveal(parsed).catch((error) => {
      throw new JsonError({ path: filepath, message: "An encrypted MCP field could not be verified" }, { cause: error })
    })
    await fs.mkdir(path.dirname(filepath), { recursive: true })
    const temporary = `${filepath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      const handle = await fs.open(temporary, "wx", 0o600)
      await handle
        .writeFile(text, "utf8")
        .then(() => handle.chmod(0o600))
        .then(() => handle.sync())
        .finally(() => handle.close())
      const persisted = await fs.readFile(temporary, "utf8")
      if (persisted !== text) throw new Error("Config candidate changed before commit")
      await McpSecretStorage.reveal(parseConfig(persisted, filepath))
      await fs.rename(temporary, filepath)
      if (process.platform !== "win32") {
        const directory = await fs.open(path.dirname(filepath), "r")
        await directory.sync().finally(() => directory.close())
      }
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async function protectConfigText(text: string, filepath: string): Promise<string | undefined> {
    if ((await sealedConfigText(text, filepath)) === text) return text
    // Re-read under the same cross-process lease used by every config RMW.
    // Computing from the pre-lease snapshot could overwrite a sibling setMcp
    // that landed between read and migration.
    return CredentialLifecycle.serialized(async () => {
      const current = await fs.readFile(filepath, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined
        throw error
      })
      if (current === undefined) return undefined
      const protectedText = await sealedConfigText(current, filepath)
      if (protectedText !== current) await durableConfigWrite(filepath, protectedText)
      return protectedText
    })
  }

  async function resolveReferences(value: unknown, configFilepath: string): Promise<unknown> {
    if (typeof value === "string") {
      let resolved = value.replace(/\{env:([^}]+)\}/g, (_, varName: string) => process.env[varName] || "")
      const matches = [...resolved.matchAll(/\{file:([^}]+)\}/g)]
      for (const match of matches) {
        const reference = match[0]
        let filePath = match[1]
        if (filePath.startsWith("~/")) filePath = path.join(os.homedir(), filePath.slice(2))
        const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(path.dirname(configFilepath), filePath)
        const contents = await HostPath.text(absolute).catch((error: NodeJS.ErrnoException) => {
          const message = `bad file reference: "${reference}"`
          if (error.code === "ENOENT") {
            throw new InvalidError(
              { path: configFilepath, message: `${message} ${absolute} does not exist` },
              { cause: error },
            )
          }
          throw new InvalidError({ path: configFilepath, message }, { cause: error })
        })
        // A function replacement: `$$`, `$&` and friends in the file are content, not patterns.
        resolved = resolved.replace(reference, () => contents.trim())
      }
      return resolved
    }
    if (Array.isArray(value)) return Promise.all(value.map((item) => resolveReferences(item, configFilepath)))
    if (!value || typeof value !== "object") return value
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([key, item]) => [key, await resolveReferences(item, configFilepath)]),
      ),
    )
  }

  async function load(text: string, configFilepath: string) {
    const errors: JsoncParseError[] = []
    const raw = parseJsonc(text, errors, { allowTrailingComma: true })
    if (errors.length) {
      const lines = text.split("\n")
      const errorDetails = errors
        .map((e) => {
          const beforeOffset = text.substring(0, e.offset).split("\n")
          const line = beforeOffset.length
          const column = beforeOffset[beforeOffset.length - 1].length + 1
          const problemLine = lines[line - 1]

          const error = `${printParseErrorCode(e.error)} at line ${line}, column ${column}`
          if (!problemLine) return error

          return `${error}\n   Line ${line}: ${problemLine}\n${"".padStart(column + 9)}^`
        })
        .join("\n")

      throw new JsonError({
        path: configFilepath,
        message: `\n--- JSONC Input ---\n${text}\n--- Errors ---\n${errorDetails}\n--- End ---`,
      })
    }

    // Bound MCP envelopes intentionally use the literal, persisted authority
    // representation as associated data. Reveal them before expanding
    // `{env:...}` / `{file:...}` references so a legitimate reference-backed
    // URL, client ID, scope, or local command cannot change the seal context.
    const revealed = await McpSecretStorage.reveal(raw)
    const parsed = Info.safeParse(await resolveReferences(revealed, configFilepath))
    if (parsed.success) {
      const data = parsed.data
      if (data.plugin) {
        for (let i = 0; i < data.plugin.length; i++) {
          const plugin = data.plugin[i]
          try {
            data.plugin[i] = import.meta.resolve!(plugin, configFilepath)
          } catch (err) {}
        }
      }
      return data
    }

    throw new InvalidError({
      path: configFilepath,
      issues: parsed.error.issues,
    })
  }
  export const JsonError = NamedError.create(
    "ConfigJsonError",
    z.object({
      path: z.string(),
      message: z.string().optional(),
    }),
  )

  export const ConfigDirectoryTypoError = NamedError.create(
    "ConfigDirectoryTypoError",
    z.object({
      path: z.string(),
      dir: z.string(),
      suggestion: z.string(),
    }),
  )

  export const InvalidError = NamedError.create(
    "ConfigInvalidError",
    z.object({
      path: z.string(),
      issues: z.custom<z.core.$ZodIssue[]>().optional(),
      message: z.string().optional(),
    }),
  )

  export async function get() {
    return state().then((x) => x.config)
  }

  export async function getExecution() {
    const current = await state()
    if (await ProjectTrust.allowed(Instance.project)) return current.config
    return {
      ...current.config,
      command: current.execution.command,
      agent: current.execution.agent,
      mode: current.execution.mode,
      default_agent: current.execution.default_agent,
      permission: current.execution.permission,
      tools: current.execution.tools,
      plugin: current.execution.plugin,
      mcp: current.execution.mcp,
      formatter: current.execution.formatter,
      lsp: current.execution.lsp,
      skills: current.execution.skills,
      provider: current.execution.provider,
    }
  }

  /**
   * Whether a named executable setting is supplied or changed by project
   * config. This provenance is kept separate from getExecution(): callers with
   * cached formatter/LSP definitions still need to re-check trust after a
   * project is revoked.
   */
  export async function projectControls(section: "formatter" | "lsp", name: string) {
    const current = await state()
    const value = (config: Info) => {
      const entries = config[section]
      if (entries === false) return false
      return entries?.[name]
    }
    return JSON.stringify(value(current.config)) !== JSON.stringify(value(current.execution))
  }

  /** Whether an exact provider token command entered through project-owned
   * config. Unlike getExecution(), the baseline remains project-free after a
   * project is trusted, so cached provider clients can keep enforcing trust at
   * every later mint boundary. */
  export async function projectControlsProviderToken(providerID: string, command: string) {
    const current = await state()
    const value = (config: Info) => config.provider?.[providerID]?.options?.tokenCommand
    return value(current.config) === command && value(current.execution) !== command
  }

  /** Whether this exact plugin entry entered through project-owned config or a
   * project-local plugin directory. The execution baseline contains only
   * remote, global, custom-CLI, synced, and managed sources, so comparing the
   * final deduplicated entries preserves provenance even when a local plugin
   * overrides a global plugin with the same package name. */
  export async function projectControlsPlugin(plugin: string) {
    const current = await state()
    const all = current.config.plugin ?? []
    const trusted = current.execution.plugin ?? []
    return all.includes(plugin) && !trusted.includes(plugin)
  }

  /** Whether an MCP definition entered through project-owned config. Kept as
   * provenance so a tool object retained across revocation can re-check trust
   * at its actual remote call boundary. */
  export async function projectControlsMcp(name: string) {
    const current = await state()
    return JSON.stringify(current.config.mcp?.[name]) !== JSON.stringify(current.execution.mcp?.[name])
  }

  export async function getGlobal() {
    return global()
  }

  /** The project config file as written, without the personal config beneath it. */
  export async function getProject(): Promise<Info> {
    const filepath = projectConfigFile()
    const file = Bun.file(filepath)
    return (await file.exists()) ? rawConfig(await file.text(), filepath) : {}
  }

  export async function update(config: Info) {
    // Write to an actual project config READ path (openscience.json / .openscience/…)
    // — the previous `<Instance.directory>/config.json` is only read as the GLOBAL
    // config, never as project config, so PATCH /config appeared to save but the
    // change vanished on the next Instance reload.
    const filepath = projectConfigFile()
    // Read (and, for a legacy plaintext MCP config, migrate) before entering
    // the update mutation. protectConfigText owns the same cross-process
    // credential lease, so doing this inside `write` would self-deadlock.
    await loadFile(filepath)
    const write = async () => {
      // Merge onto the file as written, not the loaded view: loading resolves
      // {env:…} references and rewrites plugin specifiers, and writing that
      // back would pin resolved secrets into a project file.
      const before = await Bun.file(filepath)
        .text()
        .catch((err) => {
          if (err.code === "ENOENT") return "{}"
          throw new JsonError({ path: filepath }, { cause: err })
        })
      const existing = await McpSecretStorage.reveal(rawConfig(before, filepath))
      const merged = mergeDeep(existing, config)
      assertValid(merged, filepath)
      const text = filepath.endsWith(".jsonc")
        ? patchJsonc(before, await McpSecretStorage.protect(config))
        : JSON.stringify(await McpSecretStorage.protect(merged), null, 2)
      await durableConfigWrite(filepath, await sealedConfigText(text, filepath))
      await Instance.dispose({ strict: config.mcp !== undefined })
    }
    if (config.mcp === undefined) return CredentialLifecycle.serialized(write)
    return CredentialLifecycle.mutate("mcp-config.project-update", write)
  }

  // Both writers pick the plain json file over its jsonc sibling because the
  // loaders merge json last: a save into the jsonc while both exist would be
  // shadowed on the next read. A fresh config is still created as jsonc.
  function globalConfigFile() {
    const candidates = ["openscience.json", "openscience.jsonc", "config.json"].map((file) =>
      path.join(Global.Path.config, file),
    )
    for (const file of candidates) {
      if (existsSync(file)) return file
    }
    return path.join(Global.Path.config, "openscience.jsonc")
  }

  function projectConfigFile() {
    const candidates = [
      path.join(Instance.worktree, "openscience.json"),
      path.join(Instance.worktree, "openscience.jsonc"),
      path.join(Instance.worktree, ".openscience", "openscience.json"),
      path.join(Instance.worktree, ".openscience", "openscience.jsonc"),
      // legacy pre-rename names: keep writing to an existing project config
      path.join(Instance.worktree, "synsc.json"),
      path.join(Instance.worktree, "synsc.jsonc"),
      path.join(Instance.worktree, ".synsc", "synsc.json"),
      path.join(Instance.worktree, ".synsc", "synsc.jsonc"),
    ]
    for (const file of candidates) {
      if (existsSync(file)) return file
    }
    return path.join(Instance.worktree, "openscience.jsonc")
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
  }

  function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
    // Descend only into an existing object. Where the file holds a scalar
    // (`"permission": "allow"`) or nothing, the patch value replaces the node
    // whole; descending would ask jsonc-parser to index into a string.
    const existing = path.length
      ? findNodeAtLocation(parseTree(input) ?? { type: "null", offset: 0, length: 0 }, path)
      : undefined
    const descend =
      isRecord(patch) &&
      !(path.length === 1 && path[0] === "subagents") &&
      (path.length === 0 || existing?.type === "object")
    if (!descend) {
      const edits = modify(input, path, patch, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 2,
        },
      })
      return applyEdits(input, edits)
    }

    return Object.entries(patch as Record<string, unknown>).reduce((result, [key, value]) => {
      if (value === undefined) return result
      return patchJsonc(result, value, [...path, key])
    }, input)
  }

  /**
   * The file's own value, validated but not transformed. Schema transforms
   * expand `"permission": "allow"` into an object and fill every keybind
   * default; writing that view back would freeze defaults into the user's
   * file and turn a scalar into an object the next patch cannot descend.
   */
  function rawConfig(text: string, filepath: string): Info {
    parseConfig(text, filepath)
    return (parseJsonc(text, [], { allowTrailingComma: true }) ?? {}) as Info
  }

  function assertValid(config: unknown, filepath: string) {
    const parsed = Info.safeParse(config)
    if (parsed.success) return
    throw new InvalidError({ path: filepath, issues: parsed.error.issues })
  }

  /**
   * Refresh per-project config after a GLOBAL write and announce it. Most
   * global settings still dispose open project instances because their MCP,
   * plugin, sandbox, formatter, or LSP state may need rebuilding. Narrow
   * routing-only writes can preserve those instances: the revision carried by
   * Config.state makes the new value visible to the next Config.get() without
   * interrupting an active turn.
   *
   * The provider cache is dropped here too, and specifically BEFORE the
   * announcement. Provider memoises the resolved provider/SDK map at module
   * scope keyed only by directory + trust, which Instance.disposeAll() does
   * not touch and this write does not change — so it outlives the write. The
   * SPA refetches GET /provider the instant it sees `global.disposed`, and a
   * refetch that lands in the gap re-memoises the PRE-write map (the key just
   * added still missing, billing still reading managed) with nothing left to
   * invalidate it afterwards. Announcing a disposal that the provider map has
   * not honoured yet is the bug; the two belong together.
   */
  async function disposeGlobalInstances(options: { preserveInstances?: boolean; strict?: boolean } = {}) {
    globalRevision++
    if (!options.preserveInstances) {
      if (options.strict) await Instance.disposeAll({ strict: true })
      else await Instance.disposeAll().catch(() => undefined)
    }
    // Lazy because provider.ts imports Config — the same cycle-break
    // provider/models.ts and openscience/index.ts already use to reach it.
    // Best-effort like the disposal above: the config file is already written
    // by the time this runs, so a throw here (e.g. provider module init
    // failing) must not turn a landed write into a rejected one.
    await import("../provider/provider")
      .then((m) => m.Provider.invalidate())
      .catch((e) =>
        log.warn("failed to invalidate provider cache", { error: e instanceof Error ? e.message : String(e) }),
      )
    GlobalBus.emit("event", {
      directory: "global",
      payload: {
        type: Event.Disposed.type,
        properties: {},
      },
    })
  }

  /**
   * Config.updateGlobal is also the narrow write path for model selection and
   * billing-route changes. Those values are consumed through Config.state (and
   * Provider's separately invalidated memo), so the revision above is enough
   * to make them visible immediately. Tearing down every project for these
   * patches would interrupt active turns and reject unrelated approvals.
   *
   * Keep the allow-list deliberately small: MCP, provider definitions,
   * plugins, permissions, sandboxing, formatters, LSP, and other runtime
   * configuration still require the normal full instance rebuild.
   */
  function canPreserveInstances(config: Info) {
    const refreshOnly = new Set<keyof Info>(["billing", "model", "small_model", "subagents"])
    return Object.keys(config).every(
      (key) =>
        refreshOnly.has(key as keyof Info) ||
        (key === "skills" && Object.keys(config.skills ?? {}).every((field) => field === "disabled")) ||
        // The tool list is made for each step, so running agents get or lose the tool in their next one.
        (key === "experimental" && Object.keys(config.experimental ?? {}).every((field) => field === "agent_messages")),
    )
  }

  async function patchConfigPath(scope: Scope, target: string[], value: unknown) {
    const write = async () => {
      const filepath = scope === "global" ? globalConfigFile() : projectConfigFile()
      const before = await Bun.file(filepath)
        .text()
        .catch((err) => {
          if (err.code === "ENOENT") return "{}"
          throw new JsonError({ path: filepath }, { cause: err })
        })
      const edits = modify(before, target, value, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 2,
        },
      })
      const updated = applyEdits(before, edits)
      const protectedText = await sealedConfigText(updated, filepath)
      await durableConfigWrite(filepath, protectedText)
      const parsed = parseConfig(protectedText, filepath)
      global.reset()
      if (scope === "global") {
        await disposeGlobalInstances({ strict: target[0] === "mcp", preserveInstances: target[0] === "provider" })
      } else {
        await Instance.dispose({ strict: target[0] === "mcp" })
      }
      return { config: parsed, path: filepath }
    }
    if (target[0] !== "mcp") return CredentialLifecycle.serialized(write)
    return CredentialLifecycle.mutate(`mcp-config.patch:${target[1] ?? "root"}`, write)
  }

  export async function setMcp(name: string, mcp: Mcp, scope: Scope = "global") {
    return patchConfigPath(scope, ["mcp", name], mcp)
  }

  export async function removeMcp(name: string, scope: Scope = "global") {
    return patchConfigPath(scope, ["mcp", name], undefined)
  }

  /** Register a custom provider block (e.g. a local Ollama / LM Studio /
   *  OpenAI-compatible endpoint) under `provider.<id>`, JSONC-preserving.
   *  Defaults to the GLOBAL config since a local endpoint is machine-wide, not
   *  per-project. Mirrors setMcp. */
  export async function setProvider(id: string, provider: Provider, scope: Scope = "global") {
    return patchConfigPath(scope, ["provider", id], provider)
  }

  /** Remove a custom provider block. */
  export async function removeProvider(id: string, scope: Scope = "global") {
    return patchConfigPath(scope, ["provider", id], undefined)
  }

  /**
   * Execution-sandbox policy resolved from GLOBAL + MANAGED (admin) config only.
   * Project config is deliberately excluded: the sandbox is a machine-wide safety
   * boundary, so an untrusted repo's `openscience.json` must not be able to weaken
   * or disable it. Managed (enterprise) config wins over the user's global config.
   */
  export async function trustedSandboxPolicy(): Promise<{
    config: Sandbox
    managed: Sandbox
  }> {
    const base = (await global()).sandbox
    let managed: Sandbox | undefined
    if (existsSync(managedConfigDir)) {
      let acc: Info = {}
      for (const file of CONFIG_FILES) acc = mergeDeep(acc, await loadFile(path.join(managedConfigDir, file)))
      managed = acc.sandbox
    }
    const policy = { ...(base ?? {}), ...(managed ?? {}) }
    return {
      managed: managed ?? {},
      config: {
        // New installations start in the low-friction contained mode. `false`
        // remains an explicit, durable Full access choice for existing users.
        enabled: policy.enabled ?? true,
        // A run with a list of hosts limits its commands to them, whatever the user's
        // own setting is. An administrator's deny stands, and stops the run at launch.
        network: RunPaths.offline()
          ? "deny"
          : RunPaths.hosts() && managed?.network !== "deny"
            ? "allowlist"
            : (policy.network ?? "deny"),
        allowWrite: policy.allowWrite ?? [],
        onUnavailable: policy.onUnavailable ?? "error",
        requireProjectTrust: policy.requireProjectTrust ?? false,
      },
    }
  }

  export async function trustedSandbox(): Promise<Sandbox> {
    const { config } = await trustedSandboxPolicy()
    // A run with rules started only because this project uses the sandbox,
    // which it can do while the setting for all projects is off.
    return RunPaths.flagged() ? { ...config, enabled: true } : config
  }

  /** Merge a patch into the GLOBAL `sandbox` config block, JSONC-preserving. The
   *  execution sandbox is a machine-wide safety setting and is only ever read
   *  from global + managed config (see {@link trustedSandbox}), so it is always
   *  written globally — a project-scoped value would be silently ignored. */
  export async function setSandbox(patch: Partial<Sandbox>) {
    const current = (await getGlobal()).sandbox
    const next: Sandbox = { ...(current ?? {}), ...patch }
    return patchConfigPath("global", ["sandbox"], next)
  }

  /** Remove a key path from the global config (deep-merge can't unset). */
  export async function unsetGlobal(target: string[]) {
    return patchConfigPath("global", target, undefined)
  }

  /** Read the raw (verbatim) global config file for an advanced editor. */
  export async function getGlobalRaw() {
    const filepath = globalConfigFile()
    const content = await Bun.file(filepath)
      .text()
      .catch((err) => {
        if (err.code === "ENOENT") return "{}\n"
        throw new JsonError({ path: filepath }, { cause: err })
      })
    return { content, path: filepath }
  }

  /** Replace the entire global config with verbatim content (supports
   *  removing keys, unlike the deep-merging updateGlobal). Validates that the
   *  content parses and matches the schema before writing. */
  export async function replaceGlobal(content: string) {
    return CredentialLifecycle.mutate("mcp-config.replace-global", async () => {
      const filepath = globalConfigFile()
      const parsed = parseConfig(content, filepath)
      const protectedText = await sealedConfigText(content, filepath)
      await durableConfigWrite(filepath, protectedText)
      global.reset()
      await disposeGlobalInstances({ strict: true })
      return parsed
    })
  }

  function parseConfig(text: string, filepath: string): Info {
    const errors: JsoncParseError[] = []
    const data = parseJsonc(text, errors, { allowTrailingComma: true })
    if (errors.length) {
      const lines = text.split("\n")
      const errorDetails = errors
        .map((e) => {
          const beforeOffset = text.substring(0, e.offset).split("\n")
          const line = beforeOffset.length
          const column = beforeOffset[beforeOffset.length - 1].length + 1
          const problemLine = lines[line - 1]

          const error = `${printParseErrorCode(e.error)} at line ${line}, column ${column}`
          if (!problemLine) return error

          return `${error}\n   Line ${line}: ${problemLine}\n${"".padStart(column + 9)}^`
        })
        .join("\n")

      throw new JsonError({
        path: filepath,
        message: `\n--- JSONC Input ---\n${text}\n--- Errors ---\n${errorDetails}\n--- End ---`,
      })
    }

    const parsed = Info.safeParse(data)
    if (parsed.success) return parsed.data

    throw new InvalidError({
      path: filepath,
      issues: parsed.error.issues,
    })
  }

  export async function updateGlobal(input: Info, options: { preserveInstances?: boolean } = {}) {
    const write = async () => {
      const filepath = globalConfigFile()
      const original = await Bun.file(filepath)
        .text()
        .catch((err) => {
          if (err.code === "ENOENT") return "{}"
          throw new JsonError({ path: filepath }, { cause: err })
        })

      const config: Info = { ...input }
      delete config.subagents
      const legacy = (rawConfig(original, filepath) as Info).subagents
      if (Object.hasOwn(input, "subagents")) await WorkerSettings.write(input.subagents)
      // Carry a bounded-run block written into the shared file by an earlier
      // build over to its own file, then drop it so older clients can start.
      else if (legacy !== undefined && (await WorkerSettings.read()).settings === undefined)
        await WorkerSettings.write(
          WorkerSettings.fromLegacy(legacy as Record<string, unknown>) as SubagentBudget.Settings,
        )
      const before =
        legacy === undefined
          ? original
          : applyEdits(
              original,
              modify(original, ["subagents"], undefined, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
            )

      const existing = await McpSecretStorage.reveal(rawConfig(before, filepath))
      const merged = mergeDeep(existing, config)
      assertValid(merged, filepath)
      const next = await (async () => {
        if (!filepath.endsWith(".jsonc")) {
          const protectedMerged = await McpSecretStorage.protect(merged)
          const protectedText = await sealedConfigText(JSON.stringify(protectedMerged, null, 2), filepath)
          await durableConfigWrite(filepath, protectedText)
          return parseConfig(protectedText, filepath)
        }

        // Patch only what the caller changed so comments and untouched
        // values survive as written.
        const updated = patchJsonc(before, await McpSecretStorage.protect(config))
        const protectedText = await sealedConfigText(updated, filepath)
        const result = parseConfig(protectedText, filepath)
        await durableConfigWrite(filepath, protectedText)
        return result
      })()

      global.reset()
      await disposeGlobalInstances({
        preserveInstances: options.preserveInstances ?? canPreserveInstances(config),
        strict: config.mcp !== undefined,
      })

      if (config.skills?.disabled !== undefined) {
        // Selection is read from live Config revision, so active work and
        // terminals survive. Refresh catalogs without an instance teardown.
        GlobalBus.emit("event", { directory: "global", payload: { type: "skill.updated", properties: {} } })
      }

      const revealed = await McpSecretStorage.reveal(next)
      const subagents = (await WorkerSettings.read()).settings
      return subagents ? { ...revealed, subagents } : revealed
    }
    if (input.mcp === undefined) return CredentialLifecycle.serialized(write)
    return CredentialLifecycle.mutate("mcp-config.update-global", write)
  }

  /** The agents that were left out, because their file is not valid. */
  export async function skippedAgents() {
    return state().then((x) => x.skipped)
  }

  export async function directories() {
    return state().then((x) => x.directories)
  }

  export async function executableDirectories() {
    const current = await state()
    if (await ProjectTrust.allowed(Instance.project)) return current.directories
    return current.executableDirectories
  }
}
