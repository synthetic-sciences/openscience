import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "../../src/bus"
import { File } from "../../src/file"
import { FileWatcher } from "../../src/file/watcher"
import { FileTime } from "../../src/file/time"
import { Instance } from "../../src/project/instance"
import { FileRoutes } from "../../src/server/routes/file"
import { NotebookSaves } from "../../src/science/notebook/saves"
import { EditTool } from "../../src/tool/edit"
import { WriteTool } from "../../src/tool/write"
import { ApplyPatchTool } from "../../src/tool/apply_patch"
import { RunPaths } from "../../src/sandbox/run-paths"
import { executionSession, tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

type Saved = { file: string; actor: string; sessionID?: string }

const nb = (text: string) => JSON.stringify({ cells: [{ cell_type: "code", source: [text], outputs: [] }] })

const collect = (events: Saved[]) =>
  Bus.subscribe(NotebookSaves.Event.Changed, (evt) => void events.push(evt.properties))

const put = (file: string, sessionID: string, content: string) =>
  FileRoutes().request("/file/content", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: file, sessionID, content }),
  })

const watch = (file: string) => Bus.publish(FileWatcher.Event.Updated, { file, event: "change" })

test("a UI save is attributed to the person with its session", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const target = path.join(tmp.path, "a.ipynb")
      await fs.writeFile(target, nb("1"))
      expect((await put(target, session.id, nb("2"))).status).toBe(200)
      await watch(target)
      stop()
      expect(events).toEqual([{ file: target, actor: "person", sessionID: session.id }])
    },
  })
})

test("an agent edit is attributed to the agent and its own watcher event is not outside", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const agent = await executionSession()
      const target = path.join(tmp.path, "b.ipynb")
      await fs.writeFile(target, nb("old"))
      FileTime.read(agent.id, target)
      const tool = await EditTool.init()
      await tool.execute(
        { filePath: target, oldString: "old", newString: "new" },
        {
          sessionID: agent.id,
          messageID: "",
          callID: "",
          agent: "research",
          abort: AbortSignal.any([]),
          messages: [],
          metadata: () => {},
          ask: async () => {},
        },
      )
      await watch(target)
      stop()
      expect(events).toEqual([{ file: target, actor: "agent", sessionID: agent.id }])
    },
  })
})

test("a disk write that did not come from OpenScience is outside", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const target = path.join(tmp.path, "c.ipynb")
      await fs.writeFile(target, nb("1"))
      await put(target, session.id, nb("2"))
      await fs.writeFile(target, nb("3"))
      await watch(target)
      await watch(target)
      stop()
      expect(events.map((e) => e.actor)).toEqual(["person", "outside"])
    },
  })
})

test("only notebook files are attributed", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const target = path.join(tmp.path, "d.py")
      await fs.writeFile(target, "x = 1\n")
      await put(target, session.id, "x = 2\n")
      await fs.writeFile(target, "x = 3\n")
      await watch(target)
      stop()
      expect(events).toEqual([])
    },
  })
})

test("an edit event without an actor is never guessed", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const target = path.join(tmp.path, "e.qmd")
      await fs.writeFile(target, "# t\n")
      await NotebookSaves.expect(target, "# t\n")
      await Bus.publish(File.Event.Edited, { file: target })
      await watch(target)
      stop()
      expect(events).toEqual([])
    },
  })
})

const toolCtx = (sessionID: string) => ({
  sessionID,
  messageID: "",
  callID: "",
  agent: "research",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => {},
  ask: async () => {},
})

// The real watcher flushes on its own timer, so its event can reach us before
// the Edited handling of the same save has finished.
const racing = (file: string) =>
  Bus.subscribe(File.Event.Edited, async (evt) => {
    if (evt.properties.file === file) await watch(file)
  })

test("normalize resolves symlinked directories, including for files that do not exist yet", async () => {
  await using tmp = await tmpdir()
  const real = path.join(tmp.path, "real")
  await fs.mkdir(real)
  await fs.symlink(real, path.join(tmp.path, "link"))
  const viaLink = await NotebookSaves.normalize(path.join(tmp.path, "link", "new.ipynb"))
  const viaReal = await NotebookSaves.normalize(path.join(real, "new.ipynb"))
  expect(viaLink).toBe(viaReal)
  expect(path.basename(viaLink)).toBe("new.ipynb")
  expect(await NotebookSaves.normalize(path.join(tmp.path, "missing", "deep", "x.ipynb"))).toBe(
    path.join(await fs.realpath(tmp.path), "missing", "deep", "x.ipynb"),
  )
})

test("a watcher event that arrives before the save is fully handled is not outside", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const target = path.join(tmp.path, "race.ipynb")
      await fs.writeFile(target, nb("1"))
      const early = racing(target)
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      await put(target, session.id, nb("2"))
      await Bun.sleep(50)
      stop()
      early()
      expect(events.map((e) => e.actor)).toEqual(["person"])
    },
  })
})

test("the watcher path may differ from the saved path by a symlink", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const real = path.join(tmp.path, "real")
      await fs.mkdir(real)
      await fs.symlink(real, path.join(tmp.path, "link"))
      const viaLink = path.join(tmp.path, "link", "s.ipynb")
      await fs.writeFile(viaLink, nb("1"))
      await put(viaLink, session.id, nb("2"))
      await watch(path.join(real, "s.ipynb"))
      stop()
      expect(events.map((e) => e.actor)).toEqual(["person"])
    },
  })
})

test("write and apply_patch attribute to the agent and are not outside", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const agent = await executionSession()
      const wrote = path.join(tmp.path, "w.ipynb")
      const patched = path.join(tmp.path, "p.ipynb")
      await fs.writeFile(patched, "alpha\n")
      FileTime.read(agent.id, patched)
      const early = [racing(wrote), racing(patched)]
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      await (await WriteTool.init()).execute({ filePath: wrote, content: nb("w") }, toolCtx(agent.id))
      await (
        await ApplyPatchTool.init()
      ).execute(
        { patchText: `*** Begin Patch\n*** Update File: ${patched}\n@@\n-alpha\n+beta\n*** End Patch` },
        toolCtx(agent.id),
      )
      await Bun.sleep(50)
      stop()
      early.forEach((off) => off())
      expect(events).toEqual([
        { file: wrote, actor: "agent", sessionID: agent.id },
        { file: patched, actor: "agent", sessionID: agent.id },
      ])
    },
  })
})

test("renaming a notebook in the UI is not an outside change", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const from = path.join(tmp.path, "old.ipynb")
      const to = path.join(tmp.path, "new.ipynb")
      await fs.writeFile(from, nb("1"))
      await put(from, session.id, nb("2"))
      await File.rename({ from, to, sessionID: session.id })
      await Bun.sleep(30)
      stop()
      expect(events.map((e) => e.actor)).toEqual(["person"])
    },
  })
})

test("renaming a notebook that was never saved here is not outside either", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const session = await executionSession()
      const from = path.join(tmp.path, "o.ipynb")
      const to = path.join(tmp.path, "n.ipynb")
      await fs.writeFile(from, nb("1"))
      await File.rename({ from, to, sessionID: session.id })
      await Bun.sleep(30)
      stop()
      expect(events).toEqual([])
    },
  })
})

test("a disk write while a session runs a command names that session; after the command and its tail, none", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Array<Saved & { commands?: string[] }> = []
      const stop = collect(events)
      const session = await executionSession()
      const target = path.join(tmp.path, "f.ipynb")
      await NotebookSaves.during(session.id, "bash", async () => {
        await fs.writeFile(target, nb("by a script"))
        await watch(target)
      })
      const tail = NotebookSaves.COMMAND_TAIL_MS
      const now = Date.now
      Date.now = () => now() + tail + 1
      try {
        await fs.writeFile(target, nb("later"))
        await watch(target)
        // A tool that runs no code never marks the session.
        await NotebookSaves.during(session.id, "read", async () => {
          await fs.writeFile(target, nb("while reading"))
          await watch(target)
        })
      } finally {
        Date.now = now
      }
      stop()
      expect(events.map((e) => [e.actor, e.commands])).toEqual([
        ["outside", [session.id]],
        ["outside", undefined],
        ["outside", undefined],
      ])
    },
  })
})

test("a notebook that became a link to a hidden file is not a save", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await NotebookSaves.ready()
      const events: Saved[] = []
      const stop = collect(events)
      const target = path.join(tmp.path, "a.ipynb")
      await Bun.write(path.join(tmp.path, "private", "a.ipynb"), nb("hidden"))
      await fs.symlink("private/a.ipynb", target)
      RunPaths.set({ hide: ["private"] }, tmp.path)
      await watch(target)
      stop()
      expect(events).toEqual([])
    },
  })
})
