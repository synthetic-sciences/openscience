import type { MessageV2 } from "../session/message-v2"
import { Session } from "../session"

export type TaskGrade = "passed" | "failed"

export function skillLoad(part: MessageV2.ToolPart) {
  if (part.tool !== "skill" || part.state.status !== "completed") return
  const metadata = part.state.metadata
  if (!metadata || typeof metadata.name !== "string" || !metadata.name) return
  // Older completed loads carried the skill directory before content hashes
  // were introduced. Discovery results use an empty directory.
  if (
    !(typeof metadata.contentHash === "string" && metadata.contentHash) &&
    !(typeof metadata.dir === "string" && metadata.dir)
  )
    return
  return { name: metadata.name, repeated: metadata.alreadyLoaded === true }
}

export async function skillActivity(roots: string[], grades: Record<string, TaskGrade> = {}) {
  const selected = new Set(roots)
  if (!selected.size || selected.size !== roots.length) throw new Error("Select distinct task roots.")
  if (Object.keys(grades).some((id) => !selected.has(id))) throw new Error("A grade refers to an unselected task.")
  const seen = new Set<string>()
  const skills = new Map<
    string,
    { loads: number; repeats: number; tasks: number; passed: number; failed: number; ungraded: number }
  >()
  const pairs = new Map<string, { skills: string[]; tasks: number }>()
  let discoveries = 0
  let errors = 0
  let unfinished = 0
  for (const root of roots) {
    const pending = [root]
    const used = new Set<string>()
    while (pending.length) {
      const id = pending.pop()!
      if (seen.has(id)) throw new Error("Selected task trees overlap. Select each root only once.")
      seen.add(id)
      await Session.assertDirectory(id)
      const messages = await Session.messages({ sessionID: id })
      for (const message of messages) {
        for (const part of message.parts) {
          if (part.type !== "tool" || part.tool !== "skill") continue
          if (part.state.status === "error") {
            errors++
            continue
          }
          if (part.state.status !== "completed") {
            unfinished++
            continue
          }
          const load = skillLoad(part)
          if (!load) {
            discoveries++
            continue
          }
          const row = skills.get(load.name) ?? { loads: 0, repeats: 0, tasks: 0, passed: 0, failed: 0, ungraded: 0 }
          if (load.repeated) row.repeats++
          else row.loads++
          skills.set(load.name, row)
          used.add(load.name)
        }
      }
      for (const child of await Session.children(id)) pending.push(child.id)
    }
    const names = [...used].sort()
    for (const [index, name] of names.entries()) {
      const item = skills.get(name)!
      item.tasks++
      item[grades[root] ?? "ungraded"]++
      for (const other of names.slice(index + 1)) {
        const pair = [name, other]
        const key = JSON.stringify(pair)
        const value = pairs.get(key) ?? { skills: pair, tasks: 0 }
        value.tasks++
        pairs.set(key, value)
      }
    }
  }
  return {
    tasks: selected.size,
    sessions: seen.size,
    discoveries,
    errors,
    unfinished,
    skills: [...skills].sort(([a], [b]) => a.localeCompare(b)).map(([name, row]) => ({ name, ...row })),
    together: [...pairs.values()].sort(
      (a, b) => b.tasks - a.tasks || a.skills[0].localeCompare(b.skills[0]) || a.skills[1].localeCompare(b.skills[1]),
    ),
  }
}
