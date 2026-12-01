import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { ExecutionHistory } from "../../src/science/execution/history"
import { NotebookEvents } from "../../src/science/execution/events"
import { tmpdir } from "../fixture/fixture"

test("notebook events interleave with runs on one sequence and list after a cursor", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const sessionID = "ses_events"
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      await NotebookEvents.record(scope, sessionID, { actor: "person", kind: "restart", cause: "person" })
      const run = await ExecutionHistory.submit({
        sessionID,
        language: "python",
        environmentName: "analysis",
        kernelName: "python",
        code: "x = 1",
      })
      await NotebookEvents.record(scope, sessionID, {
        actor: "outside",
        kind: "edit",
        notebook: "a.ipynb",
        cellKey: "id:abc",
        changedLines: ["+x = 2"],
      })
      const all = await NotebookEvents.list(Instance.project.id, sessionID, 0)
      expect(all.map((event) => event.sequence)).toEqual([1, 3])
      expect(run.sequence).toBe(2)
      expect(all[1]).toMatchObject({ actor: "outside", kind: "edit", notebook: "a.ipynb" })
      expect(typeof all[0]!.at).toBe("number")
      expect((await NotebookEvents.list(Instance.project.id, sessionID, 1)).map((e) => e.sequence)).toEqual([3])
      expect(await NotebookEvents.list(Instance.project.id, sessionID, 3)).toEqual([])
    },
  })
})

test("event code lines are stored secret-redacted", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const sessionID = "ses_events_redact"
      const scope = { projectID: Instance.project.id, directory: Instance.directory }
      const value = ["sk", "live", "abcdef1234567890"].join("-")
      const secret = `api_key = "${value}"`
      await NotebookEvents.record(scope, sessionID, {
        actor: "outside",
        kind: "edit",
        firstLine: secret,
        changedLines: ["+" + secret, "+y = 2"],
      })
      const [event] = await NotebookEvents.list(Instance.project.id, sessionID, 0)
      const stored = JSON.stringify(event)
      expect(stored).not.toContain(value)
      expect(event!.firstLine).toContain("[REDACTED]")
      expect(event!.changedLines![1]).toBe("+y = 2")
    },
  })
})
