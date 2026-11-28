import { expect, test } from "bun:test"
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
import { executionSession, tmpdir } from "../fixture/fixture"

type Saved = { file: string; actor: string; sessionID?: string }

const nb = (text: string) => JSON.stringify({ cells: [{ cell_type: "code", source: [text], outputs: [] }] })

const collect = (events: Saved[]) => Bus.subscribe(NotebookSaves.Event.Changed, (evt) => void events.push(evt.properties))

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
      await Bus.publish(File.Event.Edited, { file: target })
      await watch(target)
      stop()
      expect(events).toEqual([])
    },
  })
})
