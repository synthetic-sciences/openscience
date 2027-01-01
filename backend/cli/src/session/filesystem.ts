import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import { Project } from "@/project/project"
import { Storage } from "@/storage/storage"
import { Sandbox } from "@/sandbox/sandbox"
import { RunPaths } from "@/sandbox/run-paths"
import { Filesystem } from "@/util/filesystem"
import { Lock } from "@/util/lock"
import { NamedError } from "@synsci/util/error"
import crypto from "crypto"
import path from "path"
import z from "zod"
import fs from "node:fs/promises"
import { SessionWorkspace } from "./workspace"
import { AuthoritySignal } from "@/project/authority-signal"
import { ToolOutputPath } from "@/tool/tool-output-path"
import { SignInStorage } from "@/sign-in-storage"
import { FileWatcher } from "@/file/watcher"
import { HostPrograms } from "@/process/host-programs"

/**
 * Durable, directional filesystem authority for a session and its project.
 *
 * Permission prompts decide whether a user approves an access request. This
 * module turns that answer into an enforceable capability which every file
 * entry point can check. A write grant is read/write; a read grant can never
 * authorize mutation.
 */
export namespace SessionFilesystem {
  export const Access = z.enum(["read", "write"])
  export type Access = z.infer<typeof Access>

  export const Scope = z.enum(["once", "session", "project", "installation"])
  export type Scope = z.infer<typeof Scope>

  // `project` is the automatic authority over the project's own roots and
  // `skill` the read access a loaded skill's directory receives. Both are
  // runtime dependencies, not folders the user connected, and the UI lists
  // them apart from `permission` and `api` grants.
  /** `parent`: the lead session's working directory, shared with a delegated
   * child so its files land where the lead works. It is the one grant allowed
   * to cross the per-session workspace boundary in both directions.
   * `run`: a path given to this one `openscience run` by its flags. It is added
   * when grants are read and never stored. */
  export const Source = z.enum([
    "workspace",
    "project",
    "skill",
    "permission",
    "api",
    "tool",
    "handoff",
    "parent",
    "run",
  ])
  export type Source = z.infer<typeof Source>

  export const Grant = z.object({
    id: z.string().startsWith("fsg_"),
    path: z.string(),
    access: Access,
    scope: Scope,
    source: Source,
    time: z.object({
      created: z.number(),
      consumed: z.number().optional(),
      revoked: z.number().optional(),
    }),
  })
  export type Grant = z.infer<typeof Grant>

  export type Authorized = {
    path: string
    grant: Grant
  }

  /**
   * An in-process, operation-bound authorization. The WeakSet brand prevents a
   * caller from constructing one from request data, while the immutable grant
   * snapshot lets later phases revalidate a consumed one-shot grant without
   * accidentally consuming a second grant or accepting a later replacement.
   */
  export type Authorization = Readonly<{
    sessionID: string
    path: string
    access: Access
    grantID: string
    grantPath: string
    grantAccess: Access
    grantScope: Scope
    grantSource: Source
    created: number
    consumed?: number
  }>

  const results = new WeakMap<
    object,
    Readonly<{
      sessionID: string
      path: string
      access: Access
      grantID: string
      grantPath: string
      grantAccess: Access
      grantScope: Scope
      grantSource: Source
      created: number
      consumed?: number
    }>
  >()
  const bindings = new WeakSet<object>()

  /** Where relative tool paths resolve. Unset means automatic: the connected
   * read/write folder when the project has one, otherwise session scratch.
   * "scratch" pins the owned scratch directory even when folders are connected. */
  export const WorkingRoot = z.union([z.literal("scratch"), z.string().min(1)])
  export type WorkingRoot = z.infer<typeof WorkingRoot>

  export const State = z.object({
    version: z.literal(1),
    revision: z.number().int().positive(),
    sessionID: z.string(),
    projectID: z.string(),
    directory: z.string(),
    grants: Grant.array(),
    workingRoot: WorkingRoot.optional(),
  })
  export type State = z.infer<typeof State>

  export const ProjectState = z.object({
    version: z.literal(1),
    revision: z.number().int().positive(),
    projectID: z.string(),
    grants: Grant.extend({ scope: z.literal("project") }).array(),
    workingRoot: WorkingRoot.optional(),
  })
  export type ProjectState = z.infer<typeof ProjectState>

  export const InstallationState = z.object({
    version: z.literal(1),
    revision: z.number().int().positive(),
    grants: Grant.extend({ scope: z.literal("installation") }).array(),
  })
  export type InstallationState = z.infer<typeof InstallationState>

  export const Snapshot = State.extend({
    workspace: SessionWorkspace.Info,
    /** The directory relative tool paths resolve against right now. */
    toolDirectory: z.string(),
    enforcement: z.object({
      broker: z.literal("enforced"),
      processWrite: z.literal("grant_only"),
      processRead: z.enum(["grant_only", "policy_only"]),
    }),
  })
  export type Snapshot = z.infer<typeof Snapshot>

  export const ProjectSnapshot = ProjectState.extend({
    directory: z.string(),
    toolDirectory: z.string().optional(),
    enforcement: Snapshot.shape.enforcement,
  })

  export const DeniedError = NamedError.create(
    "SessionFilesystemDeniedError",
    z.object({
      sessionID: z.string(),
      path: z.string(),
      access: Access,
      message: z.string().optional(),
    }),
  )

  export const InvalidPathError = NamedError.create(
    "SessionFilesystemInvalidPathError",
    z.object({
      path: z.string(),
      message: z.string().optional(),
    }),
  )

  export const Event = {
    Changed: BusEvent.define(
      "session.filesystem.changed",
      z.object({
        sessionID: z.string(),
        projectID: z.string(),
        grant: Grant,
        narrowing: z.boolean().optional(),
      }),
    ),
  }

  const key = (sessionID: string) => ["session_filesystem", Instance.project.id, sessionID]
  const projectKey = (projectID = Instance.project.id) => ["project_filesystem", projectID]
  const installationKey = ["installation_filesystem"]
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

  /** Internal owner for direct UI file operations. It is never persisted as a
   * conversation and cannot be supplied to session-addressed HTTP routes. */
  export const projectActor = () => `project:${Instance.project.id}`

  // Fixed for the process, because a bound authorization compares it.
  const started = Math.round(performance.timeOrigin)

  /** The extra files and folders of this run, as grants. Every session of the
   * process has them. They must never reach a stored record: a session resumed
   * later would keep access that nobody gave it. */
  export function runGrants(): Grant[] {
    return (["read", "read-write"] as const).flatMap((rule) =>
      RunPaths.entries(rule).map((entry) => ({
        id: `fsg_run_${crypto.createHash("sha256").update(`${rule}:${entry.path}`).digest("hex")}`,
        path: entry.path,
        access: rule === "read" ? "read" : "write",
        scope: "session",
        source: "run",
        time: { created: started },
      })),
    )
  }

  /** Whether the flags of this run already give `access` to a canonical path. */
  export function runGranted(target: string, access: Access) {
    return (
      !RunPaths.refuses(target, access) &&
      runGrants().some((grant) => permits(grant, access) && Filesystem.contains(grant.path, target))
    )
  }

  /** Refuse a canonical path that the flags of this run hide or keep read-only.
   * No grant lifts this, one approved during the run included. */
  export function assertRunPath(sessionID: string, target: string, access: Access) {
    const rule = RunPaths.refuses(target, access)
    if (!rule) return
    throw new DeniedError({
      sessionID,
      path: target,
      access,
      message: new RunPaths.RefusedError(target, rule).message,
    })
  }

  /** The grants approved while this process runs with limits. Approving a folder
   * again gives the saved grant back, so its time does not tell. */
  const approvedNow = new Set<string>()
  function opened(grant: Grant) {
    if (RunPaths.flagged()) approvedNow.add(grant.id)
    return grant
  }

  /** The grants that count in this run. One with limits keeps what every session
   * has of its own: the project, scratch folders, skills and tool output. A
   * folder that was approved or connected before is left out, also where a
   * subagent inherited it, until it is approved again during the run. A saved
   * read-only limit inside the project stays. */
  function inForce(grants: Grant[]) {
    if (!RunPaths.flagged()) return grants
    const kept = [
      Instance.directory,
      ...(Instance.project.vcs === "git" ? [Instance.worktree] : []),
      path.join(Global.Path.data, "workspaces"),
    ].map((value) => Project.canonicalize(value))
    const [own, saved] = [true, false].map((wanted) =>
      grants.filter(
        (grant) =>
          (approvedNow.has(grant.id) ||
            !["permission", "api", "parent", "handoff"].includes(grant.source) ||
            kept.some((value) => Filesystem.contains(value, grant.path))) === wanted,
      ),
    )
    // Commands could write there in an earlier run: start no program from it.
    HostPrograms.exclude(...saved.filter((grant) => grant.access === "write").map((grant) => grant.path))
    return own
  }

  async function brokerState(sessionID: string): Promise<State> {
    if (sessionID !== projectActor()) return state(sessionID)
    const shared = await project(sessionID)
    const roots = [...new Set([Instance.directory, ...(Instance.project.vcs === "git" ? [Instance.worktree] : [])])]
    return {
      ...shared,
      sessionID,
      directory: Instance.directory,
      grants: [
        ...inForce(shared.grants),
        ...roots.map((root): Grant => ({
          id: `fsg_project_${crypto.createHash("sha256").update(`${Instance.project.id}:${root}`).digest("hex")}`,
          path: Project.canonicalize(root),
          access: "write",
          scope: "project",
          source: "project",
          time: { created: Instance.project.time.created },
        })),
        ...runGrants(),
      ],
    }
  }

  async function changed(
    sessionID: string,
    projectID: string,
    grant: Grant,
    narrowing = Boolean(grant.time.revoked || grant.time.consumed),
  ) {
    const signal = await AuthoritySignal.publish({
      kind: "filesystem",
      projectID,
      sessionID,
      scope: grant.scope,
      narrowing,
    })
    await Bus.publish(Event.Changed, { sessionID, projectID, grant, narrowing })
    await AuthoritySignal.settle(signal.revision)
  }

  async function canonical(input: string, base = Instance.directory) {
    const target = path.isAbsolute(input) ? input : path.resolve(base, input)
    const result = await Filesystem.canonical(target)
    if (result) return Project.canonicalize(result)
    throw new InvalidPathError({ path: target })
  }

  async function toolOutputRoot() {
    // Resolve through the stable managed data-root link on every authority
    // operation. Filesystem.canonical preserves a nonexistent tail below the
    // nearest existing physical parent, so this remains correct before the
    // first truncated output creates the directory and after a live data-root
    // retarget.
    const root = await Filesystem.canonical(ToolOutputPath.root)
    if (!root) throw new InvalidPathError({ path: ToolOutputPath.root })
    return Project.canonicalize(root)
  }

  async function assertNotToolOutput(target: string) {
    if (!Filesystem.overlaps(await toolOutputRoot(), target)) return
    throw new InvalidPathError({ path: target })
  }

  async function projectRoots(root: string, worktree: string) {
    if (managedProject()) return []
    const output = await toolOutputRoot()
    const enclave = [root, worktree].find((value) => Filesystem.contains(output, value))
    if (enclave) {
      throw new InvalidPathError({
        path: enclave,
        message:
          "This folder is reserved for OpenScience's managed tool outputs. Choose the repository folder itself or create a managed project and connect a narrower source folder.",
      })
    }
    // A selected parent may legitimately contain the managed enclave (a
    // legacy project rooted at the user's home is the common case). Preserve
    // authority for benign descendants and carve the enclave out at every
    // broker/process boundary instead of discarding the user's whole project.
    // Targets inside the enclave still require an exact owner capability in
    // authorize/allows/revalidateAuthorization, while native processes mask
    // ToolOutputPath.root through OpenScience.kernelSensitivePaths().
    return [...new Set([root, worktree])]
  }

  export async function validateProject(directory: string) {
    const root = await canonical(directory)
    const worktree = await canonical(Instance.worktree)
    await projectRoots(root, worktree)
  }

  /** The rules of this run, and private sign-ins and browser downloads: no
   * grant reaches them, a project or connected folder above them included.
   * Processes are kept out of sign-ins and hidden paths through
   * OpenScience.kernelSensitivePaths(). */
  async function assertReachable(sessionID: string, target: string, access: Access) {
    assertRunPath(sessionID, target, access)
    if (!(await SignInStorage.contains(target))) return
    throw new DeniedError({
      sessionID,
      path: target,
      access,
      message: `${target} is private sign-in storage. The agent's tools cannot use it.`,
    })
  }

  async function managedToolOutput(target: string) {
    return Filesystem.contains(await toolOutputRoot(), target)
  }

  function exactToolOutputGrant(grant: Grant, target: string, access: Access) {
    return (
      access === "read" &&
      grant.source === "tool" &&
      grant.scope === "session" &&
      grant.path === target &&
      permits(grant, access)
    )
  }

  /** A managed project lives in OpenScience's data folder and has no folder of its own. */
  export function isManagedProject() {
    return managedProject()
  }

  function managedProject() {
    const root = Project.canonicalize(path.join(Global.Path.data, "projects"))
    const worktree = Project.canonicalize(Instance.project.worktree)
    return path.dirname(worktree) === root && uuid.test(path.basename(worktree))
  }

  function sessions() {
    return SessionWorkspace.root()
  }

  function workspaceGrant(record: State) {
    return record.grants.find((grant) => grant.source === "workspace" && grant.scope === "session")
  }

  function isolated(record: State) {
    const grant = workspaceGrant(record)
    if (!grant || !sessions() || path.basename(grant.path) !== record.sessionID) return
    const root = path.dirname(grant.path)
    return { root, workspace: grant.path }
  }

  /** The refusal a model reads. A bare class name once sent a worker back into
   * seven minutes of thought and the same denied write; the message names the
   * places this session can use and, for a lead's folder, how to hand files
   * back instead. */
  function denial(record: State, target: string, access: Access) {
    const live = record.grants.filter((grant) => !grant.time.revoked && grant.scope !== "once")
    const usable = [...new Set(live.filter((grant) => permits(grant, access)).map((grant) => grant.path))]
    const lead = live.find((grant) => grant.source === "handoff" && Filesystem.contains(grant.path, target))
    const handoff = lead
      ? ` ${lead.path} belongs to the lead session and is read-only here: write under this session's own workspace and hand files back with artifact(action="save_file", path=...).`
      : ""
    const where = usable.length ? ` This session can ${access} under: ${usable.join(", ")}.` : ""
    return new DeniedError({
      sessionID: record.sessionID,
      path: target,
      access,
      message: `No ${access} access to ${target} from this session.${handoff}${where}`,
    })
  }

  function assertPrivate(record: State, target: string, access: Access) {
    if (
      record.sessionID === projectActor() &&
      Filesystem.contains(Project.canonicalize(path.join(Global.Path.data, "workspaces")), target)
    ) {
      throw denial(record, target, access)
    }
    const boundary = isolated(record)
    if (!boundary) return
    if (!Filesystem.contains(boundary.root, target) || Filesystem.contains(boundary.workspace, target)) return
    if (
      record.grants.some(
        (grant) =>
          grant.scope === "session" &&
          !grant.time.consumed &&
          !grant.time.revoked &&
          Filesystem.contains(grant.path, target) &&
          (grant.source === "parent" ? permits(grant, access) : grant.source === "handoff" && access === "read"),
      )
    )
      return
    throw denial(record, target, access)
  }

  async function read(sessionID: string): Promise<State> {
    return Storage.read<State>(key(sessionID))
  }

  async function assert(record: State) {
    const directory = Project.canonicalize(Instance.directory)
    if (record.projectID === Instance.project.id && record.directory === directory) return record
    throw new DeniedError({
      sessionID: record.sessionID,
      path: directory,
      access: "read",
    })
  }

  function assertProject(sessionID: string, record: ProjectState) {
    if (record.projectID === Instance.project.id) return record
    throw new DeniedError({
      sessionID,
      path: Project.canonicalize(Instance.directory),
      access: "read",
    })
  }

  /** Connected read/write folders of the current project, newest first: the
   * choices a new session can work in before it exists. */
  export async function projectWorkingRoots() {
    const record = await Storage.read<ProjectState>(projectKey()).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return
      throw error
    })
    if (!record) return []
    const current = assertProject(`project:${Instance.project.id}`, ProjectState.parse(record))
    return workingRootCandidates(current).toSorted(
      (left, right) => Number(right.path === current.workingRoot) - Number(left.path === current.workingRoot),
    )
  }

  export async function projectSnapshot() {
    const record = await project(`project:${Instance.project.id}`)
    const selected = resolveToolDirectory(record, "scratch")
    return ProjectSnapshot.parse({
      ...record,
      directory: Instance.directory,
      toolDirectory: selected === "scratch" ? undefined : selected,
      enforcement: {
        broker: "enforced",
        processWrite: "grant_only",
        processRead: Sandbox.describe().readIsolation === "grant_only" ? "grant_only" : "policy_only",
      },
    })
  }

  async function folderPath(value: string) {
    if (!path.isAbsolute(value)) throw new InvalidPathError({ path: value, message: "Choose an absolute folder path." })
    const root = await canonical(value)
    await assertNotToolOutput(root)
    if (Filesystem.overlaps(Project.canonicalize(path.join(Global.Path.data, "workspaces")), root)) {
      throw new InvalidPathError({ path: value, message: "Session scratch cannot be connected as a project folder." })
    }
    const stat = await fs.stat(root).catch(() => undefined)
    if (!stat?.isDirectory()) {
      throw new InvalidPathError({ path: value, message: "This folder does not exist or is not accessible." })
    }
    return root
  }

  /** Project connections exist independently of conversations. Replacing an
   * access level retires the old capability so in-flight writes fail closed. */
  export async function connectProject(input: { path: string; access: Access }) {
    const root = await folderPath(input.path)
    return AuthoritySignal.exclusive(async () => {
      const current = await project(projectActor())
      const matches = current.grants.filter((item) => !item.time.revoked && item.path === root)
      if (matches.length === 1 && matches[0].access === input.access) return matches[0]
      const grant: Grant & { scope: "project" } = {
        id: `fsg_${crypto.randomUUID()}`,
        path: root,
        access: input.access,
        scope: "project",
        source: "api",
        time: { created: Date.now() },
      }
      const record = await Storage.update<ProjectState>(projectKey(), (draft) => {
        assertProject(`project:${Instance.project.id}`, ProjectState.parse(draft))
        const matches = draft.grants.filter((item) => !item.time.revoked && item.path === root)
        for (const item of matches) item.time.revoked = Date.now()
        draft.grants.push(grant)
        draft.revision++
      })
      const stored = record.grants.find((item) => item.id === grant.id)!
      // Replacements retire the old capability. Project write additions can
      // also change a session's automatic or previously revoked working root.
      await changed(
        `project:${Instance.project.id}`,
        Instance.project.id,
        stored,
        matches.length > 0 || input.access === "write",
      )
      return stored
    })
  }

  export async function revokeProject(grantID: string) {
    return AuthoritySignal.exclusive(async () => {
      await project(`project:${Instance.project.id}`)
      const record = await Storage.update<ProjectState>(projectKey(), (draft) => {
        assertProject(`project:${Instance.project.id}`, ProjectState.parse(draft))
        const grant = draft.grants.find((item) => item.id === grantID)
        if (!grant) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
        grant.time.revoked = Date.now()
        draft.revision++
      })
      const grant = record.grants.find((item) => item.id === grantID)!
      await changed(`project:${Instance.project.id}`, Instance.project.id, grant)
      return grant
    })
  }

  export async function setProjectWorkingRoot(value: WorkingRoot | null) {
    return AuthoritySignal.exclusive(async () => {
      const current = await project(`project:${Instance.project.id}`)
      const next = value === null || value === "scratch" ? value : await canonical(value)
      if (next === (current.workingRoot ?? null)) return projectSnapshot()
      if (next && next !== "scratch" && !workingRootCandidates(current).some((grant) => grant.path === next)) {
        throw new InvalidPathError({ path: next, message: "The working folder must have Read & write access." })
      }
      await Storage.update<ProjectState>(projectKey(), (draft) => {
        if (next === null) delete draft.workingRoot
        else draft.workingRoot = next
        draft.revision++
      })
      const signal = await AuthoritySignal.publish({
        kind: "filesystem",
        projectID: Instance.project.id,
        sessionID: `project:${Instance.project.id}`,
        scope: "project",
      })
      await AuthoritySignal.settle(signal.revision)
      await Bus.publish(Project.Event.Updated, Instance.project)
      return projectSnapshot()
    })
  }

  /** Used only by project-addressed UI file operations, never as a substitute
   * for a session's own grant checks or private scratch boundary. */
  export async function authorizeProject(file: string, access: Access) {
    return authorize({ sessionID: projectActor(), path: file, access })
  }

  async function project(sessionID: string) {
    const load = () =>
      Storage.read<ProjectState>(projectKey()).catch((error) => {
        if (Storage.NotFoundError.isInstance(error)) return
        throw error
      })
    const existing = await load()
    if (existing) return assertProject(sessionID, ProjectState.parse(existing))

    using _ = await Lock.write(`session-filesystem:project:${Instance.project.id}`)
    const record = await Storage.upsert<ProjectState>(projectKey(), (current) =>
      current
        ? ProjectState.parse(current)
        : {
            version: 1,
            revision: 1,
            projectID: Instance.project.id,
            grants: [],
          },
    )
    return assertProject(sessionID, ProjectState.parse(record))
  }

  async function installation() {
    const load = () =>
      Storage.read<InstallationState>(installationKey).catch((error) => {
        if (Storage.NotFoundError.isInstance(error)) return
        throw error
      })
    const existing = await load()
    if (existing) return InstallationState.parse(existing)

    using _ = await Lock.write("session-filesystem:installation")
    return Storage.upsert<InstallationState>(installationKey, (current) =>
      current
        ? InstallationState.parse(current)
        : {
            version: 1,
            revision: 1,
            grants: [],
          },
    )
  }

  async function ensure(sessionID: string) {
    const existing = await read(sessionID).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return
      throw error
    })
    if (existing) {
      const record = await assert(State.parse(existing))
      const boundary = isolated(record)
      await SessionWorkspace.ensure({
        sessionID,
        directory: record.directory,
        mode: boundary ? "isolated" : "legacy",
        scratchRoot: workspaceGrant(record)?.path ?? record.directory,
        grantRevision: record.revision,
      })
      return record
    }

    // Lazily upgrade sessions created before filesystem grants shipped.
    const session = await Storage.read<{
      id: string
      projectID: string
      directory: string
      workspace?: "isolated" | "project"
    }>(["session", Instance.project.id, sessionID])
    if (
      session.projectID !== Instance.project.id ||
      Project.canonicalize(session.directory) !== Project.canonicalize(Instance.directory)
    ) {
      throw new DeniedError({
        sessionID,
        path: Project.canonicalize(Instance.directory),
        access: "read",
      })
    }
    await initialize(sessionID, session.directory, { workspace: session.workspace })
    return assert(State.parse(await read(sessionID)))
  }

  export async function initialize(
    sessionID: string,
    directory: string,
    options: { revokeExisting?: boolean; workspace?: "isolated" | "project"; workingRoot?: WorkingRoot } = {},
  ) {
    const root = await canonical(directory)
    const worktree = await canonical(Instance.worktree)
    // A broad legacy project such as the user's home directory may contain the
    // managed tool-output enclave. Keep its ordinary descendants usable while
    // the enclave remains an exact, broker-only capability.
    const roots = await projectRoots(root, worktree)
    const existing = await read(sessionID).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return
      throw error
    })
    if (existing) return assert(State.parse(existing))

    const workspace = await SessionWorkspace.create({
      sessionID,
      directory: root,
      // Legacy workspaces already encode non-ownership: trash and purge must
      // never rename or remove a caller's existing project directory.
      mode: options.workspace === "project" ? "legacy" : "isolated",
    })
    const canonicalWorkspace = await canonical(workspace.scratchRoot)
    const grants: Grant[] = [
      {
        id: `fsg_${crypto.randomUUID()}`,
        path: canonicalWorkspace,
        access: "write",
        scope: "session",
        source: "workspace",
        time: { created: Date.now() },
      },
      ...(roots.length
        ? roots.map((value): Grant => ({
            id: `fsg_${crypto.randomUUID()}`,
            path: value,
            access: "write",
            scope: "session",
            source: "project",
            time: { created: Date.now() },
          }))
        : []),
    ]
    const record: State = {
      version: 1,
      revision: 1,
      sessionID,
      projectID: Instance.project.id,
      directory: root,
      grants,
      ...(options.workingRoot ? { workingRoot: options.workingRoot } : {}),
    }
    let inserted = false
    const stored = await Storage.upsert<State>(key(sessionID), (current) => {
      if (current) return State.parse(current)
      inserted = true
      return record
    })
    if (!inserted) return assert(State.parse(stored)).then((value) => workspaceGrant(value))
    await project(sessionID)
    if (options.revokeExisting !== false) {
      for (const grant of grants) {
        await changed(sessionID, Instance.project.id, grant, true)
      }
    }
    return grants[0]
  }

  /**
   * Attach user-selected source locations before the first session exists.
   * These grants are project-scoped, so every later session inherits them
   * through `state()` without turning a host path into the project identity.
   */
  export async function seedProject(input: { projectID: string; grants: Array<{ path: string; access: Access }> }) {
    const roots = await Promise.all(
      input.grants.map(async (grant) => {
        return { path: await folderPath(grant.path), access: grant.access }
      }),
    )
    if (roots.length === 0) return

    const storage = projectKey(input.projectID)
    let additions: Array<Grant & { scope: "project" }> = []
    await Storage.upsert<ProjectState>(storage, (raw) => {
      const record = raw
        ? ProjectState.parse(raw)
        : ({ version: 1, revision: 1, projectID: input.projectID, grants: [] } satisfies ProjectState)
      if (record.projectID !== input.projectID) throw new InvalidPathError({ path: input.projectID })
      additions = roots
        .filter(
          (root, index, all) =>
            all.findIndex((item) => item.path === root.path && item.access === root.access) === index &&
            !record.grants.some(
              (grant) => !grant.time.revoked && grant.path === root.path && grant.access === root.access,
            ),
        )
        .map((root): Grant & { scope: "project" } => ({
          id: `fsg_${crypto.randomUUID()}`,
          path: root.path,
          access: root.access,
          scope: "project",
          source: "api",
          time: { created: Date.now() },
        }))
      if (!additions.length) return record
      return { ...record, revision: record.revision + 1, grants: [...record.grants, ...additions] }
    })
    for (const grant of additions) {
      await changed(`project:${input.projectID}`, input.projectID, grant, grant.access === "write")
    }
  }

  export async function grant(input: {
    sessionID: string
    path: string
    access: Access
    scope: Scope
    source?: Source
  }) {
    if (input.source === "tool" || input.source === "handoff" || input.source === "run") {
      throw new InvalidPathError({ path: input.path })
    }
    // Every project holds only its own folder access. The widest scope a
    // caller can request is therefore the project that made the request.
    return insert({ ...input, scope: input.scope === "installation" ? "project" : input.scope })
  }

  /**
   * Give a direct delegated child read-only access to its parent's scratch
   * workspace. Both sessions must be isolated siblings in this project's
   * managed workspace root; arbitrary session or external paths cannot be
   * supplied. The directional grant lets delegated children inspect finalized
   * parent artifacts without allowing mutation or exposing unrelated sessions.
   */
  export async function grantTaskHandoff(input: { parentSessionID: string; childSessionID: string }) {
    const [parent, child] = await Promise.all([ensure(input.parentSessionID), ensure(input.childSessionID)])
    const source = isolated(parent)
    const target = isolated(child)
    if (
      !source ||
      !target ||
      source.root !== target.root ||
      source.workspace === target.workspace ||
      path.basename(source.workspace) !== input.parentSessionID ||
      path.basename(target.workspace) !== input.childSessionID ||
      parent.projectID !== child.projectID ||
      parent.directory !== child.directory
    ) {
      throw new DeniedError({
        sessionID: input.childSessionID,
        path: source?.workspace ?? parent.directory,
        access: "read",
      })
    }
    const grant: Grant = {
      id: `fsg_${crypto.randomUUID()}`,
      path: source.workspace,
      access: "read",
      scope: "session",
      source: "handoff",
      time: { created: Date.now() },
    }
    const result = await Storage.update<State>(key(input.childSessionID), (draft) => {
      const duplicate = draft.grants.find(
        (item) =>
          item.source === "handoff" &&
          item.path === source.workspace &&
          item.access === "read" &&
          item.scope === "session" &&
          !item.time.revoked,
      )
      if (duplicate) {
        grant.id = duplicate.id
        grant.time = duplicate.time
        return
      }
      draft.grants.push(grant)
      draft.revision++
    })
    const stored = result.grants.find((item) => item.id === grant.id) ?? grant
    await changed(input.childSessionID, Instance.project.id, stored)
    return stored
  }

  /**
   * The lead reads what its worker left in the worker's own scratch. A
   * delegated child keeps side outputs (staged inputs, rendered pages, tool
   * output files) in its isolated workspace; without this grant the parent's
   * transcript shows those files but cannot open them. Read only, session
   * scoped, and only from a direct child in the same project.
   */
  export async function shareWorkerScratch(input: { parentSessionID: string; childSessionID: string }) {
    const [parent, child] = await Promise.all([ensure(input.parentSessionID), ensure(input.childSessionID)])
    const source = isolated(child)
    const target = isolated(parent)
    if (
      !source ||
      !target ||
      source.root !== target.root ||
      source.workspace === target.workspace ||
      path.basename(source.workspace) !== input.childSessionID ||
      path.basename(target.workspace) !== input.parentSessionID ||
      parent.projectID !== child.projectID ||
      parent.directory !== child.directory
    ) {
      return
    }
    const grant: Grant = {
      id: `fsg_${crypto.randomUUID()}`,
      path: source.workspace,
      access: "read",
      scope: "session",
      source: "handoff",
      time: { created: Date.now() },
    }
    const result = await Storage.update<State>(key(input.parentSessionID), (draft) => {
      const duplicate = draft.grants.find(
        (item) =>
          item.source === "handoff" &&
          item.path === source.workspace &&
          item.access === "read" &&
          item.scope === "session" &&
          !item.time.revoked,
      )
      if (duplicate) {
        grant.id = duplicate.id
        grant.time = duplicate.time
        return
      }
      draft.grants.push(grant)
      draft.revision++
    })
    const stored = result.grants.find((item) => item.id === grant.id) ?? grant
    await changed(input.parentSessionID, Instance.project.id, stored)
    return stored
  }

  /** Internal exact-file capability for app-managed truncated tool output. */
  /**
   * A delegated child works in its parent's directory: the same tool working
   * directory, read and write, so the files it produces are the parent's
   * deliverables without a handoff step. Only a direct child in the same
   * project can receive the grant, and only for the parent's current working
   * directory; no other session or external path can be named.
   */
  export async function shareWorkingDirectory(input: { parentSessionID: string; childSessionID: string }) {
    const [parent, child] = await Promise.all([ensure(input.parentSessionID), ensure(input.childSessionID)])
    if (parent.projectID !== child.projectID || parent.directory !== child.directory) {
      throw new DeniedError({ sessionID: input.childSessionID, path: parent.directory, access: "write" })
    }
    const target = await toolDirectory(input.parentSessionID)
    if (target === (await toolDirectory(input.childSessionID))) return
    const grant: Grant = {
      id: `fsg_${crypto.randomUUID()}`,
      path: target,
      access: "write",
      scope: "session",
      source: "parent",
      time: { created: Date.now() },
    }
    const result = await Storage.update<State>(key(input.childSessionID), (draft) => {
      // A project-root grant on the same path cannot be the working root and
      // cannot cross into the lead's private scratch, so add ours beside it.
      const duplicate = draft.grants.find(
        (item) =>
          item.source === "parent" &&
          item.path === target &&
          item.access === "write" &&
          item.scope === "session" &&
          !item.time.revoked,
      )
      if (duplicate) {
        grant.id = duplicate.id
        grant.time = duplicate.time
      } else {
        draft.grants.push(grant)
      }
      draft.workingRoot = target
      draft.revision++
    })
    const stored = opened(result.grants.find((item) => item.id === grant.id) ?? grant)
    await changed(input.childSessionID, Instance.project.id, stored, true)
    return stored
  }

  export async function grantToolOutput(input: { sessionID: string; path: string }) {
    const state = await ensure(input.sessionID)
    const root = await canonical(input.path)
    assertPrivate(state, root, "read")
    const grant: Grant = {
      id: `fsg_${crypto.randomUUID()}`,
      path: root,
      access: "read",
      scope: "session",
      source: "tool",
      time: { created: Date.now() },
    }
    const result = await Storage.update<State>(key(input.sessionID), (draft) => {
      const duplicate = draft.grants.find(
        (item) =>
          item.source === "tool" &&
          !item.time.consumed &&
          !item.time.revoked &&
          item.path === root &&
          item.access === "read" &&
          item.scope === "session",
      )
      if (duplicate) {
        grant.id = duplicate.id
        grant.time = duplicate.time
        return
      }
      draft.grants.push(grant)
    })
    // Tool-output authority is broker-only. It must not change the process
    // authority generation or emit the revocation event used to stop warm
    // kernels, PTYs, commands, and compute jobs. Native processes never mount
    // this grant; only brokered file tools and an explicitly materialized Task
    // handoff can consume it.
    return result.grants.find((item) => item.id === grant.id) ?? grant
  }

  async function insert(input: { sessionID: string; path: string; access: Access; scope: Scope; source?: Source }) {
    const state = await ensure(input.sessionID)
    const root = await canonical(input.path)
    await assertNotToolOutput(root)
    assertPrivate(state, root, input.access)
    const now = Date.now()
    const grant: Grant = {
      id: `fsg_${crypto.randomUUID()}`,
      path: root,
      access: input.access,
      scope: input.scope,
      source: input.source ?? "api",
      time: { created: now },
    }
    if (input.scope === "installation") {
      await installation()
      const result = await Storage.update<InstallationState>(installationKey, (draft) => {
        const duplicate = draft.grants.find(
          (item) => !item.time.revoked && item.path === root && item.access === input.access,
        )
        if (duplicate) {
          grant.id = duplicate.id
          grant.time = duplicate.time
          return
        }
        draft.grants.push({ ...grant, scope: "installation" })
        draft.revision++
      })
      const stored = opened(result.grants.find((item) => item.id === grant.id) ?? grant)
      await changed(input.sessionID, Instance.project.id, stored)
      return stored
    }
    if (input.scope === "project") {
      await project(input.sessionID)
      const result = await Storage.update<ProjectState>(projectKey(), (draft) => {
        assertProject(input.sessionID, ProjectState.parse(draft))
        const duplicate = draft.grants.find(
          (item) =>
            !item.time.revoked && item.path === root && item.access === input.access && item.scope === input.scope,
        )
        if (duplicate) {
          grant.id = duplicate.id
          grant.time = duplicate.time
          return
        }
        draft.grants.push({ ...grant, scope: "project" })
        draft.revision++
      })
      const stored = opened(result.grants.find((item) => item.id === grant.id) ?? grant)
      await changed(input.sessionID, Instance.project.id, stored, input.access === "write")
      return stored
    }
    const shared = await project(input.sessionID)
    const effective = (record: State) => ({
      grants: inForce([...record.grants, ...shared.grants]),
      workingRoot: record.workingRoot ?? shared.workingRoot,
    })
    const result = await Storage.update<State>(key(input.sessionID), (draft) => {
      const duplicate = draft.grants.find(
        (item) =>
          !item.time.consumed &&
          !item.time.revoked &&
          item.path === root &&
          item.access === input.access &&
          item.scope === input.scope,
      )
      if (duplicate) {
        grant.id = duplicate.id
        grant.time = duplicate.time
        return
      }
      draft.grants.push(grant)
      draft.revision++
    })
    const stored = opened(result.grants.find((item) => item.id === grant.id) ?? grant)
    await changed(
      input.sessionID,
      Instance.project.id,
      stored,
      resolveToolDirectory(effective(state), "") !== resolveToolDirectory(effective(result), ""),
    )
    return stored
  }

  function permits(grant: Grant, access: Access) {
    if (grant.time.consumed || grant.time.revoked) return false
    // A folder connected earlier gives no more than this run's rules allow.
    // What they leave open inside it has its own, more specific grant.
    if (RunPaths.refuses(grant.path, access)) return false
    if (access === "write") return grant.access === "write"
    return grant.access === "read" || grant.access === "write"
  }

  /**
   * Resolve and authorize a target in one operation. The returned path is the
   * canonical path callers must use, preventing a checked symlink spelling
   * from being reused for the actual I/O.
   */
  export async function authorize(input: { sessionID: string; path: string; access: Access }): Promise<Authorized> {
    const record = await brokerState(input.sessionID)
    const target = await canonical(input.path, workspaceGrant(record)?.path ?? record.directory)
    assertPrivate(record, target, input.access)
    await assertReachable(input.sessionID, target, input.access)
    const enclave = await managedToolOutput(target)
    const matches = record.grants
      .filter((grant) =>
        enclave
          ? exactToolOutputGrant(grant, target, input.access)
          : permits(grant, input.access) && Filesystem.contains(grant.path, target),
      )
      .sort((a, b) => {
        const priority = { installation: 0, project: 1, session: 2, once: 3 }
        if (a.scope !== b.scope) return priority[a.scope] - priority[b.scope]
        return b.path.length - a.path.length
      })
    const grant = matches[0]
    if (!grant) throw denial(record, target, input.access)
    if (grant.scope === "once") {
      const consumed = Date.now()
      await Storage.update<State>(key(input.sessionID), (draft) => {
        const current = draft.grants.find((item) => item.id === grant.id)
        if (!current || current.time.consumed || current.time.revoked) {
          throw new DeniedError({
            sessionID: input.sessionID,
            path: target,
            access: input.access,
          })
        }
        current.time.consumed = consumed
        draft.revision++
      })
      grant.time.consumed = consumed
      await changed(input.sessionID, Instance.project.id, grant)
    }
    const result = { path: target, grant }
    results.set(
      result,
      Object.freeze({
        sessionID: input.sessionID,
        path: target,
        access: input.access,
        grantID: grant.id,
        grantPath: grant.path,
        grantAccess: grant.access,
        grantScope: grant.scope,
        grantSource: grant.source,
        created: grant.time.created,
        ...(grant.time.consumed ? { consumed: grant.time.consumed } : {}),
      }),
    )
    return result
  }

  /** Bind the exact result of `authorize` to one multi-phase broker operation. */
  export async function bindAuthorization(input: {
    sessionID: string
    access: Access
    authorized: Authorized
  }): Promise<Authorization> {
    const result = results.get(input.authorized)
    if (!result || result.sessionID !== input.sessionID || (input.access === "write" && result.access !== "write")) {
      throw new DeniedError({
        sessionID: input.sessionID,
        path: input.authorized.path,
        access: input.access,
      })
    }
    const record = await brokerState(input.sessionID)
    const grant = record.grants
      .filter(
        (candidate) =>
          candidate.id === result.grantID &&
          candidate.path === result.grantPath &&
          candidate.access === result.grantAccess &&
          candidate.scope === result.grantScope &&
          candidate.source === result.grantSource &&
          candidate.time.created === result.created &&
          !candidate.time.revoked &&
          (!candidate.time.consumed ||
            (candidate.id === result.grantID && candidate.time.consumed === result.consumed)) &&
          (input.access === "write"
            ? candidate.access === "write"
            : candidate.access === "read" || candidate.access === "write") &&
          Filesystem.contains(candidate.path, result.path),
      )
      .toSorted((a, b) => b.path.length - a.path.length || a.id.localeCompare(b.id))[0]
    if (!grant || (grant.scope === "once" && !grant.time.consumed)) {
      throw new DeniedError({
        sessionID: input.sessionID,
        path: result.path,
        access: input.access,
      })
    }
    const binding = Object.freeze({
      sessionID: input.sessionID,
      path: result.path,
      access: input.access,
      grantID: grant.id,
      grantPath: grant.path,
      grantAccess: grant.access,
      grantScope: grant.scope,
      grantSource: grant.source,
      created: grant.time.created,
      ...(grant.time.consumed ? { consumed: grant.time.consumed } : {}),
    })
    results.delete(input.authorized)
    bindings.add(binding)
    return binding
  }

  /** End one broker operation's authority lifetime deterministically. */
  export function releaseAuthorization(binding: Authorization) {
    bindings.delete(binding)
  }

  /**
   * Revalidate a bound operation without re-consuming a once grant. A directory
   * binding may cover descendants used by the same operation; an exact-file
   * binding remains exact. Revocation, replacement, path retargeting, and access
   * escalation all fail closed.
   */
  export async function revalidateAuthorization(
    binding: Authorization,
    input?: { path?: string; access?: Access },
  ): Promise<Authorized> {
    const access = input?.access ?? binding.access
    const requested = input?.path ?? binding.path
    const denied = () => new DeniedError({ sessionID: binding.sessionID, path: requested, access })
    if (!bindings.has(binding)) throw denied()
    if (access === "write" && binding.access !== "write") throw denied()

    const record = await brokerState(binding.sessionID)
    const target = await canonical(requested, workspaceGrant(record)?.path ?? record.directory).catch(() => undefined)
    if (!target) throw denied()
    assertPrivate(record, target, access)
    await assertReachable(binding.sessionID, target, access)
    const grant = record.grants.find((item) => item.id === binding.grantID)
    if (
      !grant ||
      grant.path !== binding.grantPath ||
      grant.access !== binding.grantAccess ||
      grant.scope !== binding.grantScope ||
      grant.source !== binding.grantSource ||
      grant.time.created !== binding.created ||
      grant.time.revoked ||
      grant.time.consumed !== binding.consumed ||
      (access === "write" ? grant.access !== "write" : grant.access !== "read" && grant.access !== "write")
    ) {
      throw denied()
    }
    const enclave = await managedToolOutput(target)
    if (
      enclave
        ? !exactToolOutputGrant({ ...grant, time: { ...grant.time, consumed: undefined } }, target, access)
        : !Filesystem.contains(grant.path, target)
    ) {
      throw denied()
    }
    return { path: target, grant }
  }

  /**
   * Check reusable session authority without consuming access. One-shot grants
   * stay bound to the request that created them instead of suppressing a
   * concurrent prompt which could otherwise consume that request's grant.
   */
  export async function allows(input: { sessionID: string; path: string; access: Access }) {
    const record = await state(input.sessionID)
    const target = await canonical(input.path, workspaceGrant(record)?.path ?? record.directory)
    assertPrivate(record, target, input.access)
    await assertReachable(input.sessionID, target, input.access)
    const enclave = await managedToolOutput(target)
    return record.grants.some(
      (grant) =>
        grant.scope !== "once" &&
        (enclave
          ? exactToolOutputGrant(grant, target, input.access)
          : permits(grant, input.access) && Filesystem.contains(grant.path, target)),
    )
  }

  /**
   * An explicit read-only connection is a durable upper bound, not an invitation
   * for an automatic permission policy to add a stronger session grant. The
   * boundary remains until the user explicitly adds a matching write grant via
   * the filesystem settings/API.
   */
  export async function restrictsWrite(input: { sessionID: string; path: string }) {
    const record = await state(input.sessionID)
    const target = await canonical(input.path, workspaceGrant(record)?.path ?? record.directory)
    assertPrivate(record, target, "write")
    if (RunPaths.refuses(target, "write")) return true
    const covers = (grant: Grant) => permits(grant, "read") && Filesystem.contains(grant.path, target)
    const active = record.grants.filter(covers)
    // One that does not count in this run can restrict, but not lift a restriction.
    const grants = active.length ? active : (await recorded(input.sessionID)).filter(covers)
    if (!grants.length) return false
    return !grants.some((grant) => permits(grant, "write"))
  }

  /** Old project sessions may predate project grants altogether. That absence
   * is distinct from a user's explicit read-only, consumed, or revoked grant:
   * a compatibility fallback must never turn a recorded restriction into write
   * authority. Call again inside the mutation lease to observe later changes. */
  export async function allowsLegacyProjectWrite(input: { sessionID: string; path: string }) {
    const record = await state(input.sessionID)
    const target = await canonical(input.path, workspaceGrant(record)?.path ?? record.directory)
    assertPrivate(record, target, "write")
    await assertReachable(input.sessionID, target, "write")
    if (!(await Instance.containsCanonicalPath(target))) return false
    // A path of this run is no recorded choice about the project.
    return !(await recorded(input.sessionID)).some(
      (grant) => grant.source !== "run" && Filesystem.contains(grant.path, target),
    )
  }

  /**
   * An exact app-managed tool output belongs to the session that produced it.
   * This is deliberately narrower than a normal filesystem grant: callers may
   * read that one file without reopening the external-directory policy, but a
   * parent directory, sibling output, or another session never inherits it.
   */
  export async function ownsToolOutput(input: { sessionID: string; path: string }) {
    const record = await state(input.sessionID)
    const target = await canonical(input.path, workspaceGrant(record)?.path ?? record.directory)
    return record.grants.some(
      (grant) =>
        grant.source === "tool" && grant.scope === "session" && grant.path === target && permits(grant, "read"),
    )
  }

  export async function list(sessionID: string) {
    return state(sessionID).then((value) => value.grants)
  }

  /** Every grant on record, also the ones that do not count in a run with
   * limits: they open nothing there, but what they restrict stays restricted,
   * and a folder that is only left out was not taken away. */
  export async function recorded(sessionID: string) {
    const [record, shared] = await Promise.all([ensure(sessionID), project(sessionID)])
    return [...record.grants, ...shared.grants, ...runGrants()]
  }

  export async function state(sessionID: string) {
    const record = await ensure(sessionID)
    // Filesystem authority stops at the project: a folder approved while
    // working in one project never becomes reachable from another. Older
    // installation-wide records stay on disk but no longer apply anywhere.
    const shared = await project(sessionID)
    const result = State.parse({
      ...record,
      revision: record.revision + shared.revision - 1,
      grants: [...inForce([...record.grants, ...shared.grants]), ...runGrants()],
      workingRoot: record.workingRoot ?? shared.workingRoot,
    })
    await SessionWorkspace.revise(sessionID, result.revision)
    return result
  }

  /** Public policy packet. Native Seatbelt and bubblewrap backends enforce
   * canonical read grants; policy_only is reserved for an unavailable native
   * sandbox where brokered file access still remains enforced. */
  export async function snapshot(sessionID: string): Promise<Snapshot> {
    const filesystem = await state(sessionID)
    const workspace = await SessionWorkspace.touch(sessionID)
    return {
      ...filesystem,
      workspace,
      toolDirectory: resolveToolDirectory(filesystem, workspace.scratchRoot),
      enforcement: {
        broker: "enforced",
        processWrite: "grant_only",
        processRead: Sandbox.describe().readIsolation === "grant_only" ? "grant_only" : "policy_only",
      },
    }
  }

  /** Start native watchers only when a Files-pane client materializes this
   * snapshot. Harness and process-authority callers also need the policy
   * packet, but must not allocate one long-lived watcher per agent session. */
  export async function watch(sessionID: string, current?: Snapshot) {
    const value = current ?? (await snapshot(sessionID))
    return FileWatcher.watchSession(sessionID, [
      value.workspace.scratchRoot,
      ...value.grants
        .filter(
          (grant) =>
            !grant.time.consumed &&
            !grant.time.revoked &&
            grant.scope !== "once" &&
            (grant.source === "permission" ||
              grant.source === "api" ||
              grant.source === "project" ||
              grant.source === "parent"),
        )
        .map((grant) => grant.path),
    ])
  }

  export async function watchProject(current?: z.infer<typeof ProjectSnapshot>) {
    const snapshot = current ?? (await projectSnapshot())
    return FileWatcher.watchSession(
      `project:${Instance.project.id}`,
      snapshot.grants.filter((grant) => permits(grant, "read")).map((grant) => grant.path),
    )
  }

  /** Persistent explicit read roots for newly launched processes. One-shot
   * grants are bound to the single brokered invocation that consumes them. */
  export async function processReadRoots(sessionID: string) {
    const record = await state(sessionID)
    return record.grants
      .filter((grant) => grant.source !== "tool" && grant.scope !== "once" && permits(grant, "read"))
      .map((grant) => grant.path)
  }

  /** Persistent explicit write roots for newly launched processes. */
  export async function processWriteRoots(sessionID: string) {
    const record = await state(sessionID)
    return record.grants.filter((grant) => grant.scope !== "once" && permits(grant, "write")).map((grant) => grant.path)
  }

  /** The session's owned scratch directory: caches, staged downloads, tool
   * side outputs. Never a user folder, so callers may create files freely. */
  export async function workspace(sessionID: string) {
    const record = await ensure(sessionID)
    return SessionWorkspace.touch(sessionID).then((value) => value.scratchRoot)
  }

  /** Connected folders the user can work in directly: durable read/write roots
   * they attached, newest first. Project-owned and scratch grants are not
   * candidates; the former is an opaque managed root for app projects. */
  export function workingRootCandidates(record: Pick<State, "grants">) {
    return record.grants
      .filter(
        (grant) =>
          (grant.source === "api" || grant.source === "permission" || grant.source === "parent") &&
          grant.scope !== "once" &&
          permits(grant, "write"),
      )
      .toSorted((left, right) => right.time.created - left.time.created)
  }

  /**
   * Where relative tool paths resolve. An explicit choice wins while its grant
   * stays active and falls back to scratch once revoked, never to a folder the
   * user did not choose. Without a choice, the single connected read/write
   * folder is the working directory (the newest one when several are
   * connected), and scratch remains the default for projects with none.
   */
  export function resolveToolDirectory(record: Pick<State, "grants" | "workingRoot">, scratch: string) {
    const candidates = workingRootCandidates(record)
    if (record.workingRoot === "scratch") return scratch
    if (record.workingRoot) {
      const chosen = candidates.find((grant) => grant.path === record.workingRoot)
      return chosen ? chosen.path : scratch
    }
    return candidates[0]?.path ?? scratch
  }

  /** The directory relative tool paths resolve against: the working folder
   * when there is one, otherwise scratch. Storage-only callers keep using
   * `workspace()`, which never points at a user folder. */
  export async function toolDirectory(sessionID: string) {
    const record = await state(sessionID)
    const scratch = await SessionWorkspace.touch(sessionID).then((value) => value.scratchRoot)
    return resolveToolDirectory(record, scratch)
  }

  /** Pin or release the session's working directory. A path must name an
   * active connected read/write folder; `null` returns to automatic. */
  export async function setWorkingRoot(sessionID: string, value: WorkingRoot | null) {
    const current = await state(sessionID)
    const next = value === null || value === "scratch" ? value : await canonical(value)
    if (typeof next === "string" && next !== "scratch") {
      const allowed = workingRootCandidates(current).some((grant) => grant.path === next)
      if (!allowed) throw new DeniedError({ sessionID, path: next, access: "write" })
    }
    await Storage.update<State>(key(sessionID), (draft) => {
      if (next === null) delete draft.workingRoot
      else draft.workingRoot = next
      draft.revision++
    })
    const signal = await AuthoritySignal.publish({
      kind: "filesystem",
      projectID: current.projectID,
      sessionID,
      scope: "session",
    })
    await AuthoritySignal.settle(signal.revision)
    return snapshot(sessionID)
  }

  export async function revoke(sessionID: string, grantID: string) {
    return AuthoritySignal.exclusive(async () => {
      const current = await state(sessionID)
      // A path of this run is not in any record and ends with the process.
      const target = current.grants.find((item) => item.id === grantID && item.source !== "run")
      if (!target) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
      const revoked = Date.now()
      if (target.source === "tool") {
        const record = await Storage.update<State>(key(sessionID), (draft) => {
          const grant = draft.grants.find((item) => item.id === grantID && item.source === "tool")
          if (!grant) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
          grant.time.revoked = revoked
        })
        return record.grants.find((item) => item.id === grantID)!
      }
      if (target.scope === "installation") {
        const record = await Storage.update<InstallationState>(installationKey, (draft) => {
          const grant = draft.grants.find((item) => item.id === grantID)
          if (!grant) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
          grant.time.revoked = revoked
          draft.revision++
        })
        const grant = record.grants.find((item) => item.id === grantID)!
        await changed(sessionID, Instance.project.id, grant)
        return grant
      }
      if (target.scope === "project") {
        const record = await Storage.update<ProjectState>(projectKey(), (draft) => {
          assertProject(sessionID, ProjectState.parse(draft))
          const grant = draft.grants.find((item) => item.id === grantID)
          if (!grant) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
          grant.time.revoked = revoked
          draft.revision++
        })
        const grant = record.grants.find((item) => item.id === grantID)!
        await changed(sessionID, Instance.project.id, grant)
        return grant
      }
      const record = await Storage.update<State>(key(sessionID), (draft) => {
        const grant = draft.grants.find((item) => item.id === grantID)
        if (!grant) throw new Storage.NotFoundError({ message: `Filesystem grant not found: ${grantID}` })
        grant.time.revoked = revoked
        draft.revision++
      })
      const grant = record.grants.find((item) => item.id === grantID)!
      await changed(sessionID, Instance.project.id, grant)
      return grant
    })
  }

  export async function remove(sessionID: string) {
    return AuthoritySignal.exclusive(async () => {
      const record = await read(sessionID).catch((error) => {
        if (Storage.NotFoundError.isInstance(error)) return
        throw error
      })
      if (record) await ensure(sessionID)
      await Storage.remove(key(sessionID))
      await FileWatcher.unwatchSession(sessionID).catch(() => {})
      return AuthoritySignal.publish({
        kind: "filesystem",
        projectID: Instance.project.id,
        sessionID,
        scope: "session",
      })
    })
  }

  /** Move the scratch folder of a removed session to the trash. Call this after the
   * processes of the session have stopped: Windows does not move a folder in use. */
  export async function discard(sessionID: string) {
    const workspace = await SessionWorkspace.get(sessionID).catch((error) => {
      if (Storage.NotFoundError.isInstance(error)) return
      throw error
    })
    if (workspace) await SessionWorkspace.trash(sessionID)
  }

  /** Move stale orphan scratch into recoverable trash and purge trash only
   * after the workspace retention window. */
  export async function sweep() {
    await SessionWorkspace.sweep()
  }
}
