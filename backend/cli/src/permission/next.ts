import { AsyncResource } from "node:async_hooks"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Config } from "@/config/config"
import { Identifier } from "@/id/id"
import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"
import { fn } from "@synsci/util/fn"
import { Log } from "@/util/log"
import { Wildcard } from "@/util/wildcard"
import os from "os"
import z from "zod"
import { SessionFilesystem } from "@/session/filesystem"
import { KernelRuntime } from "@/science/kernel/registry"
import { Network } from "@/settings/network"
import { SessionTraceStore } from "@/session/trace-store"
import { ProjectTrust } from "@/project/trust"
import { ProjectAccess } from "@/project/access"
import { ShellRisk } from "./shell-risk"
import { NamedError } from "@synsci/util/error"
import { RunPaths } from "@/sandbox/run-paths"
import { BrowserGuard } from "@/browser/guard"
import { BrowserSettings } from "@/settings/browser"
import { Sites } from "@/browser/sites"

export namespace PermissionNext {
  const log = Log.create({ service: "permission" })

  function expand(pattern: string): string {
    if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
    if (pattern === "~") return os.homedir()
    if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
    // Only the exact variable expands. "$HOMEevil" names a different one, and
    // expanding it minted a grant for a path beside the home directory.
    if (pattern === "$HOME") return os.homedir()
    return pattern
  }

  export const Action = z.enum(["allow", "deny", "ask"]).meta({
    ref: "PermissionAction",
  })
  export type Action = z.infer<typeof Action>

  export const Risk = z.enum(["passive", "contained", "risky", "unknown"])
  export type Risk = z.infer<typeof Risk>

  // Questions only the person answers: opening a website, a sensitive browser
  // action, and web fetch after a signed-in read. The access mode and a
  // configured allow never answer them; only a configured deny or the person's
  // own grant does.
  export const PERSON: readonly string[] = ["browser_site", "browser_confirm", "web_egress"]

  // A permission whose request also asks for another one: an approved
  // web_egress answers the network question for its host, so a configured
  // deny on that one refuses this one too.
  const IMPLIES: Record<string, string> = { web_egress: "network" }

  const PASSIVE = new Set([
    "experiments",
    "glob",
    "grep",
    "list",
    "question",
    "read",
    "recall",
    "notebook_runs",
    "skill",
    "todoread",
  ])
  const CONTAINED = new Set([
    "artifact",
    "batch",
    "edit",
    "lsp",
    "plan_enter",
    "plan_exit",
    "planwrite",
    "provenance_record",
    "research_contract",
    // The study record is the agent's own ledger; runs it starts still pass
    // through the compute permissions.
    "study",
    "task",
    "todowrite",
    // Retrieval uses the network broker or connected search providers;
    // the network permission still governs new fetch destinations and redirects.
    "literature",
    "webfetch",
    "websearch",
  ])
  const RISKY = new Set([
    "atlas",
    "atlas_write",
    "codesearch",
    "compute_job",
    "doom_loop",
    "environment_mutation",
    "external_directory",
    "generate_image",
    "mcp",
    "modal",
    "network",
    "provider_compute",
    "remote_compute",
    ...PERSON,
  ])

  /** Every kind of permission a tool asks for. */
  export const KINDS: readonly string[] = [
    ...new Set([...PASSIVE, ...CONTAINED, ...RISKY, "bash", "browser", "drive_source", "github_source", "visual"]),
  ]

  const ShellMetadata = z.object({
    shell: z.object({
      command: z.string().min(1),
    }),
  })

  export function risk(permission: string, metadata?: Record<string, unknown>): Risk {
    if (PASSIVE.has(permission)) return "passive"
    if (permission === "bash") {
      const parsed = ShellMetadata.safeParse(metadata)
      if (!parsed.success) return "unknown"
      return ShellRisk.classify(parsed.data.shell.command).level
    }
    if (CONTAINED.has(permission)) return "contained"
    if (RISKY.has(permission)) return "risky"
    return "unknown"
  }

  /**
   * Apply the project action mode after configured policy and durable grants.
   * A deny always wins. Ask always ignores every prior allow for actions that
   * can change state. Ask risky accepts an explicit user grant for a risky
   * boundary, but a config/session allow cannot silently weaken the mode.
   * Risky or ambiguous shell commands are an unbypassable Ask-risky floor;
   * standing approvals cannot turn a future destructive command into an
   * automatic action. Full access retains its explicit no-prompt shell
   * behavior, while unknown permission kinds remain fail-closed.
   */
  export function modeAction(input: {
    mode: ProjectAccess.Mode
    permission: string
    configured: Action
    granted: Action
    metadata?: Record<string, unknown>
  }): Action {
    if (input.configured === "deny") return "deny"
    if (PERSON.includes(input.permission)) return input.granted === "allow" ? "allow" : "ask"
    const level = risk(input.permission, input.metadata)
    if (input.mode === "full" && input.permission === "bash") return input.configured
    // Full access already runs `pip install` through the shell without a
    // card; the same change through the kernel asking on every plan was a
    // prompt, not a boundary. Paid compute and hosted requests keep theirs.
    if (input.mode === "full" && input.permission === "environment_mutation") return "allow"
    if (level === "unknown") return "ask"
    if (input.mode === "ask" && level !== "passive") return "ask"
    if (input.mode === "approve" && input.permission === "bash" && level === "risky") return "ask"
    if (input.mode === "approve" && level === "risky") {
      return input.granted === "allow" ? "allow" : "ask"
    }
    if (input.configured === "ask" && input.granted === "allow") return "allow"
    return input.configured
  }

  /** One pattern's action under the mode, configured policy and grants. A
   * kind that implies another (web_egress → network) is refused by a
   * configured deny of the implied one, and a grant answers it silently only
   * where the implied question would be answered silently too: under Ask a
   * new host asks on every call, and the egress card is that call's question. */
  function decide(input: {
    mode: ProjectAccess.Mode
    permission: string
    pattern: string
    policy: Ruleset
    approved: Ruleset
    metadata?: Record<string, unknown>
  }): Action {
    const implied = IMPLIES[input.permission]
    const configured = (permission: string) => evaluate(permission, input.pattern, input.policy).action
    const granted = (permission: string) => evaluate(permission, input.pattern, input.approved).action
    const action = modeAction({
      mode: input.mode,
      permission: input.permission,
      configured: implied && configured(implied) === "deny" ? "deny" : configured(input.permission),
      granted: granted(input.permission),
      metadata: input.metadata,
    })
    if (action !== "allow" || !implied) return action
    const answered = modeAction({
      mode: input.mode,
      permission: implied,
      configured: configured(implied),
      granted: granted(implied),
    })
    return answered === "allow" ? "allow" : "ask"
  }

  export const Rule = z
    .object({
      permission: z.string(),
      pattern: z.string(),
      action: Action,
    })
    .meta({
      ref: "PermissionRule",
    })
  export type Rule = z.infer<typeof Rule>

  export const Ruleset = Rule.array().meta({
    ref: "PermissionRuleset",
  })
  export type Ruleset = z.infer<typeof Ruleset>

  export function fromConfig(permission: Config.Permission) {
    const ruleset: Ruleset = []
    for (const [key, value] of Object.entries(permission)) {
      if (typeof value === "string") {
        ruleset.push({
          permission: key,
          action: value,
          pattern: "*",
        })
        continue
      }
      ruleset.push(
        ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
      )
    }
    return ruleset
  }

  export function merge(...rulesets: Ruleset[]): Ruleset {
    return rulesets.flat()
  }

  export const Request = z
    .object({
      id: Identifier.schema("permission"),
      sessionID: Identifier.schema("session"),
      permission: z.string(),
      patterns: z.string().array(),
      metadata: z.record(z.string(), z.any()),
      always: z.string().array(),
      tool: z
        .object({
          messageID: z.string(),
          callID: z.string(),
        })
        .optional(),
    })
    .meta({
      ref: "PermissionRequest",
    })

  export type Request = z.infer<typeof Request>

  // "turn" approves until the person's next message; "block" refuses a site
  // permanently (browser_site only).
  export const Reply = z.enum(["once", "turn", "session", "project", "always", "block", "reject"])
  export type Reply = z.infer<typeof Reply>

  // A standing approval the user granted from a permission card. "project"
  // entries persist for every session of one project; "global" entries persist
  // machine-wide. Both survive restarts and are revocable from settings.
  export const StandingScope = z.enum(["project", "global"]).meta({ ref: "PermissionStandingScope" })
  export type StandingScope = z.infer<typeof StandingScope>

  export const Standing = z
    .object({
      id: z.string(),
      permission: z.string(),
      pattern: z.string(),
      scope: StandingScope,
      created: z.number(),
    })
    .meta({ ref: "PermissionStanding" })
  export type Standing = z.infer<typeof Standing>

  export const Event = {
    Asked: BusEvent.define("permission.asked", Request),
    Cancelled: BusEvent.define(
      "permission.cancelled",
      z.object({
        sessionID: z.string(),
        requestID: z.string(),
      }),
    ),
    Replied: BusEvent.define(
      "permission.replied",
      z.object({
        sessionID: z.string(),
        requestID: z.string(),
        reply: Reply,
      }),
    ),
  }

  const GLOBAL_KEY = ["permission-standing", "global"]
  const projectKey = () => ["permission-standing", Instance.project.id]

  // One copy for all open projects: a permission that is removed in one must
  // not stay active in another.
  const lists = new Map<string, Standing[]>()
  const standingIn = (scope: StandingScope) =>
    lists.get((scope === "global" ? GLOBAL_KEY : projectKey()).join("/")) ?? []

  async function changeStanding(scope: StandingScope, change: (entries: Standing[]) => Standing[]) {
    const key = scope === "global" ? GLOBAL_KEY : projectKey()
    lists.set(key.join("/"), await Storage.upsert<Standing[]>(key, (current) => change(current ?? [])))
  }

  /** Read the stored lists again: another running OpenScience can change them. */
  async function refreshStanding() {
    for (const key of [projectKey(), GLOBAL_KEY]) {
      lists.set(key.join("/"), await Storage.read<Standing[]>(key).catch(() => [] as Standing[]))
    }
  }

  const state = Instance.state(
    async () => {
      await refreshStanding()

      const pending: Record<
        string,
        {
          info: Request
          mode?: ProjectAccess.Mode
          resolve: () => void
          reject: (error: unknown) => void
          trace: Promise<void>
          cleanup: () => void
        }
      > = {}

      return {
        pending,
        // "Allow for this conversation" grants, keyed by sessionID. In-memory on
        // purpose: the scope ends with the conversation.
        session: {} as Record<string, Ruleset>,
        // "Allow this turn" grants: one entry per session, for the turn named
        // by the requests' metadata.browser.turn. A new turn replaces it.
        turn: {} as Record<string, { turn: string; rules: Ruleset }>,
      }
    },
    async (current) => {
      const traces: Promise<void>[] = []
      for (const [id, pending] of Object.entries(current.pending)) {
        delete current.pending[id]
        pending.cleanup()
        traces.push(pending.trace)
        pending.reject(new InstanceDisposedError())
      }
      await Promise.allSettled(traces)
    },
  )

  type State = Awaited<ReturnType<typeof state>>

  function asRules(entries: Standing[]): Ruleset {
    return entries.map((entry) => ({ permission: entry.permission, pattern: entry.pattern, action: "allow" as const }))
  }

  /** Every approval rule that applies to one session: global, then project,
   *  then conversation grants, then this turn's. Later entries win in evaluate(). */
  function approvals(s: State, sessionID: string, turn?: string): Ruleset {
    const current = s.turn[sessionID]
    return merge(
      asRules(standingIn("global")),
      asRules(standingIn("project")),
      s.session[sessionID] ?? [],
      turn !== undefined && current?.turn === turn ? current.rules : [],
    )
  }

  const BrowserMetadata = z.object({
    browser: z.object({
      url: z.string(),
      origin: z.string(),
      host: z.string(),
      turn: z.string(),
      subdomains: z.string().optional(),
      /** An http site whose https failed: the card says the connection is insecure. */
      insecure: z.boolean().optional(),
    }),
  })

  function browser(request: Pick<Request, "metadata">) {
    const parsed = BrowserMetadata.safeParse(request.metadata)
    return parsed.success ? parsed.data.browser : undefined
  }

  function turnOf(request: Pick<Request, "metadata">) {
    return browser(request)?.turn
  }

  /** The rule patterns a reply pattern grants. A site's "*.<offer>" entry
   * keeps the request's scheme and port, so approving the subdomains of an
   * https site never approves them over http, and it covers the offered
   * domain's own origin too, as the browser's list does. */
  function rulePatterns(request: Pick<Request, "permission" | "metadata">, pattern: string) {
    const site = request.permission === "browser_site" ? browser(request) : undefined
    if (!site || !pattern.startsWith("*.")) return [pattern]
    const origin = new URL(site.origin)
    return [`${origin.protocol}//${pattern}${origin.port ? `:${origin.port}` : ""}`, offerOrigin(site, pattern)]
  }

  /** The origin "and its subdomains" is stored under in the browser's list:
   * the offered domain on the request's scheme and port. */
  function offerOrigin(site: { origin: string }, pattern: string) {
    const origin = new URL(site.origin)
    origin.hostname = pattern.slice(2)
    return origin.origin
  }

  // Paid actions and permanent environment mutations never inherit an allow
  // through wildcard matching. Compute and package changes may reuse only an
  // explicit approval for the exact immutable plan digest, or for one study's
  // runs (a bounded envelope the person approved by budget, runs and GPU
  // class); broad configured allows remain unable to authorize either boundary.
  const REMOTE_PLAN = new Set(["modal", "remote_compute"])
  const EXACT_PLAN = new Set([...REMOTE_PLAN, "environment_mutation"])
  const SPEND = ["atlas", "websearch", ...EXACT_PLAN]
  const PLAN_DIGEST = /^[a-f0-9]{64}$/
  const STUDY_SCOPE = /^study:stu_[A-Za-z0-9]+$/
  // A time-bounded allowance for Modal jobs ("allowance:<minutes>"): the
  // compute tool asks under it only while the dispatched timeouts fit.
  const ALLOWANCE = /^allowance:\d+$/

  function spendFilter(permission: string, rules: Ruleset): Ruleset {
    if (!SPEND.includes(permission)) return rules
    if (EXACT_PLAN.has(permission)) {
      return rules.filter(
        (rule) =>
          rule.action !== "allow" ||
          PLAN_DIGEST.test(rule.pattern) ||
          (REMOTE_PLAN.has(permission) && STUDY_SCOPE.test(rule.pattern)) ||
          (permission === "modal" && ALLOWANCE.test(rule.pattern)),
      )
    }
    return rules.filter((rule) => rule.action !== "allow" || rule.permission === permission)
  }

  /** The time-bounded compute allowances that apply to one session: the
   * conversation's own grants and the durable ones, with when each durable
   * grant was made so its use can be metered from that point. */
  export async function allowances(sessionID: string, permission: "modal") {
    const s = await state()
    const durable = (scope: "project" | "global", entries: Standing[]) =>
      entries
        .filter((entry) => entry.permission === permission && ALLOWANCE.test(entry.pattern))
        .map((entry) => ({ pattern: entry.pattern, scope, created: entry.created }))
    return [
      ...(s.session[sessionID] ?? [])
        .filter((rule) => rule.permission === permission && rule.action === "allow" && ALLOWANCE.test(rule.pattern))
        .map((rule) => ({ pattern: rule.pattern, scope: "session" as const, created: undefined })),
      ...durable("project", standingIn("project")),
      ...durable("global", standingIn("global")),
    ]
  }

  const FilesystemMetadata = z.object({
    filesystem: z.object({
      path: z.string(),
      access: SessionFilesystem.Access,
    }),
  })

  const NetworkMetadata = z.object({
    network: z.object({
      host: z.string(),
    }),
  })

  async function materialize(request: Omit<Request, "id"> | Request, scope: SessionFilesystem.Scope) {
    if (request.permission !== "external_directory") return
    const parsed = FilesystemMetadata.safeParse(request.metadata)
    if (!parsed.success) return
    await SessionFilesystem.grant({
      sessionID: request.sessionID,
      path: parsed.data.filesystem.path,
      access: parsed.data.filesystem.access,
      scope,
      source: "permission",
    })
    await KernelRuntime.releaseSession(request.sessionID)
  }

  async function filesystem(request: Omit<Request, "id"> | Request) {
    if (request.permission !== "external_directory") return false
    const parsed = FilesystemMetadata.safeParse(request.metadata)
    if (!parsed.success) return false
    return SessionFilesystem.allows({
      sessionID: request.sessionID,
      path: parsed.data.filesystem.path,
      access: parsed.data.filesystem.access,
    }).catch((error) => {
      if (SessionFilesystem.DeniedError.isInstance(error)) return false
      if (SessionFilesystem.InvalidPathError.isInstance(error)) return false
      throw error
    })
  }

  const Ask = Request.partial({ id: true }).extend({
    ruleset: Ruleset,
    mode: ProjectAccess.Mode.optional(),
  })

  // The cancellation signal belongs to the running host, never the wire schema.
  export const ask = Object.assign(
    (input: z.infer<typeof Ask>, signal?: AbortSignal) => request(Ask.parse(input), signal),
    { schema: Ask, force: request },
  )

  async function request(input: z.infer<typeof Ask>, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const s = await state()
    const { ruleset, mode, ...request } = input
    // A site question is decided, answered and settled by its metadata.
    if (request.permission === "browser_site" && !browser(request)) {
      throw new Error("A browser_site request needs its browser metadata (url, origin, host, turn)")
    }
    const filesystemRequest =
      request.permission === "external_directory" ? FilesystemMetadata.safeParse(request.metadata) : undefined
    if (
      filesystemRequest?.success &&
      filesystemRequest.data.filesystem.access === "write" &&
      (await SessionFilesystem.restrictsWrite({
        sessionID: request.sessionID,
        path: filesystemRequest.data.filesystem.path,
      }))
    ) {
      throw new SessionFilesystem.DeniedError({
        sessionID: request.sessionID,
        path: filesystemRequest.data.filesystem.path,
        access: "write",
      })
    }
    // Configured agent/tool policy is not a user approval. In an untrusted
    // clone it may never silently turn an external path request into a grant;
    // explicit standing approvals and already-materialized filesystem grants
    // remain separate, auditable user decisions.
    const configured =
      request.permission === "external_directory" && !(await ProjectTrust.allowed(Instance.project))
        ? ruleset.filter((rule) => !(rule.action === "allow" && Wildcard.match(request.permission, rule.permission)))
        : ruleset
    const check = () => {
      const granted = approvals(s, request.sessionID, turnOf(request))
      const policy = REMOTE_PLAN.has(request.permission)
        ? configured.filter((rule) => rule.action !== "allow")
        : spendFilter(request.permission, configured)
      const rules = REMOTE_PLAN.has(request.permission)
        ? merge(
            configured.filter((rule) => rule.action !== "allow"),
            spendFilter(request.permission, granted),
          )
        : spendFilter(request.permission, merge(configured, granted))
      const approved = spendFilter(request.permission, granted)
      return (request.patterns ?? []).map((pattern) => {
        const base = evaluate(request.permission, pattern, rules)
        const rule = {
          ...base,
          action:
            mode || PERSON.includes(request.permission)
              ? decide({
                  mode: mode ?? "full",
                  permission: request.permission,
                  pattern,
                  policy,
                  approved,
                  metadata: request.metadata,
                })
              : base.action,
        }
        log.debug("evaluated", { permission: request.permission, pattern, action: rule })
        return rule
      })
    }
    const first = check()
    // A saved approval may be gone by now, so read the lists again before one allows this.
    const saved = standingIn("global").length + standingIn("project").length > 0
    const reread = saved && first.every((rule) => rule.action === "allow")
    if (reread) await refreshStanding()
    const evaluated = reread ? check() : first
    signal?.throwIfAborted()
    const denied = evaluated.find((rule) => rule.action === "deny")
    if (denied)
      throw new DeniedError(
        ruleset.filter((r) => Wildcard.match(request.permission, r.permission)),
        { permission: request.permission, patterns: request.patterns },
      )
    // The person's list of hosts for commands is the answer already.
    if (request.permission === "network" && request.metadata.network?.listed === true) return
    if (mode !== "ask" && request.permission === "external_directory" && (await filesystem(request))) return
    signal?.throwIfAborted()
    if (evaluated.some((rule) => rule.action === "ask")) {
      const id = input.id ?? Identifier.ascending("permission")
      const info: Request = {
        id,
        ...request,
      }
      const trace = SessionTraceStore.approvalAsked(info)
      return new Promise<void>((resolve, reject) => {
        // Bound to this context: a timed-out signal (AbortSignal.timeout) runs its
        // listeners outside it, where the withdrawal could not be published and the
        // app would keep a dead card live, hiding the next one behind it.
        const abort = AsyncResource.bind(() => {
          const pending = s.pending[id]
          if (!pending) return
          delete s.pending[id]
          pending.cleanup()
          reject(signal?.reason ?? new DOMException("Permission request cancelled", "AbortError"))
          Bus.publish(Event.Cancelled, { sessionID: info.sessionID, requestID: id }).catch((error) =>
            log.error("failed to publish permission cancellation", { id, error }),
          )
        })
        s.pending[id] = {
          info,
          mode,
          resolve,
          reject,
          trace,
          cleanup: () => signal?.removeEventListener("abort", abort),
        }
        signal?.addEventListener("abort", abort, { once: true })
        // The pending request must outlive a failed broadcast: the client
        // can still discover it through the list endpoint and reply.
        Bus.publish(Event.Asked, info).catch((error) =>
          log.error("failed to publish permission request", { id, error }),
        )
      })
    }
    await materialize(request, "session")
  }

  /** Resolve any other pending request the newly granted approvals now cover. */
  async function settle(s: State, reply: Reply) {
    for (const [id, pending] of Object.entries(s.pending)) {
      // Each confirmation is its own decision.
      if (pending.info.permission === "browser_confirm") continue
      // Under Ask, a kind that implies another asks on every call (see decide()).
      if (pending.mode === "ask" && (!PERSON.includes(pending.info.permission) || IMPLIES[pending.info.permission])) {
        continue
      }
      if (
        pending.mode === "approve" &&
        pending.info.permission === "bash" &&
        risk(pending.info.permission, pending.info.metadata) !== "contained"
      ) {
        continue
      }
      const ok =
        (await filesystem(pending.info)) ||
        (pending.info.patterns.length > 0 &&
          pending.info.patterns.every(
            (pattern) =>
              evaluate(
                pending.info.permission,
                pattern,
                spendFilter(pending.info.permission, approvals(s, pending.info.sessionID, turnOf(pending.info))),
              ).action === "allow",
          ))
      // filesystem() yields: another reply or cancellation may already own it.
      if (!ok || s.pending[id] !== pending) continue
      delete s.pending[id]
      pending.cleanup()
      await pending.trace
      await SessionTraceStore.approvalReplied({
        sessionID: pending.info.sessionID,
        requestID: pending.info.id,
        reply,
      })
      Bus.publish(Event.Replied, {
        sessionID: pending.info.sessionID,
        requestID: pending.info.id,
        reply,
      })
      pending.resolve()
    }
  }

  /** Hold this project's pending requests to a stricter action mode, so that an
   * answer to one of them does not settle another that the mode asks by itself. */
  export async function narrow(mode: ProjectAccess.Mode) {
    for (const pending of Object.values((await state()).pending)) pending.mode &&= mode
  }

  /**
   * Re-evaluate this project's pending requests under a widened action mode.
   * A card raised under Ask risky otherwise stays on screen after the user
   * switches to Full access, which reads as "it still asks". The caller
   * supplies the freshly rebuilt ruleset for each request's agent; explicit
   * denies and unknown permission kinds keep asking exactly as a new request
   * would.
   */
  export async function reconsider(input: {
    mode: ProjectAccess.Mode
    ruleset: (request: Request) => Promise<Ruleset | undefined>
  }) {
    const s = await state()
    await refreshStanding()
    for (const [id, pending] of Object.entries(s.pending)) {
      if (pending.mode === input.mode) continue
      const permission = pending.info.permission
      const configured = await input.ruleset(pending.info)
      if (!configured || s.pending[id] !== pending) continue
      const granted = approvals(s, pending.info.sessionID, turnOf(pending.info))
      const policy = REMOTE_PLAN.has(permission)
        ? configured.filter((rule) => rule.action !== "allow")
        : spendFilter(permission, configured)
      const approved = spendFilter(permission, granted)
      const actions = pending.info.patterns.map((pattern) =>
        decide({
          mode: input.mode,
          permission,
          pattern,
          policy,
          approved,
          metadata: pending.info.metadata,
        }),
      )
      if (!actions.length || actions.some((action) => action !== "allow")) {
        pending.mode = input.mode
        continue
      }
      delete s.pending[id]
      pending.cleanup()
      await materialize(pending.info, "session").catch((error) => {
        pending.reject(error)
        throw error
      })
      await pending.trace
      await SessionTraceStore.approvalReplied({ sessionID: pending.info.sessionID, requestID: id, reply: "once" })
      Bus.publish(Event.Replied, { sessionID: pending.info.sessionID, requestID: id, reply: "once" })
      pending.resolve()
    }
  }

  function sameHost(a: string, b: string) {
    const name = (host: string) => {
      const lower = host.toLowerCase()
      return lower.endsWith(".") ? lower.slice(0, -1) : lower
    }
    return name(a) === name(b)
  }

  /** Answer the conversation's other site questions that a permanent answer
   * (Always allow, Block) has just decided. */
  async function settleSites(
    s: State,
    sessionID: string,
    reply: "always" | "block",
    covered: (site: z.infer<typeof BrowserMetadata>["browser"]) => boolean,
  ) {
    for (const [id, pending] of Object.entries(s.pending)) {
      if (pending.info.sessionID !== sessionID || pending.info.permission !== "browser_site") continue
      const site = browser(pending.info)
      if (!site || !covered(site)) continue
      delete s.pending[id]
      pending.cleanup()
      await answered(pending, reply)
      if (reply === "block") pending.reject(new BlockedError())
      else pending.resolve()
    }
  }

  /** Why a reply cannot answer its request; nothing is decided. */
  function invalid(request: Request, reply: Reply, patterns: string[] | undefined): string | undefined {
    if (reply === "block" && request.permission !== "browser_site") return "Block answers only a site question"
    if (request.permission === "browser_confirm" && reply !== "once" && reply !== "reject") {
      return "A confirmation is answered once: allow or deny"
    }
    // What the web egress card offers: its answer also approves the network
    // question, so it never outlives the conversation.
    if (request.permission === "web_egress" && reply !== "once" && reply !== "session" && reply !== "reject") {
      return "Web egress is allowed once or for this conversation"
    }
    if (request.permission === "browser_site") {
      const site = browser(request)
      if (!site) return "A site question needs its browser metadata"
      if (reply === "project") return "A site is approved for a turn, the conversation or always"
      // "And its subdomains" only ever names the offer the site may have.
      const offer = patterns?.find((pattern) => pattern.startsWith("*."))
      if (offer && (offer !== `*.${site.subdomains}` || Sites.subdomainOffer(site.host) !== site.subdomains)) {
        return "The subdomain pattern is not the one this site may be offered"
      }
    }
    if (reply === "turn" && turnOf(request) === undefined) return "This request has no turn to approve"
    if (patterns && (patterns.length === 0 || patterns.some((pattern) => !request.always.includes(pattern)))) {
      return "Reply patterns must be a non-empty subset of the request's always patterns"
    }
  }

  /** Why this reply cannot answer that pending request, checked before a
   * caller records anything; undefined when it can (or nothing is pending). */
  export async function replyProblem(input: {
    requestID: string
    reply: Reply
    patterns?: string[]
  }): Promise<string | undefined> {
    const existing = (await state()).pending[input.requestID]
    if (!existing) return undefined
    return invalid(existing.info, input.reply, input.patterns)
  }

  async function answered(existing: State["pending"][string], reply: Reply) {
    await existing.trace
    await SessionTraceStore.approvalReplied({
      sessionID: existing.info.sessionID,
      requestID: existing.info.id,
      reply,
    })
    Bus.publish(Event.Replied, {
      sessionID: existing.info.sessionID,
      requestID: existing.info.id,
      reply,
    })
  }

  export const reply = fn(
    z.object({
      requestID: Identifier.schema("permission"),
      sessionID: Identifier.schema("session").optional(),
      reply: Reply,
      // The person's note to the agent, capped like the reply routes.
      message: z.string().max(2000).optional(),
      /** What a standing reply grants: a subset of the request's `always`.
       * Default: all of it, except a site question, where it is the exact
       * origin (its "and its subdomains" entry is the person's explicit extra). */
      patterns: z.string().array().optional(),
    }),
    async (input) => {
      const s = await state()
      const existing = s.pending[input.requestID]
      if (!existing || (input.sessionID !== undefined && existing.info.sessionID !== input.sessionID)) return false
      const reason = invalid(existing.info, input.reply, input.patterns)
      if (reason) throw new InvalidReplyError({ requestID: input.requestID, reply: input.reply, message: reason })
      delete s.pending[input.requestID]
      existing.cleanup()
      await answered(existing, input.reply)
      const permission = existing.info.permission
      if (input.reply === "reject" && PERSON.includes(permission)) {
        // Declining a site, a confirmation or web egress is an answer the
        // agent works with: the call fails with the refusal copy, the turn
        // goes on, and the conversation's other questions stay open.
        existing.reject(new RefusedError(input.message))
        // A refused egress host stays refused for the rest of the
        // conversation, without asking.
        const egress = permission === "web_egress" ? NetworkMetadata.safeParse(existing.info.metadata) : undefined
        if (egress?.success) {
          const host = egress.data.network.host
          await BrowserGuard.refuse(existing.info.sessionID, host).catch((error) =>
            log.error("failed to record a refused host", { error }),
          )
          // The conversation's other open egress questions for that host have
          // the same answer.
          const root = await BrowserGuard.root(existing.info.sessionID)
          for (const [id, pending] of Object.entries(s.pending)) {
            if (pending.info.permission !== "web_egress") continue
            const other = NetworkMetadata.safeParse(pending.info.metadata)
            if (!other.success || !sameHost(other.data.network.host, host)) continue
            if ((await BrowserGuard.root(pending.info.sessionID)) !== root || s.pending[id] !== pending) continue
            delete s.pending[id]
            pending.cleanup()
            await answered(pending, "reject")
            pending.reject(new RefusedError())
          }
        }
        return true
      }
      if (input.reply === "reject") {
        existing.reject(input.message ? new CorrectedError(input.message) : new RejectedError())
        // Reject all other pending permissions for this session
        const sessionID = existing.info.sessionID
        for (const [id, pending] of Object.entries(s.pending)) {
          if (pending.info.sessionID === sessionID && s.pending[id] === pending) {
            delete s.pending[id]
            pending.cleanup()
            await answered(pending, "reject")
            pending.reject(new RejectedError())
          }
        }
        return true
      }
      if (input.reply === "block") {
        // invalid() admits block only on a site question.
        const site = browser(existing.info)!
        await Network.block(site.host).catch((error) => {
          existing.reject(error)
          throw error
        })
        existing.reject(new BlockedError())
        const host = new URL(site.origin).hostname
        await settleSites(s, existing.info.sessionID, "block", (other) => new URL(other.origin).hostname === host)
        return true
      }
      if (input.reply === "once") {
        await materialize(existing.info, "once").catch((error) => {
          existing.reject(error)
          throw error
        })
        existing.resolve()
        return true
      }
      const chosen =
        input.patterns ??
        (permission === "browser_site"
          ? existing.info.always.filter((pattern) => !pattern.startsWith("*."))
          : existing.info.always)
      // An approved kind that implies another approves that one for the same
      // patterns (an approved web_egress answers the network question).
      const rules = chosen.flatMap((pattern) =>
        rulePatterns(existing.info, pattern).flatMap((value) =>
          [permission, ...(IMPLIES[permission] ? [IMPLIES[permission]] : [])].map((kind) => ({
            permission: kind,
            pattern: value,
            action: "allow" as const,
          })),
        ),
      )
      if (input.reply === "turn") {
        const turn = turnOf(existing.info)!
        const current = s.turn[existing.info.sessionID]
        s.turn[existing.info.sessionID] = { turn, rules: current?.turn === turn ? merge(current.rules, rules) : rules }
        existing.resolve()
        await settle(s, input.reply)
        return true
      }
      if (input.reply === "session") {
        if (permission !== "external_directory") {
          s.session[existing.info.sessionID] = merge(s.session[existing.info.sessionID] ?? [], rules)
        }
        await materialize(existing.info, "session").catch((error) => {
          existing.reject(error)
          throw error
        })
        existing.resolve()
        await settle(s, input.reply)
        return true
      }
      // "always" on a site lands in the browser's own approved list (Settings >
      // Browser), never in the standing approvals or web fetch's Network list.
      const site = permission === "browser_site" ? browser(existing.info) : undefined
      if (site) {
        const sub = chosen.find((pattern) => pattern.startsWith("*."))
        await (
          sub ? BrowserSettings.allowSite(offerOrigin(site, sub), true) : BrowserSettings.allowSite(site.origin, false)
        ).catch((error) => {
          existing.reject(error)
          throw error
        })
        existing.resolve()
        const lists = sub
          ? { origins: [], domains: [offerOrigin(site, sub)], blocked: [] }
          : { origins: [site.origin], domains: [], blocked: [] }
        await settleSites(
          s,
          existing.info.sessionID,
          "always",
          (other) => Sites.matches(other.origin, lists) === "approved",
        )
        return true
      }
      // "project" persists for this project; "always" persists machine-wide.
      const scope: StandingScope = input.reply === "always" ? "global" : "project"
      // A machine-wide network approval lands in the Network allow-list so the
      // settings panel shows exactly what was granted — no shadow store.
      const network = input.reply === "always" ? NetworkMetadata.safeParse(existing.info.metadata) : undefined
      if (permission === "network" && network?.success) {
        await Network.allow(network.data.network.host).catch((error) => {
          existing.reject(error)
          throw error
        })
      } else if (permission !== "external_directory") {
        const entries = rules.map((rule): Standing => ({
          id: Identifier.ascending("permission"),
          permission: rule.permission,
          pattern: rule.pattern,
          scope,
          created: Date.now(),
        }))
        await changeStanding(scope, (current) => [...current, ...entries])
      }

      // Folder access never crosses projects, whichever scope was chosen: a
      // machine-wide reply still materializes as this project's grant.
      await materialize(existing.info, "project").catch((error) => {
        existing.reject(error)
        throw error
      })
      existing.resolve()
      await settle(s, input.reply)
      return true
    },
  )

  /** The allow patterns this conversation granted for one permission, plus
   * the given turn's when it is the current one. A site's "and its
   * subdomains" grant reads `<scheme>://*.<offer>[:port]`. */
  export async function grants(sessionID: string, permission: string, turn?: string): Promise<string[]> {
    const s = await state()
    const current = s.turn[sessionID]
    return [...(s.session[sessionID] ?? []), ...(turn !== undefined && current?.turn === turn ? current.rules : [])]
      .filter((rule) => rule.permission === permission && rule.action === "allow")
      .map((rule) => rule.pattern)
  }

  /** Grant patterns for the rest of the conversation without a request (a
   * hand-back on the site the agent asked the person to sign in to). */
  export async function grant(sessionID: string, permission: string, patterns: string[]): Promise<void> {
    const s = await state()
    s.session[sessionID] = merge(
      s.session[sessionID] ?? [],
      patterns.map((pattern) => ({ permission, pattern, action: "allow" as const })),
    )
  }

  /** The signal an ask is cancelled by: the tool call's own, joined with the
   * caller's (an answer deadline, an engine that stopped). */
  export function cancellation(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
    const live = signals.filter((signal): signal is AbortSignal => signal !== undefined)
    if (live.length <= 1) return live[0]
    return AbortSignal.any(live)
  }

  /** Standing approvals for the current project plus the machine-wide ones. */
  export async function standing(): Promise<Standing[]> {
    await refreshStanding()
    return [...standingIn("global"), ...standingIn("project")]
  }

  export const revoke = fn(z.object({ id: z.string() }), async (input) => {
    const entry = (await standing()).find((item) => item.id === input.id)
    if (!entry) return false
    await changeStanding(entry.scope, (current) => current.filter((item) => item.id !== input.id))
    return true
  })

  export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
    if (RunPaths.denied(permission)) return { action: "deny", permission, pattern: "*" }
    const merged = merge(...rulesets)
    const match = merged.findLast(
      (rule) => Wildcard.match(permission, rule.permission) && Wildcard.match(pattern, rule.pattern),
    )
    log.debug("evaluate", { permission, pattern, rule: match, rules: merged.length })
    return match ?? { action: "ask", permission, pattern: "*" }
  }

  const EDIT_TOOLS = ["edit", "write", "patch", "apply_patch", "multiedit"]

  export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
    const result = new Set<string>()
    for (const tool of tools) {
      const permission = EDIT_TOOLS.includes(tool) ? "edit" : tool

      if (RunPaths.denied(permission)) result.add(tool)
      const rule = ruleset.findLast((r) => Wildcard.match(permission, r.permission))
      if (!rule) continue
      if (rule.pattern === "*" && rule.action === "deny") result.add(tool)
    }
    return result
  }

  /** User rejected without message - halts execution */
  export class RejectedError extends Error {
    constructor() {
      super(`The user rejected permission to use this specific tool call.`)
    }
  }

  /** User rejected with message - continues with guidance */
  export class CorrectedError extends Error {
    constructor(message: string) {
      super(`The user rejected permission to use this specific tool call with the following feedback: ${message}`)
    }
  }

  /** The person declined a site, a confirmation or web egress. Not a halt:
   * the agent gets the refusal copy and carries on. */
  export class RefusedError extends Error {
    /** The note the person sent with the refusal, if any. */
    readonly note?: string
    constructor(note?: string) {
      super(note ? `${BrowserGuard.Refusal.denied} The person's note: ${note}` : BrowserGuard.Refusal.denied)
      if (note) this.note = note
    }
  }

  /** The person blocked the site: refused now and in every conversation. */
  export class BlockedError extends Error {
    constructor() {
      super(BrowserGuard.Refusal.blocked)
    }
  }

  /** A reply that cannot answer its request (a Block on anything but a site,
   * patterns outside the request's own). The request stays pending. */
  export const InvalidReplyError = NamedError.create(
    "PermissionInvalidReplyError",
    z.object({ requestID: z.string(), reply: z.string(), message: z.string() }),
  )

  /** A genuine server/project shutdown ended an unresolved approval. */
  export class InstanceDisposedError extends Error {
    constructor() {
      super("The permission request ended because the project runtime was closed.")
    }
  }

  /** Auto-rejected by config rule - halts execution. The message names the
   * permission and what was asked for; the rules that denied it stay on the
   * error for callers, not in prose the model has to wade through. */
  export class DeniedError extends Error {
    constructor(
      public readonly ruleset: Ruleset,
      detail?: { permission: string; patterns?: string[] },
    ) {
      const what = detail
        ? `${detail.permission}${detail.patterns?.length ? ` on ${detail.patterns.map((item) => `"${item}"`).join(", ")}` : ""}`
        : "this tool call"
      super(
        `Not allowed here: ${what} is denied by this session's rules. Work within the allowed scope. The user can review tool permissions in Settings → Permissions.`,
      )
    }
  }

  export async function list() {
    return state().then((x) => Object.values(x.pending).map((x) => x.info))
  }
}
