import { Slug } from "@synsci/util/slug"
import path from "path"
import fs from "node:fs/promises"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Decimal } from "decimal.js"
import { SubagentBudget } from "./subagent-budget"
import z from "zod"
import { type ProviderMetadata } from "ai"
import { Identifier } from "../id/id"
import { Installation } from "../installation"

import { Storage } from "../storage/storage"
import { createCoalescer } from "../storage/coalescer"
import { Log } from "../util/log"
import { MessageV2 } from "./message-v2"
import { SessionLoopState } from "./loop-state"
import { Instance } from "../project/instance"
import { SessionPrompt } from "./prompt"
import { fn } from "@synsci/util/fn"
import { Command } from "../command"
import { Snapshot } from "@/snapshot"

import type { Provider } from "@/provider/provider"
import { PermissionNext } from "@/permission/next"
import { Global } from "@/global"
import { KernelRuntime } from "@/science/kernel/registry"
import { Project } from "@/project/project"
import { NamedError } from "@synsci/util/error"
import { SessionFilesystem } from "./filesystem"
import { RunPaths } from "@/sandbox/run-paths"
import { SessionTraceStore } from "./trace-store"
import { SessionCacheKey } from "./cache-key"
import { UsageLogging } from "./usage-logging"
import { SessionResearch } from "./research"
import { AuthoritySignal } from "@/project/authority-signal"
import { FileLease } from "@/util/file-lease"

export namespace Session {
  const log = Log.create({ service: "session" })
  export const Workspace = z.enum(["isolated", "project"])
  export type Workspace = z.infer<typeof Workspace>

  const parentTitlePrefix = "New session - "
  const childTitlePrefix = "Child session - "

  function createDefaultTitle(isChild = false) {
    if (!isChild) return "New session"
    return childTitlePrefix + new Date().toISOString()
  }

  export function isDefaultTitle(title: string) {
    if (title === "New session") return true
    return new RegExp(
      `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
    ).test(title)
  }

  function getForkedTitle(title: string): string {
    const match = title.match(/^(.+) \(fork #(\d+)\)$/)
    if (match) {
      const base = match[1]
      const num = parseInt(match[2], 10)
      return `${base} (fork #${num + 1})`
    }
    return `${title} (fork #1)`
  }

  export const Info = z
    .object({
      id: Identifier.schema("session"),
      slug: z.string(),
      projectID: z.string(),
      directory: z.string(),
      workspace: Workspace.optional().describe(
        "Default tool directory: owned scratch or the existing project directory.",
      ),
      parentID: Identifier.schema("session").optional(),
      /** The session this one was forked from, and the message the copy stops before. */
      forkedFrom: z
        .object({
          sessionID: Identifier.schema("session"),
          messageID: Identifier.schema("message").optional(),
        })
        .optional(),
      /** The key providers use to route and cache this conversation. A fork
       * keeps the key of the conversation it copied, so its first request is
       * served from the cache the original wrote. Absent: the session's id. */
      cacheKey: z.string().optional(),
      /** The session ran with extra sandbox paths. The paths themselves are not
       * stored, so only a run that names them again may continue it. */
      runPaths: z.literal(true).optional(),
      summary: z
        .object({
          additions: z.number(),
          deletions: z.number(),
          files: z.number(),
          diffs: Snapshot.FileDiff.array().optional(),
        })
        .optional(),
      title: z.string(),
      version: z.string(),
      time: z.object({
        created: z.number(),
        updated: z.number(),
        compacting: z.number().optional(),
        archived: z.number().optional(),
        pinned: z.number().optional(),
      }),
      permission: PermissionNext.Ruleset.optional(),
      revert: z
        .object({
          messageID: z.string(),
          partID: z.string().optional(),
          snapshot: z.string().optional(),
          diff: z.string().optional(),
          turns: z.number().int().nonnegative().optional(),
          files: z.string().array().optional(),
        })
        .optional(),
    })
    .meta({
      ref: "Session",
    })
  export type Info = z.output<typeof Info>

  const Deletion = z.object({
    version: z.literal(1),
    info: Info,
    time: z.object({ created: z.number().int().positive() }),
  })
  type Deletion = z.output<typeof Deletion>

  const deletionKey = (projectID: string, sessionID: string) => ["session_delete", projectID, sessionID]
  const deletionLock = (projectID: string, sessionID: string) =>
    path.join(Global.Path.data, "session-delete", `${projectID}.${sessionID}.lock`)
  const creationLock = (projectID: string, sessionID: string) =>
    path.join(Global.Path.data, "session-create", `${projectID}.${sessionID}.lock`)

  async function deleting(projectID: string, sessionID: string) {
    return Storage.read<Deletion>(deletionKey(projectID, sessionID))
      .then((value) => Deletion.parse(value))
      .catch((error) => {
        if (Storage.NotFoundError.isInstance(error)) return undefined
        throw error
      })
  }

  export const DirectoryMismatchError = NamedError.create(
    "SessionDirectoryMismatchError",
    z.object({
      sessionID: Identifier.schema("session"),
      sessionDirectory: z.string(),
      instanceDirectory: z.string(),
    }),
  )

  export const DirectoryImmutableError = NamedError.create(
    "SessionDirectoryImmutableError",
    z.object({
      sessionID: Identifier.schema("session"),
      directory: z.string(),
    }),
  )

  export const WorkspaceMismatchError = NamedError.create(
    "SessionWorkspaceMismatchError",
    z.object({
      sessionID: Identifier.schema("session"),
      workspace: Workspace,
      requested: Workspace,
    }),
  )

  export const RunPathsRequiredError = NamedError.create(
    "SessionRunPathsRequiredError",
    z.object({
      sessionID: Identifier.schema("session"),
      message: z.string(),
    }),
  )

  export const DeletingError = NamedError.create(
    "SessionDeletingError",
    z.object({ sessionID: Identifier.schema("session") }),
  )

  const validated = Instance.state(() => new Set<string>())

  function current(session: Info) {
    return Project.canonicalize(session.directory) === Project.canonicalize(Instance.directory)
  }

  function bind(session: Info) {
    if (!current(session)) {
      throw new DirectoryMismatchError({
        sessionID: session.id,
        sessionDirectory: Project.canonicalize(session.directory),
        instanceDirectory: Project.canonicalize(Instance.directory),
      })
    }
    validated().add(session.id)
    return session
  }

  async function load(id: string) {
    return (await Storage.read<Info>(["session", Instance.project.id, id])) as Info
  }

  async function loadOptional(key: string[]) {
    return Storage.read<Info>(key).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return
      throw error
    })
  }

  export async function assertDirectory(id: string) {
    if (validated().has(id)) return
    bind(await load(id))
  }

  /** The sessions a run with extra sandbox paths started or was told to continue. */
  const claimed = new Set<string>()

  /** Whether a session is in the hands of this run, or needs no such run. */
  export function heldByRun(session: Pick<Info, "id" | "runPaths">) {
    return !session.runPaths || claimed.has(session.id)
  }

  /** Whether this run may act for a session: any may, except that a run with
   * extra sandbox paths is limited to the sessions it claimed. */
  export function withinRun(id: string) {
    return !RunPaths.active() || claimed.has(id)
  }

  /** Refuse to continue a session that had extra sandbox paths unless this run
   * claimed it: having flags is not enough, they may differ from the ones it had.
   * A run with such paths also refuses every other session, which must not work
   * with its extra folders. */
  export function assertRunPaths(session: Info) {
    if (heldByRun(session)) {
      if (withinRun(session.id)) return
      throw new RunPathsRequiredError({
        sessionID: session.id,
        message: `Session ${session.id} is not part of this run, so it cannot use the run's sandbox paths.`,
      })
    }
    throw new RunPathsRequiredError({
      sessionID: session.id,
      message: `Session ${session.id} ran with extra sandbox paths, which are not stored. To continue it, give the flags again: openscience run --session ${session.id} with its --sandbox-read, --sandbox-read-write and --sandbox-hide.`,
    })
  }

  /** The same check by id. An unknown session passes; its caller reports that. */
  export async function assertRunPathsOf(id: string) {
    if (!Identifier.schema("session").safeParse(id).success) return
    const session = await loadOptional(["session", Instance.project.id, id])
    if (session) assertRunPaths(session)
  }

  /** Continue a session under this run's paths: mark it, and the workers it
   * already has. Only the run command calls this, for the session it was given. */
  export async function claimRunPaths(id: string) {
    await update(id, (draft) => void (draft.runPaths = true), { touch: false })
    claimed.add(id)
    for (const child of await children(id)) await claimRunPaths(child.id)
  }

  /** Tests only: what another process would know. */
  export function releaseRunPaths() {
    claimed.clear()
  }

  export const Event = {
    Created: BusEvent.define(
      "session.created",
      z.object({
        info: Info,
      }),
    ),
    Updated: BusEvent.define(
      "session.updated",
      z.object({
        info: Info,
      }),
    ),
    Deleted: BusEvent.define(
      "session.deleted",
      z.object({
        info: Info,
      }),
    ),
    Diff: BusEvent.define(
      "session.diff",
      z.object({
        sessionID: z.string(),
        diff: Snapshot.FileDiff.array(),
      }),
    ),
    Error: BusEvent.define(
      "session.error",
      z.object({
        sessionID: z.string().optional(),
        error: MessageV2.Assistant.shape.error,
      }),
    ),
  }

  export const create = fn(
    z
      .object({
        id: Identifier.schema("session").optional(),
        parentID: Identifier.schema("session").optional(),
        title: z.string().optional(),
        permission: Info.shape.permission,
        workspace: Workspace.optional(),
        workingRoot: SessionFilesystem.WorkingRoot.optional().describe(
          "Pin relative tool paths to a connected read/write folder, or to scratch. Omit for automatic.",
        ),
      })
      .optional(),
    async (input) => {
      return createNext({
        id: input?.id,
        parentID: input?.parentID,
        directory: Instance.directory,
        title: input?.title,
        permission: input?.permission,
        workspace: input?.workspace,
        workingRoot: input?.workingRoot,
      })
    },
  )

  export const fork = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      messageID: Identifier.schema("message").optional(),
    }),
    async (input) => {
      const original = await get(input.sessionID)
      if (!original) throw new Error("session not found")
      const title = getForkedTitle(original.title)
      const session = await createNext({
        directory: Instance.directory,
        title,
        forkedFrom: { sessionID: original.id, ...(input.messageID ? { messageID: input.messageID } : {}) },
        cacheKey: SessionCacheKey.of(original),
      })
      const all = await messages({ sessionID: input.sessionID })
      const end = input.messageID ? all.findIndex((msg) => msg.info.id >= input.messageID!) : -1
      const msgs = end < 0 ? all : all.slice(0, end)
      // Assigned before any copy: a compaction names its summary and its
      // continuation, which come after it.
      const idMap = new Map(msgs.map((msg) => [msg.info.id, Identifier.ascending("message")]))
      const remap = (id: string) => idMap.get(id) ?? id

      for (const msg of msgs) {
        const newID = remap(msg.info.id)

        // Every message id the transcript refers to moves with the copy:
        // the compaction tail anchor, the epoch/transaction ids the loop
        // controller keys its state by, and the parts whose ids derive from
        // them. Copying them verbatim made the fork drop its verbatim tail
        // and re-finalize a compaction that was already settled.
        const info: MessageV2.Info =
          msg.info.role === "assistant"
            ? {
                ...msg.info,
                sessionID: session.id,
                id: newID,
                ...(msg.info.parentID && idMap.has(msg.info.parentID)
                  ? { parentID: idMap.get(msg.info.parentID)! }
                  : {}),
                ...(msg.info.tailStartId ? { tailStartId: remap(msg.info.tailStartId) } : {}),
              }
            : {
                ...msg.info,
                sessionID: session.id,
                id: newID,
                ...(msg.info.internal ? { internal: forkInternal(msg.info.internal, remap) } : {}),
              }
        const cloned = await updateMessage(info)

        const transaction = msg.info.role === "user" ? forkTransaction(msg.info.internal) : undefined
        for (const part of msg.parts) {
          const marker = SessionLoopState.markerTransaction(part)
          const keys = [msg.info.id, transaction, marker].filter((key) => key !== undefined)
          await updatePart({
            ...SessionLoopState.remapMarker(part, remap),
            ...(part.type === "compaction" && part.rootID ? { rootID: remap(part.rootID) } : {}),
            id: forkPartID(part.id, keys, remap),
            messageID: cloned.id,
            sessionID: session.id,
          })
        }
      }
      // The first user message carries the session details as first sent. The
      // fork repeats the parent's, so the provider serves the copied history
      // from the cache the parent wrote; the loop then tells the agent the
      // fork's own details as a change.
      const parentContext = (await SessionTraceStore.read(input.sessionID).catch(() => undefined))?.sessionContext
      const copiedHead = parentContext?.head ? idMap.get(parentContext.head) : undefined
      if (parentContext && copiedHead)
        await SessionTraceStore.recordSessionContext(session.id, { ...parentContext, head: copiedHead })
      return session
    },
  )

  const DERIVED_PART_SLOTS = [
    "breaker",
    "breaker-reset",
    "continuation",
    "finalization",
    "carrier",
    "contract-boundary",
  ]

  function forkTransaction(internal: MessageV2.User["internal"]) {
    return internal && "transaction" in internal ? internal.transaction : undefined
  }

  function forkInternal(
    internal: NonNullable<MessageV2.User["internal"]>,
    remap: (id: string) => string,
  ): NonNullable<MessageV2.User["internal"]> {
    if (internal.type === "prompt") return { ...internal, epoch: remap(internal.epoch) }
    if (internal.type === "continuation") {
      return { ...internal, epoch: remap(internal.epoch), transaction: remap(internal.transaction) }
    }
    return {
      ...internal,
      epoch: remap(internal.epoch),
      transaction: remap(internal.transaction),
      ...(internal.continuationID ? { continuationID: remap(internal.continuationID) } : {}),
      ...(internal.recovery
        ? { recovery: { ...internal.recovery, continuationID: remap(internal.recovery.continuationID) } }
        : {}),
    }
  }

  /** A part whose id was derived from a message id keeps that derivation
   * against the copied id; every other part gets a fresh id. */
  function forkPartID(id: string, keys: string[], remap: (id: string) => string) {
    for (const key of keys) {
      for (const slot of DERIVED_PART_SLOTS) {
        if (SessionLoopState.partID(key, slot) === id) return SessionLoopState.partID(remap(key), slot)
      }
    }
    return Identifier.ascending("part")
  }

  export const touch = fn(Identifier.schema("session"), async (sessionID) => {
    const session = await update(sessionID, (draft) => {
      draft.time.updated = Date.now()
    })
    await Project.touchActivity(session.projectID, session.time.updated).catch((error) =>
      log.warn("project activity update failed", { error }),
    )
  })

  export async function createNext(input: {
    id?: string
    title?: string
    parentID?: string
    directory: string
    permission?: PermissionNext.Ruleset
    workspace?: Workspace
    workingRoot?: SessionFilesystem.WorkingRoot
    forkedFrom?: Info["forkedFrom"]
    cacheKey?: string
  }) {
    const id = Identifier.descending("session", input.id)
    const directory = Project.canonicalize(input.directory)
    // Caller-supplied IDs are an idempotency key. Serialize the full
    // storage-and-filesystem transaction across server processes so a retry
    // cannot observe the session between its record and workspace setup.
    await using lease = input.id ? await FileLease.acquire(creationLock(Instance.project.id, id), 60_000) : undefined
    if (await deleting(Instance.project.id, id)) throw new DeletingError({ sessionID: id })
    const existing = input.id
      ? await load(id).catch((error) => {
          if (Storage.NotFoundError.isInstance(error)) return
          throw error
        })
      : undefined
    if (existing) {
      bind(existing)
      if (input.workspace) {
        const filesystem = await SessionFilesystem.snapshot(id)
        const workspace = filesystem.workspace.mode === "legacy" ? "project" : "isolated"
        if (workspace !== input.workspace) {
          throw new WorkspaceMismatchError({ sessionID: id, workspace, requested: input.workspace })
        }
      }
      return existing
    }
    if (input.parentID) await assertDirectory(input.parentID)
    if (directory !== Project.canonicalize(Instance.directory)) {
      throw new DirectoryMismatchError({
        sessionID: id,
        sessionDirectory: directory,
        instanceDirectory: Project.canonicalize(Instance.directory),
      })
    }
    const source = input.parentID ?? input.forkedFrom?.sessionID
    const origin = source ? await loadOptional(["session", Instance.project.id, source]) : undefined
    const marked = RunPaths.active() || origin?.runPaths
    const result: Info = {
      id,
      slug: Slug.create(),
      version: Installation.VERSION,
      projectID: Instance.project.id,
      directory,
      workspace: input.workspace ?? "isolated",
      parentID: input.parentID,
      forkedFrom: input.forkedFrom,
      cacheKey: input.cacheKey,
      ...(marked ? { runPaths: true as const } : {}),
      title: input.title ?? createDefaultTitle(!!input.parentID),
      permission: input.permission,
      time: {
        created: Date.now(),
        updated: Date.now(),
      },
    }
    await SessionFilesystem.validateProject(directory)
    log.info("created", result)
    await Storage.write(["session", Instance.project.id, result.id], result)
    // No process can hold authority for a session that has not been returned
    // or announced yet. Publishing its initial workspace as a "change" would
    // schedule a redundant revocation that can race the session's first job.
    // Lazy initialization of legacy sessions keeps the default revocation.
    await SessionFilesystem.initialize(result.id, directory, {
      revokeExisting: false,
      workspace: result.workspace,
      workingRoot: input.workingRoot,
    }).catch(async (error) => {
      // Nothing can hold authority for a session nobody was given, so its removal
      // is complete here. Left unsettled, every project opened later replays it.
      await SessionFilesystem.remove(result.id)
        .then((signal) => AuthoritySignal.settle(signal.revision))
        .catch(() => undefined)
      await Storage.remove(["session", Instance.project.id, result.id])
      throw error
    })
    validated().add(result.id)
    // A copy or worker of a session this run may not continue stays refused too.
    if (RunPaths.active() && (!origin?.runPaths || claimed.has(origin.id))) claimed.add(result.id)
    await Project.touchActivity(result.projectID, result.time.created).catch((error) =>
      log.warn("project activity update failed", { error }),
    )
    Bus.publish(Event.Created, {
      info: result,
    })
    Bus.publish(Event.Updated, {
      info: result,
    })
    return result
  }

  export function plan(input: { slug: string; time: { created: number } }) {
    const base = Instance.project.vcs
      ? path.join(Instance.worktree, ".openscience", "plans")
      : path.join(Global.Path.data, "plans")
    return path.join(base, [input.time.created, input.slug].join("-") + ".md")
  }

  export const get = fn(Identifier.schema("session"), async (id) => {
    return bind(await load(id))
  })

  /** Keep a session-scoped write ordered with durable session removal. */
  export async function whilePresent<T>(id: string, operation: () => Promise<T>) {
    await using lease = await FileLease.acquire(deletionLock(Instance.project.id, id), 60_000)
    await get(id)
    return await operation()
  }

  export async function update(id: string, editor: (session: Info) => void, options?: { touch?: boolean }) {
    const project = Instance.project
    const session = await get(id)
    const result = await Storage.update<Info>(["session", project.id, id], (draft) => {
      editor(draft)
      if (draft.directory !== session.directory) {
        throw new DirectoryImmutableError({
          sessionID: id,
          directory: session.directory,
        })
      }
      if (options?.touch !== false) {
        draft.time.updated = Date.now()
      }
    })
    Bus.publish(Event.Updated, {
      info: result,
    })
    return result
  }

  export const diff = fn(Identifier.schema("session"), async (sessionID) => {
    await assertDirectory(sessionID)
    const diffs = await Storage.read<Snapshot.FileDiff[]>(["session_diff", sessionID])
    return diffs ?? []
  })

  export const messages = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      limit: z.number().optional(),
    }),
    async (input) => {
      await assertDirectory(input.sessionID)
      // A reconnecting UI uses this endpoint as the authoritative backfill for
      // SSE events it could not receive. Flush coalesced streaming text and
      // reasoning first so the snapshot cannot lag behind the visible turn.
      await flushPendingParts(input.sessionID)
      const result = [] as MessageV2.WithParts[]
      for await (const msg of MessageV2.stream(input.sessionID)) {
        if (input.limit && result.length >= input.limit) break
        result.push(msg)
      }
      result.reverse()
      return result
    },
  )

  // Session files are independent: read them in bounded parallel windows and
  // yield in directory order.
  const LIST_WINDOW = 32

  export async function* list() {
    const project = Instance.project
    const keys = await Storage.list(["session", project.id])
    for (let i = 0; i < keys.length; i += LIST_WINDOW) {
      const loaded = await Promise.all(keys.slice(i, i + LIST_WINDOW).map((key) => loadOptional(key)))
      for (const session of loaded) {
        if (!session) continue
        if (!current(session)) continue
        yield session
      }
    }
  }

  /** Read a session of this project whatever folder it belongs to. Read-only:
   * it must not mark the session as validated, which is what admits writes. */
  export const peer = fn(Identifier.schema("session"), (id) => load(id))

  export type Peer = Pick<Info, "id" | "title" | "directory"> & Pick<Info["time"], "created" | "updated">

  /** The project's main sessions from every folder, newest update first.
   * Subagent, archived and reverted sessions are left out. */
  export async function peers(input: { limit?: number } = {}): Promise<Peer[]> {
    const projectID = Instance.project.id
    return (await Storage.research()).query((db) =>
      db
        .query<Peer, [string, number]>(
          `SELECT id, json_extract(data,'$.title') AS title, json_extract(data,'$.directory') AS directory,
            json_extract(data,'$.time.created') AS created, json_extract(data,'$.time.updated') AS updated
          FROM session
          WHERE project_id=? AND json_extract(data,'$.parentID') IS NULL
            AND json_extract(data,'$.time.archived') IS NULL AND json_extract(data,'$.revert') IS NULL
          ORDER BY updated DESC, id DESC LIMIT ?`,
        )
        // SQLite reads a negative limit as no limit.
        .all(projectID, input.limit ?? -1),
    )
  }

  /** Sessions of this project holding the same conversation as `id`: forks keep no
   * link to their origin, but they keep the creation time and text of its first message. */
  export async function copies(id: string): Promise<string[]> {
    const projectID = Instance.project.id
    const first = (await Storage.list(["message", id]))[0]?.[2]
    if (!first) return []
    const { info } = await MessageV2.get({ sessionID: id, messageID: first })
    const database = await Storage.research()
    const rows = await database.query((db) =>
      db
        .query<{ id: string; first: string }, [string, string, number]>(
          `SELECT s.id, m.id AS first FROM session s
          JOIN message m ON m.session_id=s.id AND m.id=(SELECT min(id) FROM message WHERE session_id=s.id)
          WHERE s.project_id=? AND s.id<>? AND json_extract(s.data,'$.parentID') IS NULL
            AND json_extract(m.data,'$.time.created')=?`,
        )
        .all(projectID, id, info.time.created),
    )
    const text = async (messageID: string) =>
      (await MessageV2.parts(messageID)).map((part) => (part.type === "text" ? part.text : part.type)).join("\n")
    const expected = rows.length ? await text(first) : ""
    const same = await Promise.all(rows.map(async (row) => ((await text(row.first)) === expected ? [row.id] : [])))
    return same.flat()
  }

  export const children = fn(Identifier.schema("session"), async (parentID) => {
    await assertDirectory(parentID)
    const project = Instance.project
    const result = [] as Session.Info[]
    for (const item of await Storage.list(["session", project.id])) {
      const session = await loadOptional(item)
      if (!session) continue
      if (!current(session)) continue
      if (session.parentID !== parentID) continue
      result.push(session)
    }
    return result
  })

  export const remove = fn(Identifier.schema("session"), async (sessionID) => {
    const project = Instance.project
    await using lease = await FileLease.acquire(deletionLock(project.id, sessionID), 60_000)
    return await lease.during(async () => {
      let pending = await deleting(project.id, sessionID)
      const session = pending?.info ?? (await get(sessionID))
      await SubagentBudget.remove(sessionID)
      if (!current(session)) bind(session)
      try {
        if (!pending) {
          // Children must finish their own tombstone/reaper lifecycle before the
          // parent becomes unroutable.
          for (const child of await children(sessionID)) {
            await remove(child.id)
          }
          pending = {
            version: 1,
            info: session,
            time: { created: Date.now() },
          }
          // Publish the recovery record before any destructive mutation. A
          // failed reaper or killed deleter can therefore retry by session id.
          await Storage.write(deletionKey(project.id, sessionID), pending)
        }
        // Cancellation must be visible before deletion waits for the authority
        // lease held by a booting kernel. Otherwise that boot can become ready,
        // run its first cell, and only then be reaped by filesystem teardown.
        KernelRuntime.cancelSession(sessionID)
        // Remove the routable session record before filesystem authority. A
        // process start that wins the authority lease first is subsequently
        // revoked; one that runs after filesystem removal cannot lazily recreate
        // grants from a still-visible session record. The durable tombstone,
        // unlike the old ordering, still makes cleanup retryable.
        const { SessionReview } = await import("@/collaboration/session-review")
        await SessionReview.remove(project.id, sessionID)
        await Storage.remove(["session", project.id, sessionID])
        validated().delete(sessionID)
        const signal = await SessionFilesystem.remove(sessionID)
        await KernelRuntime.removeSession(project.id, sessionID)
        await Bus.publish(Event.Deleted, {
          info: session,
        })
        await AuthoritySignal.settle(signal.revision)
        // An earlier attempt that failed left the same event unfinished. Its work is
        // now done too; left there, every project opened later would replay it.
        for (
          let earlier = await AuthoritySignal.pending(signal.event);
          earlier !== undefined;
          earlier = await AuthoritySignal.pending(signal.event)
        )
          await AuthoritySignal.settle(earlier)

        // User data is erased only after every runtime reaper acknowledges the
        // deletion. A crash during this phase leaves the tombstone last, so the
        // remaining idempotent removals are retried on startup.
        for (const msg of await Storage.list(["message", sessionID])) {
          for (const part of await Storage.list(["part", msg.at(-1)!])) {
            await Storage.remove(part)
          }
          await Storage.remove(msg)
        }
        await SessionTraceStore.remove(sessionID)
        await SessionResearch.remove(sessionID)
        await Storage.remove(["github_publication", project.id, sessionID])
        await Storage.remove(["browser_reference", project.id, sessionID])
        // Its browser data: the sources it recorded, its handoff file and its
        // local usage traces (queued and acknowledged). A /handoff file the
        // person named is theirs and stays. The telemetry service
        // offers no delete call, so acknowledged uploads stay there.
        const { Provenance } = await import("@/science/provenance/store")
        await Provenance.removeSessionSources(sessionID)
        await fs.rm(path.join(Instance.worktree, ".openscience", "handoffs", `${sessionID}.md`), { force: true })
        const { TraceQueue } = await import("./trace-queue")
        await TraceQueue.removeSession(sessionID, await UsageLogging.telemetrySessionID(sessionID))
        await Storage.remove(["report_review", project.id, sessionID])
        // Records kept for imported Claude Code / Codex conversations.
        await Storage.remove(["foreign_import", project.id, sessionID]).catch(() => undefined)
        for (const key of await Storage.list(["foreign_compaction", project.id, sessionID]).catch(
          () => [] as string[][],
        ))
          await Storage.remove(key).catch(() => undefined)
        await Storage.remove(deletionKey(project.id, sessionID))
      } catch (e) {
        log.error(e)
        throw e
      }
    })
  })

  /** Resume deletions whose durable tombstone outlived a failed/killed
   * deleter. Call only after runtime cleanup subscribers are installed. */
  export async function resumeDeleting() {
    const projectID = Instance.project.id
    for (const key of await Storage.list(["session_delete", projectID])) {
      const sessionID = key.at(-1)
      if (sessionID) await remove(sessionID)
    }
  }

  export const updateMessage = fn(MessageV2.Info, async (msg) => {
    await assertDirectory(msg.sessionID)
    await Storage.write(["message", msg.sessionID, msg.id], msg)
    // Completing real provider work is activity. Replayed historical records
    // keep their original timestamp; internal compaction/title bookkeeping is
    // not a new user edit and must not reorder the project library.
    if (msg.role === "assistant" && !msg.summary && msg.time.completed) {
      await Project.touchActivity(Instance.project.id, msg.time.completed).catch((error) =>
        log.warn("project activity update failed", { error }),
      )
    }
    Bus.publish(MessageV2.Event.Updated, {
      info: msg,
    })
    return msg
  })

  export const removeMessage = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      messageID: Identifier.schema("message"),
    }),
    async (input) => {
      await assertDirectory(input.sessionID)
      await Storage.remove(["message", input.sessionID, input.messageID])
      MessageV2.invalidateLastID(input.sessionID)
      Bus.publish(MessageV2.Event.Removed, {
        sessionID: input.sessionID,
        messageID: input.messageID,
      })
      return input.messageID
    },
  )

  export const removePart = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      messageID: Identifier.schema("message"),
      partID: Identifier.schema("part"),
    }),
    async (input) => {
      await assertDirectory(input.sessionID)
      // A streamed text part may still have a coalesced write queued; left
      // alone it would land after the unlink and bring the part back.
      await partWriter.discard(input.sessionID + "/" + input.messageID + "/" + input.partID)
      await Storage.remove(["part", input.messageID, input.partID])
      Bus.publish(MessageV2.Event.PartRemoved, {
        sessionID: input.sessionID,
        messageID: input.messageID,
        partID: input.partID,
      })
      return input.partID
    },
  )

  const UpdatePartInput = z.union([
    MessageV2.Part,
    z.object({
      part: MessageV2.TextPart,
      delta: z.string(),
    }),
    z.object({
      part: MessageV2.ReasoningPart,
      delta: z.string(),
    }),
  ])

  const partWriter = createCoalescer<MessageV2.Part>(
    (_key, part) => Storage.write(["part", part.messageID, part.id], part),
    250,
  )

  export const updatePart = fn(UpdatePartInput, async (input) => {
    const part = "delta" in input ? input.part : input
    const delta = "delta" in input ? input.delta : undefined
    await assertDirectory(part.sessionID)
    // Publish immediately so the SSE stream is not gated on the disk write.
    Bus.publish(MessageV2.Event.PartUpdated, { part, delta })
    const key = part.sessionID + "/" + part.messageID + "/" + part.id
    partWriter.push(key, part)
    // Only a streaming delta rides the 250ms timer plus the idle flush; whole/synthetic
    // parts (no delta) and the final text/reasoning-end part flush immediately.
    const streaming = delta !== undefined && (part.type === "text" || part.type === "reasoning")
    if (!streaming) {
      await partWriter.flushNow(key)
      await UsageLogging.part(part).catch(() => log.warn("could not persist trace part"))
    }
    return part
  })

  export const flushPendingParts = (sessionID: string) => partWriter.flushWhere((k) => k.startsWith(sessionID + "/"))

  /** Raw serving cost in USD, including the delivered tier. Older gateways
   * need the verified route's fee; current ones report the calculated Wallet
   * amount separately. Provider-key requests keep the raw amount. */
  function reportedCost(metadata: ProviderMetadata | undefined): number | undefined {
    const usage = metadata?.["openrouter"]?.["usage"]
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return
    const cost = usage["cost"]
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return
    return cost
  }

  function walletMetadata(metadata: ProviderMetadata | undefined) {
    const usage = metadata?.["openrouter"]?.["usage"]
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) return
    return z
      .object({
        calculatedWalletCostMicrousd: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        hostingProvider: z.enum(["openrouter", "azure", "openai", "anthropic", "gemini", "xai", "bedrock"]).optional(),
        serviceTier: z.string().max(32).optional(),
      })
      .refine(
        (value) => value.calculatedWalletCostMicrousd === undefined || value.hostingProvider !== undefined,
        "Calculated Wallet cost requires its serving host",
      )
      .parse(usage)
  }

  export function pricing(model: Provider.Model, promptTokens: number, tier?: string) {
    const modeCost = tier ? model.modes?.[tier]?.cost : undefined
    const tierCost = model.cost?.tiers
      ?.filter((tier) => promptTokens > tier.threshold)
      .sort((a, b) => b.threshold - a.threshold)[0]
    const catalogCost = model.cost?.tiers?.length
      ? (tierCost ?? model.cost)
      : model.cost?.experimentalOver200K && promptTokens > 200_000
        ? model.cost.experimentalOver200K
        : model.cost
    const modeTier = modeCost?.tiers
      ?.filter((tier) => promptTokens > tier.threshold)
      .sort((a, b) => b.threshold - a.threshold)[0]
    return modeTier ?? modeCost ?? catalogCost
  }

  export const getUsage = fn(
    z.object({
      model: z.custom<Provider.Model>(),
      tier: z.string().optional(),
      usage: z.custom<UsageLogging.Usage>(),
      metadata: z.custom<ProviderMetadata>().optional(),
      /** Basis points the Wallet adds to a provider-reported cost on a
       * managed route; absent on routes the provider bills directly. */
      fundingFeeBps: z.number().int().min(0).max(9_999).optional(),
    }),
    (input) => {
      const wallet = input.fundingFeeBps !== undefined ? walletMetadata(input.metadata) : undefined
      const delivered = wallet?.serviceTier ?? input.metadata?.["openai"]?.["serviceTier"]
      const tier =
        delivered === "default" || delivered === "standard"
          ? "standard"
          : delivered === "priority" || delivered === "fast"
            ? "fast"
            : input.tier
      const safe = (value: number) => {
        if (!Number.isFinite(value) || value < 0) return 0
        return value
      }
      // The SDK can use NaN for omitted cached usage. Sanitize before
      // subtracting so an unknown cache count cannot erase known input.
      const cacheReadInputTokens = safe(
        input.usage.inputTokenDetails?.cacheReadTokens ?? input.usage.cachedInputTokens ?? 0,
      )
      const observed = UsageLogging.reported(input.usage, input.metadata, input.model.providerID).usage
      const cacheWriteInputTokens = observed.cache_creation_input_tokens ?? 0

      const excludesCachedTokens = !!(input.metadata?.["anthropic"] || input.metadata?.["bedrock"])
      const uncachedInputTokens = excludesCachedTokens
        ? (input.usage.inputTokens ?? 0)
        : (input.usage.inputTokens ?? 0) - cacheReadInputTokens - cacheWriteInputTokens
      // Catalog cache-write pricing is an estimate when the provider omits
      // the counter. An explicitly reported zero must win over that inference.
      const implicitWrite =
        input.model.providerID === "openai" &&
        observed.cache_creation_input_tokens === null &&
        (input.model.cost?.cache?.write ?? 0) > (input.model.cost?.input ?? 0) &&
        /^gpt-(?:5\.[6-9]|[6-9])/.test(input.model.api.id.toLowerCase())
      const adjustedInputTokens = implicitWrite ? 0 : uncachedInputTokens
      const adjustedCacheWriteTokens = implicitWrite ? uncachedInputTokens : cacheWriteInputTokens
      const outputTokens = safe(input.usage.outputTokens ?? 0)
      const reasoningTokens = safe(input.usage.outputTokenDetails?.reasoningTokens ?? input.usage.reasoningTokens ?? 0)
      // TokenUsage treats reasoning as a subset of output. Gemini
      // (candidatesTokenCount beside thoughtsTokenCount) and xAI chat
      // (completion_tokens beside reasoning_tokens) bill it outside
      // `outputTokens`, while OpenAI and xAI Responses count it inside, on the
      // same npm package. Only the provider's own total tells them apart; SDKs
      // that compute a total sum input and output, which never passes. xAI can
      // report cached tokens beside a smaller `inputTokens`, and its total
      // covers both.
      const reportedInput = safe(input.usage.inputTokens ?? 0)
      const prompt = cacheReadInputTokens > reportedInput ? reportedInput + cacheReadInputTokens : reportedInput
      const separate =
        reasoningTokens > 0 && safe(observed.total_tokens ?? 0) >= prompt + outputTokens + reasoningTokens
      const tokens = {
        input: safe(adjustedInputTokens),
        output: separate ? outputTokens + reasoningTokens : outputTokens,
        reasoning: reasoningTokens,
        cache: {
          write: safe(adjustedCacheWriteTokens),
          read: safe(cacheReadInputTokens),
        },
      }

      // The over-200k pricing tier keys off the full prompt size, which includes
      // cache-CREATION tokens too. Omitting cache.write meant a mostly-cache-write
      // request that really exceeded 200k was billed at the base tier (cost
      // under-report).
      const costInfo = pricing(input.model, tokens.input + tokens.cache.read + tokens.cache.write, tier)
      // The calculated Wallet amount is request-specific and need not have
      // posted yet. Older gateways provide raw cost plus the verified route fee;
      // catalog estimates already include that fee and must never add it twice.
      const reported = reportedCost(input.metadata)
      const cost =
        wallet?.calculatedWalletCostMicrousd !== undefined
          ? new Decimal(wallet.calculatedWalletCostMicrousd).div(1_000_000)
          : reported === undefined
            ? new Decimal(0)
                .add(new Decimal(tokens.input).mul(costInfo?.input ?? 0).div(1_000_000))
                .add(new Decimal(tokens.output).mul(costInfo?.output ?? 0).div(1_000_000))
                .add(new Decimal(tokens.cache.read).mul(costInfo?.cache?.read ?? 0).div(1_000_000))
                .add(new Decimal(tokens.cache.write).mul(costInfo?.cache?.write ?? 0).div(1_000_000))
            : input.fundingFeeBps === undefined
              ? new Decimal(reported)
              : new Decimal(reported)
                  // Match the Wallet's per-request receipt and settlement rounding.
                  .mul(1_000_000)
                  .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
                  .mul(10_000 + input.fundingFeeBps)
                  .div(10_000)
                  .ceil()
                  .div(1_000_000)
      return {
        cost: safe(cost.toNumber()),
        costSource:
          wallet?.calculatedWalletCostMicrousd !== undefined
            ? ("wallet_calculated" as const)
            : reported !== undefined
              ? input.fundingFeeBps === undefined
                ? ("provider_response" as const)
                : ("wallet_calculated" as const)
              : costInfo
                ? ("catalog_estimate" as const)
                : ("unknown" as const),
        tier,
        tokens,
      }
    },
  )

  export class BusyError extends Error {
    constructor(public readonly sessionID: string) {
      super(`Session ${sessionID} is busy`)
    }
  }

  export const initialize = fn(
    z.object({
      sessionID: Identifier.schema("session"),
      modelID: z.string(),
      providerID: z.string(),
      messageID: Identifier.schema("message"),
    }),
    async (input) => {
      await SessionPrompt.command({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: input.providerID + "/" + input.modelID,
        command: Command.Default.INIT,
        arguments: "",
      })
    },
  )
}
