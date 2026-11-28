import { expect, test } from "bun:test"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { FileTime } from "../../src/file/time"
import { NotebookSeen } from "../../src/science/notebook/seen"
import { NotebookEvents } from "../../src/science/execution/events"
import { parseCodeCells } from "../../src/science/notebook/cells"
import { EditTool } from "../../src/tool/edit"
import { WriteTool } from "../../src/tool/write"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { executionSession, tmpdir } from "../fixture/fixture"

const nb = (...sources: string[]) =>
  JSON.stringify(
    {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { kernelspec: { language: "python", name: "python3" } },
      cells: sources.map((s, i) => ({ cell_type: "code", id: `c${i}`, source: [s], outputs: [], metadata: {} })),
    },
    null,
    1,
  )

const ctx = (sessionID: string) =>
  ({
    sessionID,
    messageID: "m",
    callID: "c",
    agent: "research",
    abort: new AbortController().signal,
    messages: [],
    metadata: () => {},
    ask: async () => {},
  }) as any

/** The agent saw `before`; the person then changed the file to `current`. */
async function arrange(dir: string, sessionID: string, before: string, current: string) {
  const file = path.join(dir, "a.ipynb")
  await Bun.write(file, before)
  await NotebookSeen.markKnown(sessionID, file, parseCodeCells(file, before))
  await Bun.write(file, current)
  await FileTime.read(sessionID, file)
  return file
}

test("edit on a cell the person changed appends the note", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = await arrange(tmp.path, session.id, nb("a = 1", "b = 2"), nb("a = 100", "b = 2"))
      await NotebookEvents.record({ projectID: Instance.project.id }, session.id, {
        actor: "person",
        kind: "edit",
        notebook: "a.ipynb",
        cellKey: "id:c0",
        cellPosition: 1,
      })
      const result = await (
        await EditTool.init()
      ).execute({ filePath: file, oldString: "b = 2", newString: "b = 3" }, ctx(session.id))
      expect(result.output).toContain("\nNote: cell 1 changed since you last saw it (edited by the person).")
      expect(result.output).not.toContain("cell 2")
    },
  })
})

test("outside edits are labelled", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = await arrange(tmp.path, session.id, nb("a = 1"), nb("a = 100"))
      await NotebookEvents.record({ projectID: Instance.project.id }, session.id, {
        actor: "outside",
        kind: "edit",
        notebook: "a.ipynb",
        cellKey: "id:c0",
        cellPosition: 1,
      })
      const result = await (
        await EditTool.init()
      ).execute({ filePath: file, oldString: "a = 100", newString: "a = 5" }, ctx(session.id))
      expect(result.output).toContain(
        "Note: cell 1 changed since you last saw it (changed outside OpenScience).",
      )
    },
  })
})

test("unchanged cells and unseen cells produce no note", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = await arrange(tmp.path, session.id, nb("a = 1"), nb("a = 1"))
      const result = await (
        await EditTool.init()
      ).execute({ filePath: file, oldString: "a = 1", newString: "a = 2" }, ctx(session.id))
      expect(result.output).not.toContain("Note:")
      // No baseline for the cell: cannot tell, so no warning.
      const bare = path.join(tmp.path, "b.ipynb")
      await Bun.write(bare, nb("z = 1"))
      await NotebookSeen.markKnown(session.id, bare)
      await FileTime.read(session.id, bare)
      const other = await (
        await EditTool.init()
      ).execute({ filePath: bare, oldString: "z = 1", newString: "z = 2" }, ctx(session.id))
      expect(other.output).not.toContain("Note:")
    },
  })
})

test("write and apply_patch warn too; more than five cells are collapsed", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const many = Array.from({ length: 7 }, (_, i) => `v${i} = 1`)
      const file = await arrange(tmp.path, session.id, nb(...many), nb(...many.map((s) => s.replace("1", "9"))))
      const written = await (await WriteTool.init()).execute({ filePath: file, content: nb("q = 1") }, ctx(session.id))
      expect(written.output.match(/Note: cell \d changed/g)?.length).toBe(5)
      expect(written.output).toContain("+2 more")

      const session2 = await executionSession()
      const f2 = path.join(tmp.path, "p.ipynb")
      const first = nb("a = 1")
      await Bun.write(f2, first)
      await NotebookSeen.markKnown(session2.id, f2, parseCodeCells(f2, first))
      await Bun.write(f2, nb("a = 7"))
      await FileTime.read(session2.id, f2)
      const patch = `*** Begin Patch\n*** Update File: ${f2}\n@@\n-   "a = 7"\n+   "a = 8"\n*** End Patch`
      const patched = await (await ApplyPatchTool.init()).execute({ patchText: patch }, ctx(session2.id))
      expect(patched.output).toContain("Note: cell 1 changed since you last saw it")
    },
  })
})

test("cells only shifted by an insert above are not flagged; the inserted cell is", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.qmd")
      const before = "# t\n\n```{python}\na = 1\n```\n\n```{python}\nb = 2\n```\n"
      const current = "# t\n\n```{python}\nimport os\n```\n\n```{python}\na = 1\n```\n\n```{python}\nb = 2\n```\n"
      await Bun.write(file, before)
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, before))
      await Bun.write(file, current)
      await FileTime.read(session.id, file)
      const result = await (
        await EditTool.init()
      ).execute({ filePath: file, oldString: "b = 2", newString: "b = 3" }, ctx(session.id))
      expect(result.output).not.toContain("cell 2")
      expect(result.output).not.toContain("cell 3")
      expect(result.output).toMatch(/cell 1 .*since you last saw it/)
    },
  })
})

test("a change with no person or outside event since the baseline is named as a command's", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = await arrange(tmp.path, session.id, nb("a = 1"), nb("a = 100"))
      const result = await (
        await EditTool.init()
      ).execute({ filePath: file, oldString: "a = 100", newString: "a = 5" }, ctx(session.id))
      expect(result.output).toContain(
        "Note: cell 1 changed since you last saw it (changed by a command or outside your edit tools).",
      )
      expect(result.output).not.toContain("the person")
    },
  })
})
