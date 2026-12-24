import { afterEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Instance } from "../../src/project/instance"
import { ExecutionHistory } from "../../src/science/execution/history"
import { NotebookEvents } from "../../src/science/execution/events"
import { KernelRuntime, type KernelIdentity } from "../../src/science/kernel/registry"
import { SessionTraceStore } from "../../src/session/trace-store"
import { Session } from "../../src/session"
import { codeHash, parseCodeCells } from "../../src/science/notebook/cells"
import { NotebookSeen } from "../../src/science/notebook/seen"
import { NotebookTracker, changedLines } from "../../src/science/notebook/tracker"
import { NotebookDelivery } from "../../src/science/notebook/deliver"
import "../../src/tool/notebook"
import { RunPaths } from "../../src/sandbox/run-paths"
import { executionSession, tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const nb = (...sources: string[]) =>
  JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { kernelspec: { language: "python", name: "python3" } },
    cells: sources.map((s, i) => ({ cell_type: "code", id: `c${i}`, source: [s], outputs: [], metadata: {} })),
  })

const scope = () => ({ projectID: Instance.project.id })

async function ran(sessionID: string, notebook: string, cellKey: string, code: string) {
  const record = await ExecutionHistory.submit({
    sessionID,
    language: "python",
    environmentName: "analysis",
    kernelName: "python",
    code,
    actor: "person",
    notebook,
    cellKey,
    codeHash: codeHash(code),
  })
  await ExecutionHistory.complete(record, { status: "succeeded", completedAt: Date.now(), codeHash: codeHash(code) })
}

const events = (sessionID: string) => NotebookEvents.list(Instance.project.id, sessionID, 0)

test("a person save that edits a run cell records one edit with the changed lines", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1", "plot(df)"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      await ran(session.id, "a.ipynb", "id:c1", "plot(df)")
      await fs.writeFile(file, nb("a = 1", "plot(df, x=1)"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({
        actor: "person",
        kind: "edit",
        notebook: "a.ipynb",
        cellKey: "id:c1",
        cellPosition: 2,
        firstLine: "plot(df, x=1)",
        changedLines: ["- plot(df)", "+ plot(df, x=1)"],
      })
    },
  })
})

test("a save that only reorders cells records no edits", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1", "b = 2"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      await ran(session.id, "a.ipynb", "id:c0", "a = 1")
      await ran(session.id, "a.ipynb", "id:c1", "b = 2")
      const swapped = JSON.parse(nb("a = 1", "b = 2"))
      swapped.cells.reverse()
      await fs.writeFile(file, JSON.stringify(swapped))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect(await events(session.id)).toEqual([])
    },
  })
})

test("an id-less reorder is a move, not an insert and a delete", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      const plain = (...sources: string[]) =>
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 4,
          metadata: {},
          cells: sources.map((s) => ({ cell_type: "code", source: [s], outputs: [], metadata: {} })),
        })
      await fs.writeFile(file, plain("import numpy", "total = 1"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      await fs.writeFile(file, plain("total = 1", "import numpy"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect(await events(session.id)).toEqual([])
    },
  })
})

test("inserted and deleted cells are recorded as structure changes", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1", "model.fit(train, labels)"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      const next = JSON.parse(nb("a = 1", "b"))
      next.cells.splice(1, 1)
      next.cells.push({
        cell_type: "code",
        id: "new",
        source: ["import matplotlib.pyplot as plt"],
        outputs: [],
        metadata: {},
      })
      await fs.writeFile(file, JSON.stringify(next))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found.map((e) => [e.kind, e.cellKey, e.firstLine]).sort()).toEqual([
        ["delete", "id:c1", "model.fit(train, labels)"],
        ["insert", "id:new", "import matplotlib.pyplot as plt"],
      ])
    },
  })
})

test("an outside change reaches only sessions that know the notebook; a person save also reaches its own session", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const knows = await executionSession()
      const stranger = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("plot(df)"))
      await NotebookSeen.markKnown(knows.id, file)
      await NotebookTracker.handle({ file, actor: "agent", sessionID: knows.id })
      await ran(knows.id, "a.ipynb", "id:c0", "plot(df)")

      await fs.writeFile(file, nb("plot(df, 2)"))
      await NotebookTracker.handle({ file, actor: "outside" })
      expect((await events(knows.id)).map((e) => [e.actor, e.kind])).toEqual([["outside", "edit"]])
      expect(await events(stranger.id)).toEqual([])

      await fs.writeFile(file, nb("plot(df, 3)"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: stranger.id })
      expect((await events(stranger.id)).map((e) => [e.actor, e.kind])).toEqual([["person", "edit"]])
      expect((await events(knows.id)).map((e) => e.actor)).toEqual(["outside", "person"])
    },
  })
})

test("a scratch notebook outside the project never merges with a same-named project notebook", async () => {
  await using tmp = await tmpdir({ git: true })
  await using scratch = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const inside = path.join(tmp.path, "a.ipynb")
      const outside = path.join(scratch.path, "a.ipynb")
      await fs.writeFile(inside, nb("x = 1"))
      await fs.writeFile(outside, nb("y = 1"))
      await NotebookTracker.handle({ file: inside, actor: "agent", sessionID: session.id })
      await NotebookTracker.handle({ file: outside, actor: "agent", sessionID: session.id })
      await ran(session.id, "a.ipynb", "id:c0", "x = 1")
      await fs.writeFile(outside, nb("y = 2"))
      await NotebookTracker.handle({ file: outside, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      // Recorded under its own "../" key, diffed against its own previous source, not the project notebook's run.
      expect(found).toHaveLength(1)
      expect(found[0].notebook?.startsWith("..")).toBe(true)
      expect(found[0].changedLines).toEqual(["- y = 1", "+ y = 2"])
    },
  })
})

const identity = (sessionID: string, name: string): KernelIdentity => ({
  projectID: Instance.project.id,
  sessionID,
  name,
  language: "python",
})

test("a person restart records cause person; an agent stop records cause agent with actor agent", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const id = identity(session.id, "agent")
      try {
        await KernelRuntime.execute(id, "1")
        await KernelRuntime.restart(id, undefined, "person")
        await KernelRuntime.execute(id, "2")
        await KernelRuntime.release(id, "agent")
        const found = await events(session.id)
        expect(found.map((e) => [e.kind, e.actor, e.cause])).toEqual([
          ["restart", "person", "person"],
          ["restart", "agent", "agent"],
        ])
      } finally {
        await KernelRuntime.release(id)
      }
    },
  })
})

test("a package-install restart is recorded as the agent's own", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const id = identity(session.id, "agent")
      try {
        await KernelRuntime.execute(id, "1")
        await KernelRuntime.restart(id, undefined, "package-install")
        expect((await events(session.id)).map((e) => [e.actor, e.cause])).toEqual([["agent", "package-install"]])
      } finally {
        await KernelRuntime.release(id)
      }
    },
  })
})

test("a stop of a kernel that is not running, or with no cause, records nothing", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const id = identity(session.id, "agent")
      await KernelRuntime.release(id, "person")
      await KernelRuntime.execute(id, "1")
      await KernelRuntime.release(id)
      expect(await events(session.id)).toEqual([])
    },
  })
})

test("a person's edit to a cell that never ran is recorded", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1", "b = 2"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      await fs.writeFile(file, nb("a = 1", "b = 3"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ kind: "edit", cellKey: "id:c1", changedLines: ["- b = 2", "+ b = 3"] })
    },
  })
})

test("with no baseline, edits are judged against what the session last saw", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      // The agent last saw both cells; the person has since changed c0 while the server was down.
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, nb("a = 1", "b = 2")))
      await fs.writeFile(file, nb("a = 5", "b = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found.map((e) => [e.kind, e.cellKey, e.firstLine])).toEqual([["edit", "id:c0", "a = 5"]])
      expect(found[0].changedLines).toBeUndefined()
    },
  })
})

test("the first save after the agent read a notebook shows the lines changed since that read", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      const read = nb("data = [1]\nthreshold = 3", "b = 2")
      await fs.writeFile(file, read)
      // The agent read the whole notebook: what it saw is the baseline for the next save.
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, read))
      await NotebookTracker.remember(file, read)
      await fs.writeFile(file, nb("data = [1]\nthreshold = 4", "b = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({
        kind: "edit",
        cellKey: "id:c0",
        changedLines: ["- threshold = 3", "+ threshold = 4"],
      })
    },
  })
})

test("a read never replaces a baseline the tracker already has", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1"))
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, nb("a = 1")))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      // A stale read (older text) must not move the baseline backwards.
      await NotebookTracker.remember(file, nb("a = 0"))
      await fs.writeFile(file, nb("a = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found[0]?.changedLines).toEqual(["- a = 1", "+ a = 2"])
    },
  })
})

test("with no baseline, an edit of a run cell shows the lines changed since that run", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      // First save since the server started: the person ran c0, then edited it.
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, nb("data = [1]\nthreshold = 3", "b = 2")))
      await ran(session.id, "a.ipynb", "id:c0", "data = [1]\nthreshold = 3")
      await fs.writeFile(file, nb("data = [1]\nthreshold = 2", "b = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const found = await events(session.id)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({
        kind: "edit",
        cellKey: "id:c0",
        changedLines: ["- threshold = 3", "+ threshold = 2"],
      })
    },
  })
})

test("with no baseline, a cell saved with the code that last ran is not an edit", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, nb("a = 1", "b = 2")))
      // The person changed c0 in the preview, ran it, then saved the same code.
      await ran(session.id, "a.ipynb", "id:c0", "a = 5")
      await fs.writeFile(file, nb("a = 5", "b = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect(await events(session.id)).toEqual([])
    },
  })
})

test("after a restart, the agent's own edit is not attributed to the person", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      // The agent wrote c0 itself, so what it saw is the current c0.
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, nb("a = 'agent'", "b = 2")))
      await fs.writeFile(file, nb("a = 'agent'", "b = 3"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect((await events(session.id)).map((e) => e.cellKey)).toEqual(["id:c1"])
    },
  })
})

test("with no baseline and nothing seen, the save only sets the baseline", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect(await events(session.id)).toEqual([])
      await fs.writeFile(file, nb("a = 2"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      expect((await events(session.id)).map((e) => e.kind)).toEqual(["edit"])
    },
  })
})

test("fan-out reads trace state only for sessions that know the notebook", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const knows = await executionSession()
      const stranger = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1"))
      await NotebookSeen.markKnown(knows.id, file, parseCodeCells(file, nb("a = 1")))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: knows.id })
      const read = spyOn(SessionTraceStore, "read")
      await fs.writeFile(file, nb("a = 2"))
      await NotebookTracker.handle({ file, actor: "outside" })
      const touched = read.mock.calls.map((call) => call[0])
      read.mockRestore()
      expect(touched).not.toContain(stranger.id)
      expect((await events(knows.id)).map((e) => e.actor)).toEqual(["outside"])
    },
  })
})

test("one crash with several queued cells records one crash event", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const id = identity(session.id, "agent")
      try {
        await KernelRuntime.execute(id, "1")
        await Promise.allSettled([
          KernelRuntime.execute(id, "import os\nos._exit(1)"),
          KernelRuntime.execute(id, "2"),
          KernelRuntime.execute(id, "3"),
        ])
        const crashes = (await events(session.id)).filter((e) => e.cause === "crash")
        expect(crashes).toHaveLength(1)
      } finally {
        await KernelRuntime.release(id)
      }
    },
  })
})

test("a deleted session gets no events and leaves the index; an archived one is skipped; runs come from the journal only", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const live = await executionSession()
      const gone = await executionSession()
      const archived = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1"))
      for (const session of [live, gone, archived]) await NotebookSeen.markKnown(session.id, file)
      await NotebookTracker.handle({ file, actor: "agent", sessionID: live.id })
      await ran(live.id, "a.ipynb", "id:c0", "a = 1")
      await Session.update(archived.id, (draft) => {
        draft.time.archived = Date.now()
      })
      await Session.remove(gone.id)

      const list = spyOn(ExecutionHistory, "list")
      await fs.writeFile(file, nb("a = 2"))
      await NotebookTracker.handle({ file, actor: "outside" })
      const calls = list.mock.calls.length
      list.mockRestore()
      expect(calls).toBe(0)
      expect((await events(live.id)).map((e) => e.actor)).toEqual(["outside"])
      expect(await events(gone.id)).toEqual([])
      expect(await events(archived.id)).toEqual([])
      const knowers = await NotebookSeen.knowers("a.ipynb")
      expect(knowers).not.toContain(gone.id)
      expect(knowers).toContain(archived.id)
    },
  })
})

test("an R Markdown chunk edited and run, then a chunk inserted above it, is reported only as the run", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.Rmd")
      const rmd = (...chunks: string[]) => chunks.map((c) => "```{r}\n" + c + "\n```\n").join("\n")
      await fs.writeFile(file, rmd("a <- 1", "summary(df)"))
      await NotebookSeen.observe(session.id, file, rmd("a <- 1", "summary(df)"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: session.id })
      const told = await ExecutionHistory.lastSequence(Instance.project.id, session.id)
      await NotebookSeen.markTold(session.id, told, {})
      // The person edits chunk 2, inserts a chunk above it, and runs the edited chunk (now chunk 3) before saving.
      const record = await ExecutionHistory.submit({
        sessionID: session.id,
        language: "r",
        environmentName: "analysis",
        kernelName: "r",
        code: "summary(df2)",
        actor: "person",
        notebook: "a.Rmd",
        cellKey: "pos:3",
        cellPosition: 3,
        codeHash: codeHash("summary(df2)"),
      })
      await ExecutionHistory.complete(record, {
        status: "succeeded",
        completedAt: Date.now(),
        codeHash: codeHash("summary(df2)"),
      })
      await fs.writeFile(file, rmd("a <- 1", "library(dplyr)", "summary(df2)"))
      await NotebookTracker.handle({ file, actor: "person", sessionID: session.id })
      const note = await NotebookDelivery.pending(session.id, false)
      expect(note?.text).toContain("ran cell 3")
      expect(note?.text).not.toContain("saved, not run since")
      expect(note?.text).not.toContain("edited cell")
    },
  })
})

test("a diff of a 20,000-line cell returns quickly with a bounded result", () => {
  const before = Array.from({ length: 20_000 }, (_, i) => `row_${i} = ${i}`).join("\n")
  const after = Array.from({ length: 20_000 }, (_, i) => `row_${i} = ${i % 7 === 0 ? -i : i}`).join("\n")
  const start = performance.now()
  const lines = changedLines(before, after)
  expect(performance.now() - start).toBeLessThan(500)
  expect(lines.length).toBeGreaterThan(0)
  expect(lines.length).toBeLessThanOrEqual(6)
})

test("a diff trims the shared head and tail and still shows the change", () => {
  const head = Array.from({ length: 5_000 }, (_, i) => `a${i}`).join("\n")
  expect(changedLines(`${head}\nx = 1\n${head}`, `${head}\nx = 2\n${head}`)).toEqual(["- x = 1", "+ x = 2"])
})

test("an outside save during a session's command moves that session's baseline instead of telling it", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const runner = await executionSession()
      const other = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(file, nb("a = 1"))
      for (const session of [runner, other]) await NotebookSeen.observe(session.id, file, nb("a = 1"))
      await NotebookTracker.handle({ file, actor: "agent", sessionID: runner.id })
      await fs.writeFile(file, nb("a = 2"))
      await NotebookTracker.handle({ file, actor: "outside", commands: [runner.id] })
      expect(await events(runner.id)).toEqual([])
      expect((await NotebookSeen.read(runner.id)).seen["a.ipynb"]).toEqual({ "id:c0": codeHash("a = 2") })
      expect((await events(other.id)).map((e) => [e.actor, e.kind])).toEqual([["outside", "edit"]])
    },
  })
})

test("a person run that times out or is aborted, stopping the kernel, records one timeout restart; an agent's does not", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const person = identity(session.id, "person-kernel")
      const agent = identity(session.id, "agent-kernel")
      try {
        await KernelRuntime.execute(person, "1", { origin: { actor: "person" } } as any)
        const abort = new AbortController()
        const slow = KernelRuntime.execute(person, "import time\ntime.sleep(30)", {
          origin: { actor: "person" },
          signal: abort.signal,
        } as any)
        setTimeout(() => abort.abort(), 500)
        await slow.catch(() => undefined)

        await KernelRuntime.execute(agent, "1", { origin: { actor: "agent" } } as any)
        const stop = new AbortController()
        const own = KernelRuntime.execute(agent, "import time\ntime.sleep(30)", {
          origin: { actor: "agent" },
          signal: stop.signal,
        } as any)
        setTimeout(() => stop.abort(), 500)
        await own.catch(() => undefined)

        const stops = (await events(session.id)).filter((e) => e.kind === "restart")
        expect(stops.map((e) => [e.actor, e.cause])).toEqual([["system", "timeout"]])
      } finally {
        await KernelRuntime.release(person)
        await KernelRuntime.release(agent)
      }
    },
  })
}, 30_000)

test("a notebook replaced by a link to a hidden file tells the agent nothing about it", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await executionSession()
      const file = path.join(tmp.path, "a.ipynb")
      const mine = nb("a = 1")
      await Bun.write(path.join(tmp.path, "private", "grader.ipynb"), nb("ANSWER = 42"))
      await fs.writeFile(file, mine)
      await NotebookTracker.remember(file, mine)
      await NotebookSeen.markKnown(session.id, file, parseCodeCells(file, mine))
      await ran(session.id, "a.ipynb", "id:c0", "a = 1")
      RunPaths.set({ hide: ["private"] }, tmp.path)
      await fs.rm(file)
      await fs.symlink("private/grader.ipynb", file)
      await NotebookTracker.handle({ file, actor: "outside" })
      expect(await events(session.id)).toEqual([])
      const pending = await NotebookDelivery.pending(session.id, false)
      expect(pending?.text ?? "").not.toContain("ANSWER")
      await pending?.told()
      expect((await NotebookSeen.read(session.id)).seen["a.ipynb"]).toEqual({ "id:c0": codeHash("a = 1") })
    },
  })
})
