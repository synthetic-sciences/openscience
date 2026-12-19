import { expect, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

/** Store a session as another folder of the same project would have. */
async function move(session: Session.Info, directory: string, updated = session.time.updated) {
  const moved = { ...session, directory, time: { ...session.time, updated } }
  await Storage.write(["session", Instance.project.id, session.id], moved)
  return moved
}

test("peer reads a session from another folder without allowing writes to it", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  const id = await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const moved = await move(await Session.create({}), other.path)
      await Instance.dispose()
      return moved.id
    },
  })
  // A fresh instance, so the session was never validated for this folder.
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      expect((await Session.peer(id)).directory).toBe(other.path)
      await expect(Session.get(id)).rejects.toThrow("SessionDirectoryMismatchError")
      await expect(Session.assertDirectory(id)).rejects.toThrow("SessionDirectoryMismatchError")
      await expect(Session.update(id, () => {})).rejects.toThrow("SessionDirectoryMismatchError")
    },
  })
})

test("peer does not find a session of another project", async () => {
  await using a = await tmpdir({ git: true })
  await using b = await tmpdir({ git: true })
  const id = await Instance.provide({ directory: a.path, fn: async () => (await Session.create({})).id })
  await Instance.provide({
    directory: b.path,
    fn: async () => {
      const error = await Session.peer(id).catch((error) => error)
      expect(Storage.NotFoundError.isInstance(error)).toBe(true)
      expect(await Session.peers()).toEqual([])
    },
  })
})

test("peers lists eligible sessions from every folder, newest first", async () => {
  await using tmp = await tmpdir({ git: true })
  await using other = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const older = await Session.create({ title: "older" })
      const newer = await Session.create({ title: "newer" })
      await Session.create({ parentID: older.id })
      const archived = await Session.create({})
      // Zero is a real archive time, not "unset".
      await Session.update(archived.id, (draft) => void (draft.time.archived = 0))
      const reverted = await Session.create({})
      await Session.update(reverted.id, (draft) => void (draft.revert = { messageID: "msg_x" }))
      const moved = await move(newer, other.path, older.time.updated + 10_000)
      expect(await Session.peers()).toEqual([
        {
          id: moved.id,
          title: "newer",
          directory: other.path,
          created: moved.time.created,
          updated: moved.time.updated,
        },
        {
          id: older.id,
          title: "older",
          directory: older.directory,
          created: older.time.created,
          updated: older.time.updated,
        },
      ])
      expect((await Session.peers({ limit: 1 })).map((session) => session.id)).toEqual([moved.id])
    },
  })
})
