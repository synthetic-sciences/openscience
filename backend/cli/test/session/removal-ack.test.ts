import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "../../src/bus"
import { Global } from "../../src/global"
import { AuthoritySignal } from "../../src/project/authority-signal"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionWorkspace } from "../../src/session/workspace"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

test("session deletion tombstones rejected cleanup and succeeds on retry before erasing data", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const session = await Session.create({})
      const messageKey = ["message", session.id, "msg_deletion_tombstone"]
      await Storage.write(messageKey, { id: "msg_deletion_tombstone", retained: true })
      let attempts = 0
      let resourceAlive = true
      const unsubscribe = Bus.subscribe(Session.Event.Deleted, async () => {
        attempts++
        if (attempts === 1) throw new Error("runtime reaper rejected")
        resourceAlive = false
      })
      try {
        await expect(Session.remove(session.id)).rejects.toThrow("runtime reaper rejected")
        expect(resourceAlive).toBe(true)
        expect(await Storage.read<{ id: string; retained: boolean }>(messageKey)).toEqual({
          id: "msg_deletion_tombstone",
          retained: true,
        })
        await expect(Session.get(session.id)).rejects.toBeInstanceOf(Storage.NotFoundError)
        await expect(Session.createNext({ id: session.id, directory: tmp.path })).rejects.toBeInstanceOf(
          Session.DeletingError,
        )

        const removal = {
          kind: "filesystem" as const,
          projectID: Instance.project.id,
          sessionID: session.id,
          scope: "session" as const,
        }
        // Left unfinished until the cleanup succeeds, so another process still applies it.
        expect(await AuthoritySignal.pending(removal)).toBeDefined()
        await Session.remove(session.id)
        expect(attempts).toBe(2)
        // The retry finishes the failed attempt's event as well as its own.
        expect(await AuthoritySignal.pending(removal)).toBeUndefined()
        expect(resourceAlive).toBe(false)
        await expect(Storage.read(messageKey)).rejects.toBeInstanceOf(Storage.NotFoundError)

        // Successful completion removes the tombstone, so an explicit import
        // may reuse the historical id only after cleanup has been acknowledged.
        const replacement = await Session.createNext({ id: session.id, directory: tmp.path })
        expect(replacement.id).toBe(session.id)
        await Session.remove(replacement.id)
      } finally {
        unsubscribe()
      }
    },
  })
})

test("session deletion stops the processes in the scratch folder before it moves the folder", async () => {
  const root = path.join(Global.Path.data, "projects", crypto.randomUUID())
  await fs.mkdir(root, { recursive: true })
  await Instance.provide({
    directory: root,
    fn: async () => {
      const session = await Session.create({})
      const scratch = (await SessionWorkspace.get(session.id)).scratchRoot
      await fs.writeFile(path.join(scratch, "kept.txt"), "kept")
      // Windows does not move a folder that is the working folder of a live process.
      const proc = Bun.spawn([process.execPath, "-e", 'console.log("ready"); setInterval(() => {}, 1000)'], {
        cwd: scratch,
        stdout: "pipe",
      })
      await proc.stdout.getReader().read()
      const seen = { scratch: false }
      const unsubscribe = Bus.subscribe(Session.Event.Deleted, async () => {
        seen.scratch = await Bun.file(path.join(scratch, "kept.txt")).exists()
        proc.kill()
        await proc.exited
      })
      try {
        await Session.remove(session.id)
        expect(seen.scratch).toBe(true)
        expect(await Bun.file(path.join(scratch, "kept.txt")).exists()).toBe(false)
        const workspace = await SessionWorkspace.get(session.id)
        expect(workspace.state).toBe("trash")
        expect(await Bun.file(path.join(workspace.trashRoot!, "kept.txt")).text()).toBe("kept")
      } finally {
        unsubscribe()
        proc.kill()
        await proc.exited
        await Instance.dispose()
      }
    },
  })
  await fs.rm(root, { recursive: true, force: true })
})
