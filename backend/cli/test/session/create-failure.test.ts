import { expect, spyOn, test } from "bun:test"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { Storage } from "../../src/storage/storage"
import { tmpdir } from "../fixture/fixture"

test("a session that fails to start leaves no unfinished authority event behind", async () => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const failure = spyOn(SessionFilesystem, "initialize").mockRejectedValue(new Error("no workspace"))
      try {
        await expect(Session.create({})).rejects.toThrow("no workspace")
      } finally {
        failure.mockRestore()
      }
      // An unfinished event is offered again to every project opened later.
      const record = await Storage.read<{ pending: boolean; backlog: { event: { projectID: string } }[] }>([
        "authority",
        "revision",
      ])
      expect(record.pending).toBe(false)
      expect(record.backlog.filter((item) => item.event.projectID === Instance.project.id)).toEqual([])
    },
  })
})
