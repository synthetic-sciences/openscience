import { Log } from "@/util/log"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session"
import { SessionPrompt } from "@/session/prompt"

/** Delivering a detached result back to the session that asked for it.
 *
 * Work that outlives the turn which started it — a background worker, a
 * compute job — has no call left to return into. Its result arrives as a
 * synthetic user message and the loop answers that message, so the lead reads
 * the outcome instead of polling for it. */
export namespace SessionWake {
  const log = Log.create({ service: "session.wake" })

  export type Source = "compute" | "worker" | "study"

  /** Part metadata that tells a client the message is the runtime reporting
   * back, not a request: it folds into the turn it continues as one line
   * reading `label`, instead of opening a turn of its own. */
  export function marker(source: Source, label: string) {
    return { "openscience.wake": { source, label } }
  }

  /** Part metadata with the line that the chat shows under its last answer, for a
   * report that stays unread until the person writes again. */
  function waiting(notice: string) {
    return { "openscience.waiting": notice }
  }

  /** Whether a message is a report that waits for the person. */
  export function waits(message: MessageV2.WithParts) {
    return message.parts.some((part) => part.type === "text" && !!part.metadata?.["openscience.waiting"])
  }

  /** The settings of the turn a wake continues. A report is not a new request,
   * so it carries the newest user message's effort, delegation settings
   * (autonomy, worker model), tools and system context. Left off, the loop
   * read the wake as a message with defaults for the rest of the run: the
   * lead's autonomy fell from autonomous to balanced (so it asked a "user"
   * that the headless run answered for it), and every later worker ran on the
   * lead's own model instead of the configured worker model. The deadline is
   * not copied: the budget unit anchors it to the message that set it. */
  export async function inherited(sessionID: string) {
    for await (const item of MessageV2.stream(sessionID)) {
      if (item.info.role !== "user") continue
      const user = item.info
      return {
        effort: user.effort,
        delegation: user.delegation,
        delegationSettings: user.delegationSettings,
        tools: user.tools,
        system: user.system,
        variant: user.variant,
        tier: user.tier,
        context: user.context,
      }
    }
    return {}
  }

  /** Whether the agent has answered a message. One reply answers all the
   * messages that came before it, and names the newest. */
  export function answered(messages: { info: { role: string; parentID?: string } }[], id: string) {
    return messages.some((item) => item.info.role === "assistant" && (item.info.parentID ?? "") >= id)
  }

  /** Run the session's loop until it has answered this message, or until the
   * person stops the session. `stops` is the count from before the message. */
  export async function answer(
    input: { sessionID: string; messageID: string },
    stops = SessionPrompt.stops(input.sessionID),
  ) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (SessionPrompt.stops(input.sessionID) !== stops) return false
      await SessionPrompt.loopUnlessStopped(input.sessionID, stops).catch(() => undefined)
      const messages = await Session.messages({ sessionID: input.sessionID })
      if (answered(messages, input.messageID)) return true
    }
    return false
  }

  /** Write the message, then make sure a loop answers it: a wake that lands as
   * the session's turn is ending can slip past that loop's final read, so run
   * the loop again until the message has a reply. With `wait`, or when no turn
   * can start, the report stays for the person's next message. */
  export async function deliver(input: {
    sessionID: string
    agent: string
    model: { providerID: string; modelID: string }
    variant?: string
    text: string
    describe: string
    source?: Source
    label?: string
    /** What the chat tells the person about a report that waits. */
    notice?: string
    wait?: boolean
  }) {
    const stops = SessionPrompt.stops(input.sessionID)
    const settings = await inherited(input.sessionID)
    const notice =
      input.notice ?? `${input.label ?? "A report from background work has arrived"}. The agent has not read it yet.`
    const metadata = {
      ...(input.source ? marker(input.source, input.label ?? input.describe) : {}),
      ...(input.wait ? waiting(notice) : {}),
    }
    const message = await SessionPrompt.prompt({
      sessionID: input.sessionID,
      agent: input.agent,
      model: input.model,
      ...settings,
      variant: input.variant ?? settings.variant,
      noReply: true,
      parts: [
        {
          type: "text",
          synthetic: true,
          text: input.text,
          ...(Object.keys(metadata).length ? { metadata } : {}),
        },
      ],
    })
    if (input.wait) return
    if (await answer({ sessionID: input.sessionID, messageID: message.info.id }, stops)) return
    // The person stopped the chat, and knows that it waits.
    if (SessionPrompt.stops(input.sessionID) !== stops) return
    // The message also has an empty text part of its own.
    const part = message.parts.find((part) => part.type === "text" && part.text === input.text)
    if (part?.type === "text") await Session.updatePart({ ...part, metadata: { ...part.metadata, ...waiting(notice) } })
    log.warn("a detached completion was recorded but the session did not answer it", {
      sessionID: input.sessionID,
      what: input.describe,
    })
  }

  /** The model and agent of the turn a tool call belongs to, for a wake sent
   * after that turn has ended. */
  export async function origin(input: { sessionID: string; messageID: string; agent: string; variant?: unknown }) {
    const message = await MessageV2.get({ sessionID: input.sessionID, messageID: input.messageID })
    if (message.info.role !== "assistant") return undefined
    return {
      sessionID: input.sessionID,
      agent: input.agent,
      model: { providerID: message.info.providerID, modelID: message.info.modelID },
      variant: typeof input.variant === "string" ? input.variant : undefined,
    }
  }
}
