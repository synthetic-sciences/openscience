// The app's list of requests waiting for the person, kept true to what the
// backend still waits on. A request whose withdrawal never arrived (or arrived
// late) must not stay live: the first one is the card shown, and a dead one
// would hide the next request behind it and take clicks that answer nothing.

type ToolPartLike = { type: string; callID?: string; messageID?: string; state?: { status?: string } }
type Raised = { id: string; tool?: { messageID?: string; callID: string } }

// A request belongs to the call of its message: providers may reuse call ids across messages.
const raisedBy = (item: Raised, callID: string, messageID?: string) =>
  item.tool?.callID === callID &&
  (messageID === undefined || item.tool.messageID === undefined || item.tool.messageID === messageID)

/** The call a finished tool part settles: it cannot still be waiting for an answer. */
export function settledCall(part: ToolPartLike): string | undefined {
  if (part.type !== "tool" || !part.callID) return undefined
  const status = part.state?.status
  return status === "completed" || status === "error" ? part.callID : undefined
}

/** The list without the requests that call (of that message) raised; undefined when none were there. */
export function withoutCall<T extends Raised>(
  list: readonly T[] | undefined,
  callID: string,
  messageID?: string,
): T[] | undefined {
  if (!list?.some((item) => raisedBy(item, callID, messageID))) return undefined
  return list.filter((item) => !raisedBy(item, callID, messageID))
}

/** The list without one request; undefined when it was not there. */
export function withoutRequest<T extends Raised>(list: readonly T[] | undefined, id: string): T[] | undefined {
  if (!list?.some((item) => item.id === id)) return undefined
  return list.filter((item) => item.id !== id)
}

/** Whether the backend answered that nothing was waiting for this answer (it expired, or was answered). */
export function staleAnswer(result: { data?: unknown; error?: unknown } | undefined): boolean {
  return result?.data === false
}

type Lists = {
  permission: Record<string, readonly Raised[] | undefined>
  question: Record<string, readonly Raised[] | undefined>
}

/**
 * A tool part that finished drops what its call still had in the lists (both
 * kinds), in its session: applied on each part update. `set` stores a list
 * (the same items, fewer).
 */
export function settleRequests(
  store: Lists,
  set: (key: "permission" | "question", sessionID: string, list: any[]) => void,
  part: ToolPartLike & { sessionID: string },
) {
  const callID = settledCall(part)
  if (!callID) return
  for (const key of ["permission", "question"] as const) {
    const next = withoutCall(store[key][part.sessionID], callID, part.messageID)
    if (next) set(key, part.sessionID, next)
  }
}
