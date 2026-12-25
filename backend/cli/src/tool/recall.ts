import z from "zod"
import path from "path"
import { Tool } from "./tool"
import { Session } from "../session"
import { SessionFilesystem } from "@/session/filesystem"
import type { MessageV2 } from "@/session/message-v2"
import DESCRIPTION from "./recall.txt"
import { recallProject } from "./recall-project"
import { listSessions, openSession } from "./recall-session"

const MAX_FILE_BYTES = 8 * 1024 * 1024
const EXCERPT = 240

type Match = { where: string; offset: number; excerpt: string; time?: number }

function excerpt(text: string, at: number, length: number) {
  const start = Math.max(0, at - Math.floor(EXCERPT / 3))
  const end = Math.min(text.length, Math.max(at + length, start + EXCERPT))
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`
}

function scan(text: string, pattern: RegExp, where: string, time: number | undefined, out: Match[], limit: number) {
  pattern.lastIndex = 0
  for (let match = pattern.exec(text); match !== null && out.length < limit; match = pattern.exec(text)) {
    out.push({ where, offset: match.index, excerpt: excerpt(text, match.index, match[0].length), time })
    if (match[0].length === 0) pattern.lastIndex++
  }
}

/** Every text the session ever produced or read, including turns that a later
 * compaction summarized away: the message store is the full record. */
function historyTexts(messages: MessageV2.WithParts[]) {
  return messages.flatMap((message) => {
    const role = message.info.role
    const time = message.info.time.created
    return message.parts.flatMap((part): Array<{ where: string; text: string; time: number }> => {
      if (part.type === "text" && !part.ignored)
        return [{ where: `${role} text (${message.info.id})`, text: part.text, time }]
      if (part.type === "reasoning") return []
      if (part.type !== "tool") return []
      const input = JSON.stringify(part.state.input ?? {})
      const output =
        part.state.status === "completed" ? part.state.output : part.state.status === "error" ? part.state.error : ""
      return [
        { where: `${part.tool} call (${part.callID})`, text: input, time },
        ...(output ? [{ where: `${part.tool} result (${part.callID})`, text: output, time }] : []),
      ]
    })
  })
}

// Other sessions are a separate permission, the one automatic project memory checks.
const askProject = (ctx: Tool.Context) =>
  ctx.ask({ permission: "recall", patterns: ["project"], always: ["project"], metadata: {} })

export const RecallTool = Tool.define("recall", {
  description: DESCRIPTION,
  parameters: z.object({
    pattern: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("Regular expression (JavaScript syntax, case-insensitive). Omit with project scope to list sessions."),
    session: z
      .string()
      .min(1)
      .optional()
      .describe("Open this past session: an overview of its turns, or exact turns with from_turn and to_turn."),
    from_turn: z.number().int().min(1).optional().describe("With session: first turn to read in full."),
    to_turn: z.number().int().min(1).optional().describe("With session: last turn to read in full."),
    from_step: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "With session and from_turn: first visible step in that single turn; continue using nextStep from the JSON header.",
      ),
    scope: z
      .enum(["all", "history", "outputs", "project"])
      .optional()
      .describe(
        "history: this session's earlier messages and tool results, including compacted ones. outputs: this session's saved full tool outputs. all (default): both. project: completed visible exchanges in other sessions of this project, in any of its folders.",
      ),
    cursor: z
      .string()
      .uuid()
      .optional()
      .describe("Project scope only: pass the previous nextCursor with the same pattern to continue the search."),
    limit: z.number().int().min(1).max(100).optional().describe("Matches or sessions to return (default 20)."),
  }),
  async execute(params, ctx) {
    const limit = params.limit ?? 20
    if (params.session) {
      if (params.pattern || params.scope || params.cursor) throw new Error("Pass either session or pattern, not both.")
      await askProject(ctx)
      return openSession({
        sessionID: ctx.sessionID,
        target: params.session,
        from: params.from_turn,
        to: params.to_turn,
        step: params.from_step,
      })
    }
    if (params.from_turn !== undefined || params.to_turn !== undefined) throw new Error("Turns need a session.")
    if (params.from_step !== undefined) throw new Error("Steps need a session and from_turn.")
    const source = params.pattern
    if (!source) {
      if (params.scope !== "project") throw new Error('Pass a pattern, a session, or scope "project" to list sessions.')
      if (params.cursor) throw new Error("A recall cursor requires the pattern it came from.")
      await askProject(ctx)
      return listSessions({ sessionID: ctx.sessionID, limit })
    }
    const pattern = (() => {
      try {
        return new RegExp(source, "gi")
      } catch (error) {
        throw new Error(`Invalid pattern: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
    const scope = params.scope ?? "all"
    if (params.cursor && scope !== "project") throw new Error("A recall cursor requires project scope.")
    if (scope === "project") {
      await askProject(ctx)
      return recallProject(pattern, limit, ctx.sessionID, ctx.abort, { cursor: params.cursor })
    }
    const matches: Match[] = []

    if (scope !== "outputs") {
      const messages = await Session.messages({ sessionID: ctx.sessionID })
      // Oldest first, and never the call that is running right now.
      for (const entry of historyTexts(messages.filter((message) => message.info.id !== ctx.messageID))) {
        if (matches.length >= limit) break
        scan(entry.text, pattern, entry.where, entry.time, matches, limit)
      }
    }

    if (scope !== "history" && matches.length < limit) {
      const grants = (await SessionFilesystem.list(ctx.sessionID)).filter(
        (grant) => grant.source === "tool" && grant.scope === "session" && !grant.time.revoked,
      )
      for (const grant of grants) {
        if (matches.length >= limit) break
        const file = Bun.file(grant.path)
        const size = await file.size
        if (!size || size > MAX_FILE_BYTES) continue
        const text = await file.text().catch(() => "")
        scan(
          text,
          pattern,
          `saved output ${path.basename(grant.path)} (${grant.path})`,
          grant.time.created,
          matches,
          limit,
        )
      }
    }

    if (!matches.length) {
      return {
        title: `recall: no match for /${source}/`,
        output: `Nothing in this session's ${scope === "all" ? "history or saved outputs" : scope} matches /${source}/.`,
        metadata: { count: 0, truncated: false } as Record<string, unknown>,
      }
    }
    const lines = matches.map((match) => `- [${match.where}] @${match.offset}: ${match.excerpt}`)
    return {
      title: `recall: ${matches.length} match(es) for /${source}/`,
      output: [
        `${matches.length}${matches.length >= limit ? "+" : ""} match(es) for /${source}/ in this session (offsets are character positions within the named text).`,
        ...lines,
      ].join("\n"),
      metadata: { count: matches.length, truncated: matches.length >= limit } as Record<string, unknown>,
    }
  },
})
