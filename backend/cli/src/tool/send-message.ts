import z from "zod"
import { Tool } from "./tool"
import { Config } from "@/config/config"
import { Session } from "@/session"
import { SessionLoopState } from "@/session/loop-state"
import { MessageV2 } from "@/session/message-v2"
import { SessionPrompt } from "@/session/prompt"
import { SessionWake } from "@/session/wake"
import { Log } from "@/util/log"
import DESCRIPTION from "./send-message.txt"

const log = Log.create({ service: "tool.send-message" })

/** Messages one agent may send for one request, so that agents that answer
 * each other come to an end. */
const LIMIT = 20

/** How long a subagent waits for its answer. After that it ends with the
 * question in its report, and the parent can continue it with the answer. */
const WAIT = 5 * 60_000

/** Whether the parent is in a task call that returns only with this subagent's report. */
async function blocked(parentID: string, childID: string) {
  for await (const item of MessageV2.stream(parentID)) {
    if (item.info.role !== "assistant") continue
    return item.parts.some(
      (part) =>
        part.type === "tool" &&
        part.tool === "task" &&
        part.state.status === "running" &&
        (part.state.metadata?.sessionId === childID || part.state.input.task_id === childID),
    )
  }
  return false
}

function envelope(input: { from: string; reply?: string | false; message: string; subagent: boolean }) {
  return [
    `<agent-message from="${input.from}">`,
    input.message,
    "</agent-message>",
    "This message is from another agent of this task, not from the user. Continue your work with it.",
    ...(input.reply ? [`If it needs a reply, use send_message with to="${input.reply}".`] : []),
    ...(input.subagent
      ? ["Only your last answer is returned as your report: if you already gave the report, give it again in full."]
      : []),
  ].join("\n")
}

/** Wake a parent that ended its turn and waits for its background subagents. */
async function wake(input: { sessionID: string; text: string; label: string; abort: AbortSignal }) {
  for await (const item of MessageV2.stream(input.sessionID)) {
    if (item.info.role !== "user") continue
    const user = item.info
    // Stop on the parent stops its subagents too: do not start it again.
    input.abort.throwIfAborted()
    void SessionPrompt.detached(() =>
      SessionWake.deliver({
        sessionID: input.sessionID,
        agent: user.agent,
        model: user.model,
        text: input.text,
        describe: "message from a subagent",
        source: "worker",
        label: input.label,
      }),
    ).catch((error) => log.error("a subagent's message could not wake its parent", { error }))
    return true
  }
  return false
}

export const SendMessageTool = Tool.define("send_message", {
  description: DESCRIPTION.trim(),
  parameters: z.object({
    to: z.string().describe('"parent", or the task id of a subagent (ses_...). "list" shows who you can reach.'),
    message: z.string().trim().min(1).max(8_000).describe("The message, complete in itself"),
    wait: z
      .boolean()
      .optional()
      .describe('Only with to="parent": wait up to 5 minutes for the answer, when you cannot work without it.'),
  }),
  async execute(params, ctx) {
    const self = await Session.get(ctx.sessionID)
    const parent = self.parentID ? await Session.get(self.parentID) : undefined
    // The user switches each direction on or off in Settings.
    const allowed = (await Config.get()).experimental?.agent_messages ?? {}
    const own = allowed.to_subagent ? await Session.children(self.id) : []
    const siblings =
      parent && allowed.between_subagents
        ? (await Session.children(parent.id)).filter((item) => item.id !== self.id)
        : []
    const up = allowed.to_parent ? parent : undefined
    const refuse = (reason: string) => ({
      title: "not sent",
      metadata: { sent: false },
      output: [
        `Not sent: ${reason}`,
        "You can reach:",
        ...(up ? ["- parent"] : []),
        ...[...own, ...siblings]
          .filter((item) => SessionPrompt.activeController(item.id))
          .map((item) => `- ${item.id}: ${item.title}`),
      ].join("\n"),
    })

    const target = params.to === "parent" ? up : [...own, ...siblings].find((item) => item.id === params.to.trim())
    if (!target)
      return refuse(
        params.to === "list" ? "this is the list." : `there is no agent "${params.to}" that you can write to.`,
      )

    const sent = SessionLoopState.epochMessages(ctx.messages)
      .flatMap((message) => message.parts)
      .filter(
        (part) =>
          part.type === "tool" &&
          part.tool === "send_message" &&
          part.state.status === "completed" &&
          part.state.metadata?.sent === true,
      ).length
    if (sent >= LIMIT)
      return refuse(`you reached the limit of ${LIMIT} messages for this request. Finish with what you have.`)

    const wait = params.wait === true && target.id === parent?.id
    if (wait && (!allowed.to_subagent || (await blocked(target.id, self.id))))
      return refuse(
        "your parent cannot answer before you end. End now and put the question in your final answer: your parent can continue you with the answer.",
      )

    const down = target.parentID === self.id
    const from = down ? "your parent agent" : `subagent ${self.id}`
    const text = envelope({
      from,
      reply: down
        ? allowed.to_parent && "parent"
        : (target.id === parent?.id ? allowed.to_subagent : allowed.between_subagents) && self.id,
      message: params.message,
      subagent: Boolean(target.parentID),
    })
    const label = `Message from ${down ? "the parent agent" : `subagent "${self.title}"`}: ${params.message}`
    const delivered =
      (await SessionPrompt.tell({ sessionID: target.id, text, metadata: SessionWake.marker("worker", label) })) ||
      // Only the main agent may be woken: a subagent that ended has given its report.
      (target.id === parent?.id &&
        !target.parentID &&
        (await wake({ sessionID: target.id, text, label, abort: ctx.abort })))
    if (!delivered)
      return refuse(
        down
          ? "this agent does not work now. If you have just started it, send the message again after your next step. If it has ended, call task with its task_id."
          : "this agent does not work now.",
      )
    const title = target.id === parent?.id ? "to the parent agent" : `to "${target.title}"`
    const metadata = { sent: true, sessionId: target.id }
    if (wait) {
      ctx.metadata({ title: `${title}, waiting for the answer`, metadata })
      const answered = await SessionPrompt.heard({ sessionID: self.id, abort: ctx.abort, timeout: WAIT })
      return {
        title,
        metadata,
        output: answered
          ? "Sent. A message arrived: read it below. If it is not your answer, do what it says and ask again if you still need the answer."
          : "Sent, but no answer came in time. If you cannot work without it, end now and put the question in your final answer: your parent can continue you with the answer.",
      }
    }
    return {
      title,
      metadata,
      output: "Sent. The agent reads it in its next step. Continue your own work; do not wait for a reply.",
    }
  },
})
