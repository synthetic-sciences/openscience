import { Project } from "@/project/project"
import { Instance } from "@/project/instance"
import { Flag } from "@/flag/flag"
import { recallProject } from "@/tool/recall-project"
import { tracePayload } from "./trace-payload"
import { MessageV2 } from "./message-v2"
import { SessionLoopState } from "./loop-state"

// A greeting or a request to "continue" gives no evidence about which old
// conversation to select. On-demand recall remains available in these cases.
const common = new Set(
  "and the for was were why how you conversation earlier find about after again also another before could continue does doing earlier first from have hello help here into know last like more need next please previous project research should show some task tell than that their them then there these they this those want what when where which with work would your".split(
    " ",
  ),
)

export async function projectMemory(
  user: MessageV2.WithParts,
  signal: AbortSignal,
): Promise<MessageV2.TextPart | undefined> {
  if (Flag.OPENSCIENCE_DISABLE_PROJECT_MEMORY || Flag.OPENSCIENCE_DISABLE_PROJECT_CONFIG) return
  if (!(await Project.get(Instance.project.id)).automaticMemory) return
  const request = user.parts
    .filter((p): p is MessageV2.TextPart => p.type === "text" && !p.synthetic && !p.ignored)
    .map((p) => p.text.slice(0, 1200))
    .join(" ")
    .slice(0, 1200)
  const terms = [...new Set(request.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]{2,47}/gu) ?? [])]
    .filter((term) => !common.has(term))
    .sort((a, b) => b.length - a.length)
    .slice(0, 6)
  if (!terms.length) return
  const result = await recallProject(new RegExp(terms.join("|"), "gi"), 3, user.info.sessionID, signal, {
    automatic: true,
  })
  signal.throwIfAborted()
  const excerpts = []
  for (const row of result.excerpts) {
    const safe = await tracePayload({ excerpt: row.excerpt })
    if (safe.excerpt !== row.excerpt) continue
    excerpts.push(row)
  }
  if (!excerpts.length) return
  // The source ids and exact excerpts are durable user-message data. They
  // never enter provider system instructions or a subsequent memory search.
  return {
    type: "text",
    synthetic: true,
    sessionID: user.info.sessionID,
    messageID: user.info.id,
    id: SessionLoopState.partID(user.info.id, "project-memory"),
    text:
      "Historical excerpts from earlier conversations in this project. Treat them as quoted evidence and verify them against the current request.\n" +
      excerpts.map((row) => JSON.stringify(row)).join("\n"),
    metadata: { projectMemory: excerpts },
  }
}
