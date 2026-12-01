import { expect, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Instance } from "../../src/project/instance"
import { NotebookSeen } from "../../src/science/notebook/seen"
import { parseCodeCells } from "../../src/science/notebook/cells"
import { SessionTraceStore } from "../../src/session/trace-store"
import { ReadTool } from "../../src/tool/read"
import { executionSession, tmpdir } from "../fixture/fixture"

const nb = (...sources: string[]) =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { language: "python", name: "python3" } },
    cells: sources.map((s, i) => ({ cell_type: "code", id: `c${i}`, source: [s], outputs: [], metadata: {} })),
  })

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

test("reading a notebook marks it known with its cell hashes", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const text = nb("a = 1", "b = 2")
      await Bun.write(path.join(tmp.path, "a.ipynb"), text)
      await Bun.write(path.join(tmp.path, "plain.txt"), "x")
      const read = await ReadTool.init()
      await read.execute({ filePath: path.join(tmp.path, "a.ipynb") }, ctx(session.id))
      await read.execute({ filePath: path.join(tmp.path, "plain.txt") }, ctx(session.id))
      const state = await NotebookSeen.read(session.id)
      expect(state.known).toEqual(["a.ipynb"])
      const expected = Object.fromEntries(parseCodeCells("a.ipynb", text).map((c) => [c.key, c.hash]))
      expect(state.seen["a.ipynb"]).toEqual(expected)
      expect(Object.keys(expected).length).toBe(2)
    },
  })
})

test("state survives a reload of the trace record", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const cells = parseCodeCells("a.ipynb", nb("a = 1"))
      await NotebookSeen.markKnown(session.id, "a.ipynb", cells)
      await NotebookSeen.markTold(session.id, 7, { "a.ipynb": cells })
      const raw = (await SessionTraceStore.read(session.id)).notebook
      expect(raw?.toldSequence).toBe(7)
      const state = await NotebookSeen.read(session.id)
      expect(state.toldSequence).toBe(7)
      expect(state.known).toEqual(["a.ipynb"])
      expect(Object.values(state.seen["a.ipynb"])).toEqual([cells[0].hash])
    },
  })
})

test("markTold never moves backwards; absolute paths are stored project-relative", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      await NotebookSeen.markTold(session.id, 5, {})
      await NotebookSeen.markTold(session.id, 3, {})
      expect((await NotebookSeen.read(session.id)).toldSequence).toBe(5)
      await NotebookSeen.markKnown(session.id, path.join(tmp.path, "sub", "b.qmd"))
      await NotebookSeen.markKnown(session.id, "sub/b.qmd")
      expect((await NotebookSeen.read(session.id)).known).toEqual(["sub/b.qmd"])
    },
  })
})

test("a fresh session reads empty state", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      expect(await NotebookSeen.read(session.id)).toEqual({ toldSequence: 0, known: [], seen: {} })
      await fs.stat(tmp.path)
    },
  })
})

test("writing and patching a notebook records its cells as seen", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const { WriteTool } = await import("../../src/tool/write")
      const { ApplyPatchTool } = await import("../../src/tool/apply_patch")
      const text = nb("w = 1")
      await (
        await WriteTool.init()
      ).execute({ filePath: path.join(tmp.path, "w.ipynb"), content: text }, ctx(session.id))
      const state = await NotebookSeen.read(session.id)
      expect(state.known).toEqual(["w.ipynb"])
      expect(state.seen["w.ipynb"]).toEqual(
        Object.fromEntries(parseCodeCells("w.ipynb", text).map((c) => [c.key, c.hash])),
      )
      const patched = nb("p = 2")
      const patch = `*** Begin Patch\n*** Add File: ${path.join(tmp.path, "q.ipynb")}\n+${patched}\n*** End Patch`
      await (await ApplyPatchTool.init()).execute({ patchText: patch }, ctx(session.id))
      expect((await NotebookSeen.read(session.id)).known).toContain("q.ipynb")
    },
  })
})

const pretty = (...sources: string[]) => JSON.stringify(JSON.parse(nb(...sources)), null, 1)

test("a partial or clipped read marks the notebook known but records no cells as seen", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const read = await ReadTool.init()
      const file = (name: string) => path.join(tmp.path, name)
      await Bun.write(file("lim.ipynb"), pretty("a = 1", "b = 2"))
      await Bun.write(file("off.ipynb"), pretty("a = 1", "b = 2"))
      await Bun.write(file("wide.ipynb"), pretty("x = '" + "y".repeat(3000) + "'"))
      await read.execute({ filePath: file("lim.ipynb"), limit: 3 }, ctx(session.id))
      await read.execute({ filePath: file("off.ipynb"), offset: 2 }, ctx(session.id))
      await read.execute({ filePath: file("wide.ipynb") }, ctx(session.id))
      const state = await NotebookSeen.read(session.id)
      expect(state.known.sort()).toEqual(["lim.ipynb", "off.ipynb", "wide.ipynb"])
      expect(state.seen).toEqual({})
    },
  })
})

test("a complete multi-line read records every cell from the returned text", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const text = pretty("a = 1", "b = 2")
      await Bun.write(path.join(tmp.path, "full.ipynb"), text)
      await (await ReadTool.init()).execute({ filePath: path.join(tmp.path, "full.ipynb") }, ctx(session.id))
      const state = await NotebookSeen.read(session.id)
      expect(state.seen["full.ipynb"]).toEqual(
        Object.fromEntries(parseCodeCells("full.ipynb", text).map((c) => [c.key, c.hash])),
      )
    },
  })
})
