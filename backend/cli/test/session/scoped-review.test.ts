import { expect, setSystemTime, test } from "bun:test"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { Identifier } from "../../src/id/id"
import { SessionReview } from "../../src/collaboration/session-review"
import { Server } from "../../src/server/server"
import { mountedFetch } from "../../src/web/base-path"

test("scoped invitations select visible excerpts, attribute comments, enforce revisions and revoke separately", async () => {
  await using dir = await tmpdir({ git: true })
  await Instance.provide({
    directory: dir.path,
    fn: async () => {
      const session = await Session.create({ title: "Unshared project title" }),
        project = Instance.project.id
      const messageID = Identifier.ascending("message")
      await Session.updateMessage({
        id: messageID,
        role: "user",
        sessionID: session.id,
        effort: "normal",
        agent: "general",
        model: { providerID: "local", modelID: "fixture" },
        time: { created: Date.now() },
      })
      async function part(text: string, extra: { synthetic?: boolean } = {}) {
        const id = Identifier.ascending("part")
        await Session.updatePart({ id, sessionID: session.id, messageID, type: "text", text, ...extra })
        return { partID: id, messageID }
      }
      const visible = await part("Mean flow was 4 liters per minute.")
      await part("Independent private project note.")
      const hidden = await part("Internal summary", { synthetic: true })
      const restricted = await part("Private /Users/example/research/raw.csv")
      const input = { title: "Flow review", version: 0, parts: [visible] }
      await expect(SessionReview.update(project, session.id, { ...input, parts: [hidden] })).rejects.toThrow(
        "visible conversation text",
      )
      await expect(SessionReview.update(project, session.id, { ...input, parts: [restricted] })).rejects.toThrow(
        "private paths",
      )
      const room = await SessionReview.update(project, session.id, input)
      expect(room.excerpts).toEqual([{ speaker: "user", text: "Mean flow was 4 liters per minute." }])
      const viewer = SessionReview.invite(
        project,
        session.id,
        { name: "Dana", role: "view", days: 1 },
        "http://localhost",
      )
      const editor = SessionReview.invite(
        project,
        session.id,
        { name: "Jo", role: "comment", days: 1 },
        "http://localhost",
      )
      const read = async (url: string) => (await Server.App().request(url)).text()
      const content = await read(editor.url)
      expect(content).toContain("Mean flow")
      expect(content).not.toContain("private project note")
      expect(content).not.toContain("Unshared project title")
      expect(content).not.toContain("Internal summary")
      expect(await read(viewer.url)).not.toContain("<form")
      const post = (url: string, nonce: string, version = 1) =>
        Server.App().request(url + "/comments", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost" },
          body: new URLSearchParams({
            nonce,
            version: String(version),
            text: "Repeat with six samples.",
            name: "Impersonated",
          }),
        })
      const nonce = crypto.randomUUID()
      expect((await post(viewer.url, nonce)).status).toBe(403)
      expect((await post(editor.url, nonce)).status).toBe(303)
      expect((await post(editor.url, nonce)).status).toBe(303)
      const mounted = mountedFetch(Server.App(), "/lab/app")
      const prefixed = "/lab/app" + new URL(editor.url).pathname
      const page = await mounted(new Request("http://localhost" + prefixed))
      expect(await page.text()).toContain(`action="${prefixed}/comments"`)
      const duplicate = await mounted(
        new Request("http://localhost" + prefixed + "/comments", {
          method: "POST",
          body: new URLSearchParams({ nonce, version: "1", text: "Repeat with six samples." }),
        }),
      )
      expect(duplicate.status).toBe(303)
      expect(duplicate.headers.get("location")).toBe(prefixed)
      expect(SessionReview.get(project, session.id)?.comments).toEqual([
        expect.objectContaining({
          author: "Jo",
          participantID: editor.id,
          text: "Repeat with six samples.",
          version: 1,
        }),
      ])
      await SessionReview.update(project, session.id, { ...input, version: 1 })
      expect((await post(editor.url, crypto.randomUUID())).status).toBe(409)
      expect(SessionReview.revoke("other", session.id, editor.id)).toBe(false)
      expect(SessionReview.revoke(project, session.id, editor.id)).toBe(true)
      expect((await Server.App().request(editor.url)).status).toBe(404)
      expect((await Server.App().request(viewer.url)).status).toBe(200)
      try {
        setSystemTime(new Date(viewer.expires + 100))
        expect((await Server.App().request(viewer.url)).status).toBe(404)
        expect((await post(viewer.url, crypto.randomUUID())).status).toBe(404)
      } finally {
        setSystemTime()
      }
      await Session.remove(session.id)
      expect((await Server.App().request(viewer.url)).status).toBe(404)
    },
  })
})
