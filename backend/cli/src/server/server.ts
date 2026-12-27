import { BusEvent } from "@/bus/bus-event"
import { ManagedH2 } from "../provider/managed-h2"
import { Bus } from "@/bus"
import { Log } from "../util/log"
import { describeRoute, generateSpecs, validator, resolver, openAPIRouteHandler } from "hono-openapi"
import { SessionReview } from "@/collaboration/session-review"
import { ResultShare } from "../artifact/result-share"
import { Hono } from "hono"
import { cors } from "hono/cors"
import { streamSSE } from "hono/streaming"
import { serveWebAsset, wantsJson } from "../web/serve"
import { mountedFetch, mountPath, normalizeBasePath, routePath } from "../web/base-path"
import { webAssetContentSecurityPolicy } from "../web/csp"
import { isAllowedHost, isAllowedOrigin, isCorsPreflight, isCrossOrigin, isDeploymentAuthorized } from "./host-guard"
import { timingSafeEqual } from "../util/timing-safe"
import { FolderResolveRoutes } from "./routes/folder-resolve"
import { RepoRoutes } from "./routes/repo"
import z from "zod"
import { Provider } from "../provider/provider"
import { KeyCheck } from "../provider/key-check"
import { NamedError } from "@synsci/util/error"
import { McpRemoteUrl } from "../mcp/remote-url"
import { LSP } from "../lsp"
import { Format } from "../format"
import { Instance } from "../project/instance"
import { WorkerStatus } from "../session/worker-status"
import { Project } from "../project/project"
import { Vcs } from "../project/vcs"
import { Agent } from "../agent/agent"
import { Skill } from "../skill/skill"
import { PermissionNext } from "../permission/next"
import { Config } from "../config/config"
import { Auth } from "../auth"
import { Command } from "../command"
import { Global } from "../global"
import { ProjectRoutes, ProjectListRoutes } from "./routes/project"
import { SessionRoutes } from "./routes/session"
import { RuntimeRoutes } from "./routes/runtime"
import { PtyRoutes } from "./routes/pty"
import { McpRoutes } from "./routes/mcp"
import { ResearchTaskRoutes } from "./routes/research-tasks"
import { SlackResearch } from "@/research/slack"
import { ResearchWorker } from "@/research/worker"
import { ResearchLedger } from "@/research/ledger"
import { FileRoutes } from "./routes/file"
import { KernelRoutes, NotebookRoutes } from "./routes/notebook"
import { ProvenanceRoutes } from "./routes/provenance"
import { ConfigRoutes } from "./routes/config"
import { ExperimentalRoutes } from "./routes/experimental"
import { ProviderRoutes } from "./routes/provider"
import { lazy } from "@synsci/util/lazy"
import { InstanceBootstrap } from "../project/bootstrap"
import { Storage } from "../storage/storage"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { websocket } from "hono/bun"
import { HTTPException } from "hono/http-exception"
import { errors } from "./error"
import { QuestionRoutes } from "./routes/question"
import { ExperimentsRoutes } from "./routes/experiments"
import { PermissionRoutes } from "./routes/permission"
import { SearchRoutes } from "./routes/search"
import { GlobalRoutes } from "./routes/global"
import { SettingsSkillsRoutes } from "./routes/settings/skills"
import { NetworkSettingsRoutes } from "./routes/settings/network"
import { BrowserSettingsRoutes } from "./routes/settings/browser"
import { CredentialsRoutes } from "./routes/settings/credentials"
import { StorageRoutes } from "./routes/settings/storage"
import { ComputeSettingsRoutes } from "./routes/settings/compute"
import { SettingsPreferencesRoutes } from "./routes/settings/preferences"
import { UsageLoggingRoutes } from "./routes/settings/usage-logging"
import { UsageSettingsRoutes } from "./routes/settings/usage"
import { LocalModelsRoutes } from "./routes/settings/local"
import { SandboxSettingsRoutes } from "./routes/settings/sandbox"
import { CliSettingsRoutes } from "./routes/settings/cli"
import { UpdatesSettingsRoutes, desktopUpdateShutdownAuthorized } from "./routes/settings/updates"
import { DesktopVisualRoutes } from "./routes/desktop-visual"
import { bearerMatches } from "./bearer"
import { ScientificToolsSettingsRoutes } from "./routes/settings/scientific-tools"
import { projectSelection } from "./project-selection"
import { CredentialLifecycle } from "../credentials/lifecycle"
import { CredentialTeardown } from "../credentials/teardown"
import { DataRootBarrier } from "../global/data-root-barrier"
import { OnboardingAuthRoutes } from "./routes/onboarding-auth"
import { SearchSettingsRoutes } from "./routes/settings/search"
import { ProviderConnectionRoutes } from "./routes/provider-connection"
import { AccountRoutes } from "./routes/account"
import { BillingSettingsRoutes } from "./routes/settings/billing"
import { WalletSettingsRoutes } from "./routes/settings/wallet"
import { Startup } from "../util/startup"

// @ts-ignore This global is needed to prevent ai-sdk from logging warnings to stdout https://github.com/vercel/ai/blob/2dc67e0ef538307f21368db32d5a12345d98831b/packages/ai/src/logger/log-warnings.ts#L85
globalThis.AI_SDK_LOG_WARNINGS = false

const WorkerStatusInfo = z
  .object({
    newer: z.boolean(),
    roles: z.array(
      z.object({
        role: z.enum(["deep", "fast"]),
        entries: z.array(
          z.object({
            label: z.string(),
            route: z.enum(["chatgpt", "subscription", "byok", "managed", "local", "custom"]),
            price: z.object({ input: z.number(), output: z.number() }).optional(),
            usage: z.object({ usedPercent: z.number(), windowMinutes: z.number(), resetAt: z.number() }).optional(),
            cooling: z.object({ until: z.number(), reason: z.string() }).optional(),
            skipped: z.string().optional(),
            next: z.boolean(),
          }),
        ),
      }),
    ),
    grants: z
      .object({ defaultUsd: z.string().optional(), floorUsd: z.string().optional(), model: z.string() })
      .optional(),
    pools: z
      .object({ usdLeft: z.string(), usdLimit: z.string(), tokensLeft: z.number(), tokensLimit: z.number() })
      .optional(),
    walletCapLeft: z.string().optional(),
    walletBalance: z.string().optional(),
    routes: z
      .array(
        z.object({
          providerID: z.string(),
          modelID: z.string(),
          route: z.enum(["chatgpt", "subscription", "byok", "managed", "local", "custom"]),
        }),
      )
      .optional(),
  })
  .meta({ ref: "WorkerStatus" })

export namespace Server {
  const log = Log.create({ service: "server" })

  /** Upper bound on events buffered per SSE client before the oldest are dropped. */
  const EVENT_QUEUE_LIMIT = 2000

  type QueuedEvent = { type: string; properties?: unknown }

  /** Part id of a streamed `message.part.updated` event, used to coalesce a full queue. */
  function partID(event: QueuedEvent) {
    if (event.type !== "message.part.updated") return
    const part = (event.properties as { part?: { id?: unknown } } | undefined)?.part
    return typeof part?.id === "string" ? part.id : undefined
  }

  let _url: URL | undefined
  let _corsWhitelist: string[] = []
  let _server: Bun.Server<unknown> | undefined
  let credentialLifecycleReady = false
  let credentialLifecycleBaseline: Promise<void> | undefined
  let openapiDocument: ReturnType<typeof generateSpecs> | undefined

  function startCredentialLifecycle() {
    if (credentialLifecycleReady) return
    credentialLifecycleReady = true
    // Which runtimes a revision reaches is decided by its reason; see
    // CredentialRevocation for why an expired synced overlay must not dispose
    // every project instance.
    CredentialLifecycle.onRevoke(CredentialTeardown.apply)
    credentialLifecycleBaseline = CredentialLifecycle.ensureFresh().then(() => {
      CredentialLifecycle.watch()
    })
  }

  // Per-process secret marking trusted in-process calls (Server.internalFetch).
  // Generated fresh each run, kept in memory, never sent to any client — a
  // network request cannot reproduce it.
  const INTERNAL_HEADER = "x-openscience-internal"
  const INTERNAL_NONCE = crypto.randomUUID()

  export function url(): URL {
    return _url ?? new URL("http://localhost:4096")
  }

  export function requestIP(req: Request): string | undefined {
    return _server?.requestIP(req)?.address
  }

  const app = new Hono({ getPath: routePath })
  export const App: () => Hono = lazy(
    () =>
      // TODO: Break server.ts into smaller route files to fix type inference
      app
        // These two capability URLs serve only the publisher-reviewed snapshot. The workspace keeps its usual authority rules.
        .get("/shared/reviews/:token", (c) => SessionReview.page(c.req.param("token"), mountPath(c.env)))
        .post("/shared/reviews/:token/comments", (c) =>
          SessionReview.comment(c.req.param("token"), c.req.raw, mountPath(c.env)),
        )
        .get("/shared/results/:token", (c) => ResultShare.view(c.req.param("token"), undefined, mountPath(c.env)))
        .get("/shared/results/:token/figures/:index", (c) =>
          ResultShare.view(c.req.param("token"), c.req.param("index")),
        )
        .post("/integrations/slack/research", (c) => SlackResearch.receive(c.req.raw))
        .use(async (_c, next) => {
          // Reconcile a durable credential revision before any request can
          // initialize project state. Running revokers from inside that state
          // initializer would otherwise wait on the very state being built.
          await credentialLifecycleBaseline
          return next()
        })
        // 404/410 and friends are cacheable by default (RFC 7231 §6.1), and a
        // JSON body with no Cache-Control is fair game for heuristic caching
        // too. A browser that cached one stale-project 410 for /provider then
        // answered every later request from its own cache — the server saw no
        // traffic at all while the app stayed broken across restarts and
        // reloads. Applied to JSON only, so the SPA's hashed assets keep their
        // caching.
        .use(async (c, next) => {
          await next()
          if (!c.res.headers.get("content-type")?.includes("application/json")) return
          c.res.headers.set("cache-control", "no-store")
        })
        .onError((err, c) => {
          if (err instanceof ResearchLedger.Conflict) return c.json({ error: err.message }, 409)
          if (err instanceof ResultShare.Invalid) return c.json({ error: err.message }, 400)
          if (err instanceof SessionReview.Invalid) return c.json({ error: err.message }, 400)
          if (err instanceof McpRemoteUrl.Refused) return c.json({ error: err.message }, 400)
          log.error("failed", {
            error: err,
          })
          if (err instanceof NamedError) {
            let status: ContentfulStatusCode
            if (err instanceof Storage.NotFoundError) status = 404
            else if (err instanceof Provider.ModelNotFoundError) status = 400
            else if (err.name === "SessionFilesystemDeniedError") status = 403
            else if (
              err.name === "SessionFilesystemInvalidPathError" ||
              err.name === "ForeignSessionEmptyError" ||
              err.name === "PermissionInvalidReplyError"
            )
              status = 400
            else if (
              err.name === "SessionDirectoryMismatchError" ||
              err.name === "SessionDirectoryImmutableError" ||
              err.name === "SessionWorkspaceMismatchError" ||
              err.name === "SessionRunPathsRequiredError"
            )
              status = 409
            else if (err.name === "ProjectUnknownError" || err.name === "ForeignSessionNotFoundError") status = 404
            else if (err.name === "ProjectStaleError") status = 410
            else if (err.name === "ProjectMismatchError") status = 409
            else if (err.name === "ProjectDirectoryError") status = 400
            else if (err.name === "ProjectTrustDeniedError") status = 403
            else if (err.name === "ProjectTrustRootMismatchError") status = 409
            else if (err.name === "ExecutionAuthorityDeniedError") status = 403
            else if (err.name.startsWith("Worktree")) status = 400
            else status = 500
            return c.json(err.toObject(), { status })
          }
          if (err instanceof HTTPException) return err.getResponse()
          const message = err instanceof Error && err.stack ? err.stack : err.toString()
          return c.json(new NamedError.Unknown({ message }).toObject(), {
            status: 500,
          })
        })
        .use(async (c, next) => {
          // In-process callers (Server.internalFetch) carry a per-process nonce
          // and are never network-reachable — trust them outright. Compare in
          // constant time so the nonce (which bypasses the host/origin guards)
          // can't be recovered byte-by-byte via a timing side channel.
          const internal = c.req.header(INTERNAL_HEADER)
          if (internal !== undefined && timingSafeEqual(internal, INTERNAL_NONCE)) return next()

          // 1. DNS-rebinding defense: only loopback Host values are accepted.
          const host = c.req.header("host") ?? new URL(c.req.url).host
          if (!isAllowedHost(host)) {
            return c.json({ error: "Forbidden host" }, 403)
          }

          // 2. Cross-origin defense (covers WebSocket upgrades, which CORS does
          //    not). A foreign Origin — or a cross-site fetch that omits Origin
          //    (e.g. a no-cors GET) — is rejected. See isCrossOrigin.
          if (isCrossOrigin(c.req.header("origin"), c.req.header("sec-fetch-site"), _corsWhitelist)) {
            return c.json({ error: "Forbidden origin" }, 403)
          }

          // 3. Optional defense-in-depth for reverse-proxied and co-located
          //    deployments. Health remains available to liveness probes and
          //    real CORS preflights proceed to the CORS middleware; the actual
          //    request must still authenticate.
          const health = c.req.path === "/global/health"
          const preflight = isCorsPreflight(
            c.req.method,
            c.req.header("origin"),
            c.req.header("access-control-request-method"),
          )
          if (
            !health &&
            !preflight &&
            !(
              c.req.path === "/settings/updates/dispose" &&
              desktopUpdateShutdownAuthorized(
                c.req.header("authorization"),
                process.env.OPENSCIENCE_DESKTOP_UPDATE_TOKEN,
              )
            ) &&
            !(
              c.req.method === "POST" &&
              c.req.path === "/desktop/visual/notes" &&
              bearerMatches(c.req.header("authorization"), process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN)
            ) &&
            !isDeploymentAuthorized(process.env["OPENSCIENCE_AUTH_TOKEN"], c.req.header("authorization"))
          ) {
            c.header("WWW-Authenticate", 'Bearer realm="openscience"')
            return c.json({ error: "Unauthorized" }, 401)
          }
          return next()
        })
        .use(async (c, next) => {
          const skipLogging = c.req.path === "/log"
          const started = Date.now()
          if (!skipLogging) {
            log.debug("request", {
              method: c.req.method,
              path: c.req.path,
            })
          }
          await next()
          if (!skipLogging) {
            log.debug("request", {
              method: c.req.method,
              path: c.req.path,
              status: "completed",
              duration: Date.now() - started,
            })
          }
        })
        .use(
          cors({
            // Reuse the same allow-list the request guard enforces, so CORS
            // response headers and the cross-origin gate never drift apart.
            origin(input) {
              if (!input) return
              return isAllowedOrigin(input, _corsWhitelist) ? input : undefined
            },
          }),
        )
        // A live data-root switch publishes an intent, drains these request
        // markers, swaps the stable root, then releases waiting requests onto
        // the new destination. Keep the switch endpoint itself outside its own
        // barrier and avoid pinning long-lived streams/websocket upgrades.
        .use(async (c, next) => {
          const switching = c.req.path === "/settings/storage/location"
          const streaming =
            c.req.path === "/event" ||
            c.req.path === "/log" ||
            c.req.path === "/runtime/events" ||
            c.req.header("upgrade") === "websocket"
          // Health reads nothing under the data root. Keeping it out of the
          // barrier spares it the per-request marker (fsync and rename, slow
          // under Windows Defender) and any relocation wait, so a live server
          // never looks unreachable to the workspace's health check (#1042).
          const health = c.req.path === "/global/health"
          if (switching || streaming || health) return next()
          await DataRootBarrier.during(Global.Path.data, next, 120_000)
        })
        .route("/global", GlobalRoutes())
        .route("/account", AccountRoutes())
        // Settings panels backed by global (project-independent) stores, so
        // mounted before the Instance.provide wrapper below (no directory).
        .route("/settings/credentials", CredentialsRoutes())
        .route("/settings/storage", StorageRoutes())
        .route("/settings/compute", ComputeSettingsRoutes())
        .route("/settings/preferences", SettingsPreferencesRoutes())
        .route("/settings/usage-logging", UsageLoggingRoutes())
        .route("/settings/usage", UsageSettingsRoutes())
        .route("/settings/local", LocalModelsRoutes())
        .route("/settings/sandbox", SandboxSettingsRoutes())
        .route("/settings/updates", UpdatesSettingsRoutes())
        .route("/desktop/visual", DesktopVisualRoutes())
        .route("/settings/cli", CliSettingsRoutes())
        .route("/settings/scientific-tools", ScientificToolsSettingsRoutes())
        .route("/settings/billing", BillingSettingsRoutes())
        .route("/settings/wallet", WalletSettingsRoutes())
        .route("/settings/search", SearchSettingsRoutes())
        .route("/settings/browser", BrowserSettingsRoutes())
        .route(
          "/auth",
          ProviderConnectionRoutes(() => Provider.invalidate()),
        )
        .route(
          "/auth",
          OnboardingAuthRoutes({
            readCredential: (providerID) => Auth.get(providerID),
            saveCredential: (providerID, auth) => Auth.set(providerID, auth),
            removeCredential: (providerID) => Auth.remove(providerID),
            verifyKey: (providerID, key) => KeyCheck.verify({ providerID, key, config: () => Config.getGlobal() }),
            readBillingMode: async () => (await Config.getGlobal()).billing?.llm ?? null,
            selectByok: async () => {
              await Config.updateGlobal({ billing: { llm: "byok" } }, { preserveInstances: true })
            },
            restoreBillingMode: async (mode) => {
              await Config.updateGlobal({ billing: { llm: mode } }, { preserveInstances: true })
            },
            // Defer this call because Provider imports Server for local fetches;
            // the route module itself intentionally has no Provider dependency.
            invalidate: () => Provider.invalidate(),
            serialize: (action) => CredentialLifecycle.serialized(action),
          }),
        )
        .put(
          "/auth/:providerID",
          describeRoute({
            summary: "Set auth credentials",
            description: "Set authentication credentials",
            operationId: "auth.set",
            responses: {
              200: {
                description: "Successfully set authentication credentials",
                content: {
                  "application/json": {
                    schema: resolver(z.boolean()),
                  },
                },
              },
              ...errors(400),
            },
          }),
          validator(
            "param",
            z.object({
              providerID: z.string(),
            }),
          ),
          validator("json", Auth.Info),
          async (c) => {
            const providerID = c.req.valid("param").providerID
            const info = c.req.valid("json")
            await Auth.set(providerID, info)
            // Don't depend on the client remembering to call global.sync —
            // stale provider state would keep serving the old credential.
            // Auth.set writes the auth file directly, so invalidate the provider
            // memo before the SPA re-reads the catalog.
            Provider.invalidate()
            return c.json(true)
          },
        )
        .delete(
          "/auth/:providerID",
          describeRoute({
            summary: "Remove auth credentials",
            description: "Remove authentication credentials",
            operationId: "auth.remove",
            responses: {
              200: {
                description: "Successfully removed authentication credentials",
                content: {
                  "application/json": {
                    schema: resolver(z.boolean()),
                  },
                },
              },
              ...errors(400),
            },
          }),
          validator(
            "param",
            z.object({
              providerID: z.string(),
            }),
          ),
          async (c) => {
            const providerID = c.req.valid("param").providerID
            await Auth.remove(providerID)
            Provider.invalidate()
            return c.json(true)
          },
        )
        // Folder picker discovery remains filesystem-global; path validation
        // resolves project capabilities inside the route when one is supplied.
        .route("/api/resolve-folder", FolderResolveRoutes())
        // Repository tab (status/commit/push/remote) — shells out to git.
        .route("/api/repo", RepoRoutes())
        // Global library discovery must not bootstrap/register the server cwd.
        .route("/project", ProjectListRoutes())
        .use(async (c, next) => {
          const selected = await projectSelection(c)
          if (selected.selector) await Project.assertDirectory(selected.selector)
          const directory = selected.directory ?? process.cwd()
          return Instance.provide({
            directory,
            projectID: selected.project?.id,
            init: InstanceBootstrap,
            async fn() {
              if (selected.project && Instance.project.id !== selected.project.id) {
                throw new Project.MismatchError({
                  projectID: selected.project.id,
                  directory: Instance.directory,
                })
              }
              return next()
            },
          })
        })
        .get(
          "/doc",
          openAPIRouteHandler(app, {
            documentation: {
              info: {
                title: "openscience",
                version: "0.0.3",
                description: "openscience api",
              },
              openapi: "3.1.1",
            },
          }),
        )
        .use(validator("query", z.object({ directory: z.string().optional() })))
        .route("/project", ProjectRoutes())
        .route("/pty", PtyRoutes())
        .route("/config", ConfigRoutes())
        .route("/experimental", ExperimentalRoutes())
        .route("/session", SessionRoutes())
        .route("/research", ResearchTaskRoutes())
        .route("/runtime", RuntimeRoutes())
        .route("/search", SearchRoutes())
        .route("/permission", PermissionRoutes())
        .route("/question", QuestionRoutes())
        .route("/experiments", ExperimentsRoutes())
        .route("/provider", ProviderRoutes())
        .route("/", FileRoutes())
        .route("/kernels", KernelRoutes())
        .route("/notebook", NotebookRoutes())
        .route("/provenance", ProvenanceRoutes())
        .route("/mcp", McpRoutes())
        .route("/settings/skills", SettingsSkillsRoutes())
        .route("/settings/network", NetworkSettingsRoutes())
        .get(
          "/worker/status",
          describeRoute({
            summary: "Get worker status",
            description:
              "Which model each worker role would use now, its price or subscription usage, the default grant, the pools, the Wallet cap and what is cooling.",
            operationId: "worker.status",
            responses: {
              200: {
                description: "Worker status",
                content: {
                  "application/json": {
                    schema: resolver(WorkerStatusInfo),
                  },
                },
              },
            },
          }),
          async (c) => {
            return c.json(await WorkerStatus.read({ routes: true }))
          },
        )
        .post(
          "/instance/dispose",
          describeRoute({
            summary: "Dispose instance",
            description: "Clean up and dispose the current OpenScience instance, releasing all resources.",
            operationId: "instance.dispose",
            responses: {
              200: {
                description: "Instance disposed",
                content: {
                  "application/json": {
                    schema: resolver(z.boolean()),
                  },
                },
              },
            },
          }),
          async (c) => {
            await Instance.dispose()
            return c.json(true)
          },
        )
        .get(
          "/path",
          describeRoute({
            summary: "Get paths",
            description:
              "Retrieve the current working directory and related path information for the OpenScience instance.",
            operationId: "path.get",
            responses: {
              200: {
                description: "Path",
                content: {
                  "application/json": {
                    schema: resolver(
                      z
                        .object({
                          home: z.string(),
                          state: z.string(),
                          config: z.string(),
                          worktree: z.string(),
                          directory: z.string(),
                        })
                        .meta({
                          ref: "Path",
                        }),
                    ),
                  },
                },
              },
            },
          }),
          async (c) => {
            return c.json({
              home: Global.Path.home,
              state: Global.Path.state,
              config: Global.Path.config,
              worktree: Instance.worktree,
              directory: Instance.directory,
            })
          },
        )
        .get(
          "/vcs",
          describeRoute({
            summary: "Get VCS info",
            description:
              "Retrieve version control system (VCS) information for the current project, such as git branch.",
            operationId: "vcs.get",
            responses: {
              200: {
                description: "VCS info",
                content: {
                  "application/json": {
                    schema: resolver(Vcs.Info),
                  },
                },
              },
            },
          }),
          async (c) => {
            const branch = await Vcs.branch()
            return c.json({
              branch,
            })
          },
        )
        .get(
          "/command",
          describeRoute({
            summary: "List commands",
            description: "Get a list of all available commands in the OpenScience system.",
            operationId: "command.list",
            responses: {
              200: {
                description: "List of commands",
                content: {
                  "application/json": {
                    schema: resolver(Command.Info.array()),
                  },
                },
              },
            },
          }),
          async (c) => {
            const commands = await Command.list()
            return c.json(commands)
          },
        )
        .post(
          "/log",
          describeRoute({
            summary: "Write log",
            description: "Write a log entry to the server logs with specified level and metadata.",
            operationId: "app.log",
            responses: {
              200: {
                description: "Log entry written successfully",
                content: {
                  "application/json": {
                    schema: resolver(z.boolean()),
                  },
                },
              },
              ...errors(400),
            },
          }),
          validator(
            "json",
            z.object({
              service: z.string().meta({ description: "Service name for the log entry" }),
              level: z.enum(["debug", "info", "error", "warn"]).meta({ description: "Log level" }),
              message: z.string().meta({ description: "Log message" }),
              extra: z
                .record(z.string(), z.any())
                .optional()
                .meta({ description: "Additional metadata for the log entry" }),
            }),
          ),
          async (c) => {
            const { service, level, message, extra } = c.req.valid("json")
            // The workspace reports the moment it became usable; that closes
            // the startup timing line instead of adding a second entry.
            if (service === "startup" && message === "interactive") {
              Startup.interactive(extra)
              return c.json(true)
            }
            const logger = Log.create({ service })

            switch (level) {
              case "debug":
                logger.debug(message, extra)
                break
              case "info":
                logger.info(message, extra)
                break
              case "error":
                logger.error(message, extra)
                break
              case "warn":
                logger.warn(message, extra)
                break
            }

            return c.json(true)
          },
        )
        .get(
          "/agent",
          describeRoute({
            summary: "List agents",
            description: "Get a list of all available AI agents in the OpenScience system.",
            operationId: "app.agents",
            responses: {
              200: {
                description: "List of agents",
                content: {
                  "application/json": {
                    schema: resolver(Agent.Info.array()),
                  },
                },
              },
            },
          }),
          async (c) => {
            const modes = await Agent.list()
            return c.json(modes)
          },
        )
        .get(
          "/skill",
          describeRoute({
            summary: "List skills",
            description: "Get a list of all available skills in the OpenScience system.",
            operationId: "app.skills",
            responses: {
              200: {
                description: "List of skills",
                content: {
                  "application/json": {
                    schema: resolver(Skill.CatalogEntry.array()),
                  },
                },
              },
            },
          }),
          async (c) => {
            const config = await Config.get()
            const skills = await Skill.catalog(PermissionNext.fromConfig(config.permission ?? {}))
            return c.json(skills.library)
          },
        )
        .get(
          "/skill/:name/content",
          describeRoute({
            summary: "Read a skill's instructions",
            description: "The SKILL.md text and location of one skill, for clients without filesystem access.",
            operationId: "app.skill.content",
            responses: {
              200: {
                description: "Skill content",
                content: {
                  "application/json": {
                    schema: resolver(z.object({ name: z.string(), location: z.string(), content: z.string() })),
                  },
                },
              },
              ...errors(404),
            },
          }),
          validator("param", z.object({ name: z.string() })),
          async (c) => {
            const result = await Skill.content(c.req.valid("param").name)
            if (!result) return c.json({ error: "Skill not found" }, 404)
            return c.json(result)
          },
        )
        .put(
          "/skill/:name",
          describeRoute({
            summary: "Write user skill",
            description: "Create or update a local user-authored skill.",
            operationId: "app.skill.write",
            responses: {
              200: {
                description: "Saved skill",
                content: {
                  "application/json": {
                    schema: resolver(Skill.Info),
                  },
                },
              },
            },
          }),
          validator("param", z.object({ name: z.string() })),
          validator("json", z.object({ content: z.string() })),
          async (c) => {
            const name = c.req.valid("param").name
            const content = c.req.valid("json").content
            return c.json(await Skill.writeUser({ name, content }))
          },
        )
        .delete(
          "/skill/:name",
          describeRoute({
            summary: "Delete user skill",
            description: "Delete a local user-authored skill.",
            operationId: "app.skill.delete",
            responses: {
              200: {
                description: "Deleted",
                content: {
                  "application/json": {
                    schema: resolver(z.boolean()),
                  },
                },
              },
            },
          }),
          validator("param", z.object({ name: z.string() })),
          async (c) => {
            return c.json(await Skill.deleteUser(c.req.valid("param").name))
          },
        )
        .get(
          "/lsp",
          describeRoute({
            summary: "Get LSP status",
            description: "Get LSP server status",
            operationId: "lsp.status",
            responses: {
              200: {
                description: "LSP server status",
                content: {
                  "application/json": {
                    schema: resolver(LSP.Status.array()),
                  },
                },
              },
            },
          }),
          async (c) => {
            return c.json(await LSP.status())
          },
        )
        .get(
          "/formatter",
          describeRoute({
            summary: "Get formatter status",
            description: "Get formatter status",
            operationId: "formatter.status",
            responses: {
              200: {
                description: "Formatter status",
                content: {
                  "application/json": {
                    schema: resolver(Format.Status.array()),
                  },
                },
              },
            },
          }),
          async (c) => {
            return c.json(await Format.status())
          },
        )
        .get(
          "/event",
          describeRoute({
            summary: "Subscribe to events",
            description: "Get events",
            operationId: "event.subscribe",
            responses: {
              200: {
                description: "Event stream",
                content: {
                  "text/event-stream": {
                    schema: resolver(BusEvent.payloads()),
                  },
                },
              },
            },
          }),
          async (c) => {
            log.info("event connected")
            // A UI is in use: keep the managed gateway connection warm.
            ManagedH2.activity()
            return streamSSE(c, async (stream) => {
              stream.writeSSE({
                data: JSON.stringify({
                  type: "server.connected",
                  properties: {},
                }),
              })

              // Send heartbeat every 30s to prevent WKWebView timeout (60s default)
              const heartbeat = setInterval(() => {
                stream.writeSSE({
                  data: JSON.stringify({
                    type: "server.heartbeat",
                    properties: {},
                  }),
                })
              }, 30000)

              // The subscriber never awaits the socket. Events land in a
              // bounded per-connection queue drained by one writer loop, so a
              // stalled browser tab cannot backpressure `Bus.publish` callers.
              const queue: QueuedEvent[] = []
              const done = Promise.withResolvers<void>()
              const state = { closed: false, draining: false, overflowed: false }
              const cleanup = () => {
                if (state.closed) return
                state.closed = true
                clearInterval(heartbeat)
                unsub()
                done.resolve()
              }
              const drain = async () => {
                if (state.draining) return
                state.draining = true
                try {
                  for (;;) {
                    const event = state.closed ? undefined : queue.shift()
                    if (!event) break
                    await stream.writeSSE({
                      data: JSON.stringify(event),
                    })
                    // One resync frame covers the losses since the client last
                    // re-hydrated, so the next overflow has to raise its own.
                    if (event.type === "server.connected") state.overflowed = false
                    if (event.type !== Bus.InstanceDisposed.type) continue
                    cleanup()
                    stream.close()
                  }
                } catch (error) {
                  log.debug("event write failed", { error })
                  cleanup()
                } finally {
                  state.draining = false
                }
              }
              const unsub = Bus.subscribeAll((event: QueuedEvent) => {
                if (state.closed) return
                if (queue.length >= EVENT_QUEUE_LIMIT) {
                  const part = partID(event)
                  // Replace the newest queued update for the part, never an
                  // older one, so the client still receives states in order.
                  const index = part === undefined ? -1 : queue.findLastIndex((item) => partID(item) === part)
                  if (index >= 0) {
                    queue[index] = event
                    return
                  }
                  // Drop a queued part update before anything else: the
                  // client reconciles whole parts, whereas a dropped status,
                  // finish, permission or question leaves it stale for good.
                  const oldestPart = queue.findIndex((item) => partID(item) !== undefined)
                  const victim =
                    oldestPart >= 0 ? oldestPart : queue.findIndex((item) => item.type !== "server.connected")
                  queue.splice(victim >= 0 ? victim : 0, 1)
                  if (!state.overflowed) {
                    state.overflowed = true
                    log.warn("event queue overflow; dropping oldest events", { limit: EVENT_QUEUE_LIMIT })
                    // Whatever was lost, the client re-hydrates on this frame
                    // exactly as it does after a reconnect.
                    queue.unshift({ type: "server.connected", properties: {} } as QueuedEvent)
                  }
                }
                queue.push(event)
                void drain()
              })

              stream.onAbort(() => {
                cleanup()
                log.info("event disconnected")
              })
              await done.promise
            })
          },
        )
        .all("/*", async (c) => {
          // Unmatched /api/* must 404 — never SPA-fallback (the SPA would
          // try to JSON.parse `<!doctype`) and never proxy upstream.
          if (c.req.path.startsWith("/api/")) {
            return c.json({ error: "not_found", detail: "API route not found", path: c.req.path }, 404)
          }

          if (wantsJson(c.req.header("accept") ?? null, c.req.header("content-type") ?? null)) {
            log.warn("unmatched API-shaped request", { method: c.req.method, path: c.req.path })
            return c.json({ error: "not_found", path: c.req.path }, 404)
          }

          const local = await serveWebAsset(c)
          if (local) {
            local.headers.set("Content-Security-Policy", webAssetContentSecurityPolicy(c.req.path))
            return local
          }
          return c.notFound()
        }) as unknown as Hono,
  )

  /**
   * Build a fetch function for in-process callers. Requests carry the
   * per-process nonce header so the request guard trusts them without a
   * network Host/Origin (they are never network-reachable).
   */
  export function internalFetch(): typeof globalThis.fetch {
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set(INTERNAL_HEADER, INTERNAL_NONCE)
      return App().fetch(request)
    }) as typeof globalThis.fetch
  }

  export async function openapi() {
    if (!openapiDocument) {
      // hono-openapi resolves nested route schemas in place. Generate the
      // static application contract once so later callers retain components.
      openapiDocument = generateSpecs(App() as Hono, {
        documentation: {
          info: {
            title: "openscience",
            version: "1.0.0",
            description: "openscience api",
          },
          openapi: "3.1.1",
        },
      }).catch((error) => {
        openapiDocument = undefined
        throw error
      })
    }
    return openapiDocument
  }

  export function listen(opts: { port: number; cors?: string[]; basePath?: string }) {
    const basePath = normalizeBasePath(opts.basePath)
    startCredentialLifecycle()
    _corsWhitelist = opts.cors ?? []

    const args = {
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: mountedFetch(App(), basePath),
      websocket: websocket,
    } as const
    const tryServe = (port: number) => {
      try {
        return Bun.serve({ ...args, port })
      } catch {
        return undefined
      }
    }
    // Keep browser storage on a stable origin when 4096 is occupied by a dev,
    // eval, or stale API process. Random ports remain the final fallback only.
    const server = opts.port === 0 ? (tryServe(4096) ?? tryServe(4097) ?? tryServe(0)) : tryServe(opts.port)
    if (!server) throw new Error(`Failed to start server on port ${opts.port}`)

    _url = new URL(basePath || "/", server.url)
    _server = server
    Startup.listening()
    ResearchWorker.start()
    SlackResearch.start()

    return server
  }
}
