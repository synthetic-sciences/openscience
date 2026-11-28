import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { HarnessState } from "../../src/harness/state"
import { Instance } from "../../src/project/instance"
import { ExecutionHistory } from "../../src/science/execution/history"
import { Provenance } from "../../src/science/provenance/store"
import { Storage } from "../../src/storage/storage"
import { codeHash, parseCodeCells } from "../../src/science/notebook/cells"
import { NotebookDelivery } from "../../src/science/notebook/deliver"
import { NotebookSeen } from "../../src/science/notebook/seen"
import { executionSession, tmpdir } from "../fixture/fixture"

afterEach(() => HarnessState.reset())

const nb = (...sources: string[]) =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { language: "python", name: "python3" } },
    cells: sources.map((s, i) => ({ cell_type: "code", id: `c${i}`, source: [s], outputs: [], metadata: {} })),
  })

async function run(
  sessionID: string,
  code: string,
  actor: "person" | "agent",
  options: { cell?: number; finish?: boolean } = {},
) {
  const cell = options.cell ?? 0
  const record = await ExecutionHistory.submit({
    sessionID,
    language: "python",
    environmentName: "analysis",
    kernelName: "python",
    code,
    actor,
    notebook: "analysis.ipynb",
    cellKey: `id:c${cell}`,
    cellPosition: cell + 1,
    codeHash: codeHash(code),
  })
  if (options.finish !== false)
    await ExecutionHistory.complete(record, {
      status: "succeeded",
      completedAt: Date.now(),
      summaryLine: "printed 42",
      codeHash: codeHash(code),
    })
  return record
}

async function known(directory: string, sessionID: string) {
  const file = path.join(directory, "analysis.ipynb")
  await fs.writeFile(file, nb("x = 41"))
  await NotebookSeen.markKnown(sessionID, file, parseCodeCells(file, nb("x = 41")))
}

const journalRead = (key: unknown) =>
  Array.isArray(key) && (key[0] === "execution_history" || key[0] === "notebook_event")

test("delivery after agent runs reads only the new journal entries, never the provenance graph", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      await known(tmp.path, session.id)
      for (let i = 0; i < 30; i++) await run(session.id, `y = ${i}`, "agent")
      const told = await ExecutionHistory.lastSequence(Instance.project.id, session.id)
      await NotebookSeen.markTold(session.id, told, {})
      await run(session.id, "x = 42", "person")

      const project = spyOn(Provenance, "project")
      const list = spyOn(ExecutionHistory, "list")
      const listed = spyOn(Storage, "list")
      const read = spyOn(Storage, "read")
      try {
        const pending = await NotebookDelivery.pending(session.id, false)
        expect(pending?.text).toContain("ran cell 1")
        expect(project).not.toHaveBeenCalled()
        expect(list).not.toHaveBeenCalled()
        expect(listed.mock.calls.filter(([key]) => journalRead(key))).toHaveLength(0)
        // One new sequence: one journal read and one event read, not thirty.
        expect(read.mock.calls.filter(([key]) => journalRead(key)).length).toBeLessThanOrEqual(2)
      } finally {
        project.mockRestore()
        list.mockRestore()
        listed.mockRestore()
        read.mockRestore()
      }
    },
  })
})

test("a journaled run left in progress by a dead backend is reported as interrupted, not held forever", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      await known(tmp.path, session.id)
      const record = await run(session.id, "x = 42", "person", { finish: false })
      await ExecutionHistory.orphanForTests(session.id, record.sequence)
      const pending = await NotebookDelivery.pending(session.id, false)
      expect(pending?.text).toContain("interrupted")
    },
  })
})
