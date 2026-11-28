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
  ])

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

  export const Reply = z.enum(["once", "session", "project", "always", "reject"])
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

  const state = Instance.state(
    async () => {
      const project = await Storage.read<Standing[]>(projectKey()).catch(() => [] as Standing[])
      const global = await Storage.read<Standing[]>(GLOBAL_KEY).catch(() => [] as Standing[])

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
        standing: { project, global },
        // "Allow for this conversation" grants, keyed by sessionID. In-memory on
        // purpose: the scope ends with the conversation.
        session: {} as Record<string, Ruleset>,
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
   *  then conversation grants. Later entries win in evaluate(). */
  function approvals(s: State, sessionID: string): Ruleset {
    return merge(asRules(s.standing.global), asRules(s.standing.project), s.session[sessionID] ?? [])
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
      ...durable("project", s.standing.project),
      ...durable("global", s.standing.global),
    ]
  }

  async function persist(s: State) {
    await Storage.write(projectKey(), s.standing.project)
    await Storage.write(GLOBAL_KEY, s.standing.global)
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
    const granted = approvals(s, request.sessionID)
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
    const evaluated = (request.patterns ?? []).map((pattern) => {
      const base = evaluate(request.permission, pattern, rules)
      const rule = {
        ...base,
        action: mode
          ? modeAction({
              mode,
              permission: request.permission,
              configured: evaluate(request.permission, pattern, policy).action,
              granted: evaluate(request.permission, pattern, approved).action,
              metadata: request.metadata,
            })
          : base.action,
      }
      log.debug("evaluated", { permission: request.permission, pattern, action: rule })
      return rule
    })
    signal?.throwIfAborted()
    const denied = evaluated.find((rule) => rule.action === "deny")
    if (denied)
      throw new DeniedError(
        ruleset.filter((r) => Wildcard.match(request.permission, r.permission)),
        { permission: request.permission, patterns: request.patterns },
      )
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
        const abort = () => {
          const pending = s.pending[id]
          if (!pending) return
          delete s.pending[id]
          pending.cleanup()
          reject(signal?.reason ?? new DOMException("Permission request cancelled", "AbortError"))
          Bus.publish(Event.Cancelled, { sessionID: info.sessionID, requestID: id }).catch((error) =>
            log.error("failed to publish permission cancellation", { id, error }),
          )
        }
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
      if (pending.mode === "ask") continue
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
                spendFilter(pending.info.permission, approvals(s, pending.info.sessionID)),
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
    for (const [id, pending] of Object.entries(s.pending)) {
      if (pending.mode === input.mode) continue
      const permission = pending.info.permission
      const configured = await input.ruleset(pending.info)
      if (!configured || s.pending[id] !== pending) continue
      const granted = approvals(s, pending.info.sessionID)
      const policy = REMOTE_PLAN.has(permission)
        ? configured.filter((rule) => rule.action !== "allow")
        : spendFilter(permission, configured)
      const approved = spendFilter(permission, granted)
      const actions = pending.info.patterns.map((pattern) =>
        modeAction({
          mode: input.mode,
          permission,
          configured: evaluate(permission, pattern, policy).action,
          granted: evaluate(permission, pattern, approved).action,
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

  export const reply = fn(
    z.object({
      requestID: Identifier.schema("permission"),
      sessionID: Identifier.schema("session").optional(),
      reply: Reply,
      message: z.string().optional(),
    }),
    async (input) => {
      const s = await state()
      const existing = s.pending[input.requestID]
      if (!existing || (input.sessionID !== undefined && existing.info.sessionID !== input.sessionID)) return false
      delete s.pending[input.requestID]
      existing.cleanup()
      await existing.trace
      await SessionTraceStore.approvalReplied({
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })
      Bus.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })
      if (input.reply === "reject") {
        existing.reject(input.message ? new CorrectedError(input.message) : new RejectedError())
        // Reject all other pending permissions for this session
        const sessionID = existing.info.sessionID
        for (const [id, pending] of Object.entries(s.pending)) {
          if (pending.info.sessionID === sessionID && s.pending[id] === pending) {
            delete s.pending[id]
            pending.cleanup()
            await pending.trace
            await SessionTraceStore.approvalReplied({
              sessionID: pending.info.sessionID,
              requestID: pending.info.id,
              reply: "reject",
            })
            Bus.publish(Event.Replied, {
              sessionID: pending.info.sessionID,
              requestID: pending.info.id,
              reply: "reject",
            })
            pending.reject(new RejectedError())
          }
        }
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
      if (input.reply === "session") {
        if (existing.info.permission !== "external_directory") {
          const rules = existing.info.always.map((pattern) => ({
            permission: existing.info.permission,
            pattern,
            action: "allow" as const,
          }))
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
      // "project" persists for this project; "always" persists machine-wide.
      const scope: StandingScope = input.reply === "always" ? "global" : "project"
      // A machine-wide network approval lands in the Network allow-list so the
      // settings panel shows exactly what was granted — no shadow store.
      const network = input.reply === "always" ? NetworkMetadata.safeParse(existing.info.metadata) : undefined
      if (existing.info.permission === "network" && network?.success) {
        await Network.allow(network.data.network.host).catch((error) => {
          existing.reject(error)
          throw error
        })
      } else if (existing.info.permission !== "external_directory") {
        for (const pattern of existing.info.always) {
          const entry: Standing = {
            id: Identifier.ascending("permission"),
            permission: existing.info.permission,
            pattern,
            scope,
            created: Date.now(),
          }
          if (scope === "global") s.standing.global.push(entry)
          if (scope === "project") s.standing.project.push(entry)
        }
        await persist(s)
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

  /** Standing approvals for the current project plus the machine-wide ones. */
  export async function standing(): Promise<Standing[]> {
    const s = await state()
    return [...s.standing.global, ...s.standing.project]
  }

  export const revoke = fn(z.object({ id: z.string() }), async (input) => {
    const s = await state()
    const before = s.standing.global.length + s.standing.project.length
    s.standing.global = s.standing.global.filter((entry) => entry.id !== input.id)
    s.standing.project = s.standing.project.filter((entry) => entry.id !== input.id)
    if (s.standing.global.length + s.standing.project.length === before) return false
    await persist(s)
    return true
  })

  export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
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
        `Not allowed here: ${what} is denied by this session's rules. Work within the allowed scope; if the user wants this, they can widen access in Customize → Access.`,
      )
    }
  }

  export async function list() {
    return state().then((x) => Object.values(x.pending).map((x) => x.info))
  }
}
