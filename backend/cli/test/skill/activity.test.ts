import { expect, test } from "bun:test"
import { Identifier } from "../../src/id/id"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { skillActivity } from "../../src/skill/activity"
import { tmpdir } from "../fixture/fixture"

test("a graded task counts first loads, repeated receipts, discoveries and worker co-use separately", async () => {
  await using project = await tmpdir({ git: true })
  await Instance.provide({
    directory: project.path,
    fn: async () => {
      const root = await Session.create({ title: "private research question" })
      const child = await Session.create({ parentID: root.id })
      const ungraded = await Session.create({})
      async function save(sessionID: string, metadata: Record<string, unknown>) {
        const message = await Session.updateMessage({
          id: Identifier.ascending("message"),
          sessionID,
          parentID: Identifier.ascending("message"),
          role: "assistant",
          agent: "research",
          mode: "research",
          providerID: "fixture",
          modelID: "fixture",
          time: { created: 1, completed: 2 },
          path: { cwd: project.path, root: project.path },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: "stop",
        })
        await Session.updatePart({
          id: Identifier.ascending("part"),
          callID: "fixture",
          messageID: message.id,
          sessionID,
          tool: "skill",
          type: "tool",
          state: {
            status: "completed",
            input: { query: "private request" },
            output: "private contents",
            title: "private title",
            metadata,
            time: { start: 1, end: 2 },
          },
        })
      }
      await save(root.id, { name: "private search text", dir: "", matches: ["graphs"] })
      await save(root.id, { name: "graphs", contentHash: "fixture-hash", dir: "private path" })
      await save(root.id, { name: "graphs", contentHash: "fixture-hash", alreadyLoaded: true })
      await save(child.id, { name: "tables", dir: "legacy saved skill directory" })
      await save(ungraded.id, { name: "graphs", contentHash: "fixture-hash" })
      const report = await skillActivity([root.id, ungraded.id], { [root.id]: "passed" })
      expect(report).toEqual({
        tasks: 2,
        sessions: 3,
        discoveries: 1,
        errors: 0,
        unfinished: 0,
        skills: [
          { name: "graphs", loads: 2, repeats: 1, tasks: 2, passed: 1, failed: 0, ungraded: 1 },
          { name: "tables", loads: 1, repeats: 0, tasks: 1, passed: 1, failed: 0, ungraded: 0 },
        ],
        together: [{ skills: ["graphs", "tables"], tasks: 1 }],
      })
      expect(JSON.stringify(report)).not.toContain("private")
      await expect(skillActivity([root.id, child.id])).rejects.toThrow("overlap")
      await expect(skillActivity([root.id], { [ungraded.id]: "failed" })).rejects.toThrow("unselected")
    },
  })
})
