import type { Message, Part, Session, SessionStatus, ToolPart } from "@synsci/sdk/v2/client"

export type TaskSession = Pick<Session, "id" | "directory" | "projectID" | "title" | "time" | "parentID">
export type TaskData = {
  session: readonly TaskSession[]
  session_status: Record<string, SessionStatus>
  permission: Record<string, readonly unknown[]>
  question: Record<string, readonly unknown[]>
  message: Record<string, readonly Message[]>
  part: Record<string, readonly Part[]>
}

type Child = { session: TaskSession; depth: number }

/** Only parent links in the current chat's session graph grant access to a
 * row. A tool result may describe work but can never nominate a stop target. */
export function taskTree(sessions: readonly TaskSession[], rootID?: string, projectID?: string): Child[] {
  if (!rootID || rootID === "new") return []
  const root = sessions.find((session) => session.id === rootID)
  if (!root || root.time.archived || (projectID && root.projectID !== projectID)) return []
  const children = new Map<string, TaskSession[]>()
  for (const session of sessions) {
    if (
      !session.parentID ||
      session.time.archived ||
      session.projectID !== root.projectID ||
      session.directory !== root.directory
    )
      continue
    const group = children.get(session.parentID)
    if (group) group.push(session)
    else children.set(session.parentID, [session])
  }
  const seen = new Set([rootID])
  const tree: Child[] = []
  const collect = (id: string, depth: number) => {
    for (const session of children.get(id) ?? []) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      tree.push({ session, depth })
    }
  }
  collect(rootID, 0)
  for (const child of tree) collect(child.session.id, child.depth + 1)
  return tree
}

export function isRunning(status?: SessionStatus) {
  return status?.type === "busy" || status?.type === "retry" || status?.type === "compacting"
}

const label = (value: unknown) =>
  typeof value === "string"
    ? value
        .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180)
    : ""

const milliseconds = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

function assignments(data: TaskData, parent: string) {
  const latest = new Map<string, ToolPart>()
  for (const message of data.message[parent] ?? []) {
    if (message.role !== "assistant" || message.sessionID !== parent) continue
    for (const part of data.part[message.id] ?? []) {
      if (part.type !== "tool" || part.tool !== "task" || part.sessionID !== parent || part.messageID !== message.id)
        continue
      const id = "metadata" in part.state && part.state.metadata?.sessionId
      if (typeof id === "string" && (latest.get(id)?.id ?? "") < part.id) latest.set(id, part)
    }
  }
  return latest
}

function taskRow(data: TaskData, child: Child, assignment?: ToolPart) {
  const session = child.session
  const id = session.id
  const status = data.session_status[id]
  const running = isRunning(status)
  const call = assignment?.state
  const meta = call && "metadata" in call ? call.metadata : undefined
  const messages = data.message[id] ?? []
  const message = messages.findLast((item) => item.sessionID === id && item.role === "user")
  const last = messages.findLast((item) => item.sessionID === id && item.role === "assistant")
  const reply = last?.role === "assistant" && (!message || last.parentID === message.id) ? last : undefined
  // A completed Task tool can be just the dispatch receipt. Only the live
  // child status signals running work, and only a settled report has a duration.
  const started = milliseconds(meta?.startedAt) ?? (call && "time" in call ? call.time.start : undefined)
  const duration = milliseconds(meta?.durationMs)
  const resumed =
    message && started !== undefined && duration !== undefined && message.time.created > started + duration
  const start = (!resumed ? started : undefined) ?? message?.time.created ?? session.time.created
  const completed = reply?.time.completed
  const elapsed = running
    ? undefined
    : ((!resumed ? duration : undefined) ??
      (completed !== undefined && completed >= start ? completed - start : undefined))
  const outcome = !resumed ? meta?.outcome : undefined
  const state = () => {
    if (running) {
      if (data.permission[id]?.length) return "Needs approval"
      if (data.question[id]?.length) return "Waiting for input"
      if (status.type === "retry") return "Retrying"
      if (status.type === "compacting") return "Compacting"
      return "Running"
    }
    if ((!resumed && meta?.stopReason === "cancelled") || reply?.error?.name === "MessageAbortedError") return "Stopped"
    if (outcome === "error" || (!resumed && call?.status === "error") || reply?.error) return "Failed"
    if (outcome === "partial") return "Partial"
    if (outcome === "completed" || completed !== undefined) return "Completed"
    return "Idle"
  }
  return {
    id,
    parentID: session.parentID,
    projectID: session.projectID,
    directory: session.directory,
    depth: child.depth,
    title: label(call?.input.description) || label(session.title) || "Subagent task",
    status: state(),
    running,
    start,
    elapsed,
    // A resumed worker retains its session ID. Never carry a confirmation
    // over to a later assignment or user turn in the same child.
    key: JSON.stringify([
      id,
      session.parentID,
      session.projectID,
      session.directory,
      assignment?.id,
      message?.id,
      start,
    ]),
  }
}

export type TaskRow = ReturnType<typeof taskRow>

export function taskRows(tree: Child[], data: TaskData) {
  const parents = new Map<string, Map<string, ToolPart>>()
  return tree.map((child) => {
    const id = child.session.parentID!
    if (!parents.has(id)) parents.set(id, assignments(data, id))
    return taskRow(data, child, parents.get(id)?.get(child.session.id))
  })
}

export function elapsedLabel(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
