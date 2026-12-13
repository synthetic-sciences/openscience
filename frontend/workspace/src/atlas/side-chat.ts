import type { Message, OpenScienceClient, Part, Session } from "@synsci/sdk/v2/client"
import { isContinuationCarrier } from "@synsci/ui/session-turn-carrier"

// A parentID denotes a delegated, read-only worker. A stable root ID lets
// windows discover the same companion and use the server's create lock.
const prefix = "ses_side_"

export function sideChatID(primary?: string) {
  if (!primary || !/^ses_[a-zA-Z0-9_-]+$/.test(primary) || primary.startsWith(prefix)) return
  return prefix + primary.slice(4)
}

export function mainChatID(id?: string) {
  if (!id?.startsWith(prefix)) return
  const parent = "ses_" + id.slice(prefix.length)
  return sideChatID(parent) === id ? parent : undefined
}

// Render the link locally. The parent’s title may change and never belongs
// in the side conversation’s model context or saved transcript.
export function sideChatTitle(chat: Session, lookup: (id: string) => Session | undefined) {
  const parent = mainChatID(chat.id)
  if (!parent || chat.parentID || chat.workspace !== "isolated") return chat.title
  if (chat.title !== "Side chat" && chat.title !== "Side chat · " + parent.slice(-6)) return chat.title
  const main = lookup(parent)
  if (
    !main ||
    main.id !== parent ||
    main.parentID ||
    main.projectID !== chat.projectID ||
    main.directory !== chat.directory ||
    main.time.archived
  )
    return "Side chat"
  const title = main.title?.trim()
  return title ? "Side chat · " + title : "Side chat"
}

export type ChatScope = {
  primary: string
  id: string
  projectID: string
  directory: string
}

export class SubagentChat extends Error {
  constructor(readonly parentID: string) {
    super("Subagent conversation")
  }
}

function inScope(session: Session | undefined, scope: ChatScope, id: string): session is Session {
  return (
    !!session &&
    session.id === id &&
    session.projectID === scope.projectID &&
    session.directory === scope.directory &&
    !session.time.archived
  )
}

export function belongsToChat(session: Session | undefined, scope: ChatScope, id: string) {
  return inScope(session, scope, id) && !session.parentID && (id === scope.primary || session.workspace === "isolated")
}

export async function checkChat(client: OpenScienceClient, scope: ChatScope) {
  if (!scope.projectID || !scope.directory || scope.id !== sideChatID(scope.primary))
    throw new Error("Invalid conversation")
  const parent = await client.session.get({ sessionID: scope.primary })
  if (!inScope(parent.data, scope, scope.primary)) throw new Error("Conversation unavailable")
  if (parent.data.parentID) throw new SubagentChat(parent.data.parentID)
  const result = await client.session.get({ sessionID: scope.id }, { throwOnError: false })
  if (result.response?.status === 404) return false
  if (!belongsToChat(result.data, scope, scope.id)) throw new Error("Side chat unavailable")
  return true
}

export async function createChat(client: OpenScienceClient, scope: ChatScope) {
  const result = await client.session.create({
    id: scope.id,
    workspace: "isolated",
    title: "Side chat",
  })
  if (!belongsToChat(result.data, scope, scope.id)) throw new Error("Side chat unavailable")
}

export function chatText(id: string, message: Message, parts: Part[]) {
  if (message.sessionID !== id) return ""
  if (message.role === "user" ? isContinuationCarrier(message, parts) : message.summary) return ""
  return parts
    .flatMap((part) =>
      part.sessionID === id && part.messageID === message.id && part.type === "text" && !part.ignored && !part.synthetic
        ? [part.text]
        : [],
    )
    .join("\n\n")
}
