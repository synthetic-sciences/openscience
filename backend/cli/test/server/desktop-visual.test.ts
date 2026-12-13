import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { Server } from "../../src/server/server"
import { VisualNotes } from "../../src/visual/notes"

const key = "OPENSCIENCE_DESKTOP_VISUAL_TOKEN"
const previous = process.env[key]
const authKey = "OPENSCIENCE_AUTH_TOKEN"
const previousAuth = process.env[authKey]
const token = "cd".repeat(32)

const post = (body: unknown, headers?: HeadersInit) =>
  Server.App().fetch(
    new Request("http://127.0.0.1:4096/desktop/visual/notes", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  )

describe.serial("desktop visual notes route", () => {
  beforeAll(() => {
    process.env[key] = token
    delete process.env[authKey]
  })
  beforeEach(() => VisualNotes.clear("ses_route"))
  afterAll(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    if (previousAuth !== undefined) process.env[authKey] = previousAuth
  })

  test("needs the visual token and records the note", async () => {
    const note = { sessionID: "ses_route", note: "took_over" }
    expect((await post(note)).status).toBe(401)
    expect((await post(note, { authorization: `Bearer ${"0".repeat(64)}` })).status).toBe(401)
    expect(VisualNotes.take("ses_route")).toBeUndefined()
    const ok = await post(note, { authorization: `Bearer ${token}` })
    expect(ok.status).toBe(204)
    expect(VisualNotes.take("ses_route")?.notes).toEqual(["took_over"])
  })

  test("rejects a bad body", async () => {
    const auth = { authorization: `Bearer ${token}` }
    expect((await post({ sessionID: "ses_route", note: "other" }, auth)).status).toBe(400)
    expect((await post({ note: "took_over" }, auth)).status).toBe(400)
    expect((await post("{", auth)).status).toBe(400)
  })

  test("is 401 for everything when the token is unset", async () => {
    delete process.env[key]
    try {
      const response = await post({ sessionID: "ses_route", note: "took_over" }, { authorization: "Bearer " })
      expect(response.status).toBe(401)
    } finally {
      process.env[key] = token
    }
  })

  test("deployment auth does not block the shell, and the route stays token-gated under it", async () => {
    process.env[authKey] = "shared-lab-secret"
    try {
      const note = { sessionID: "ses_route", note: "handed_back" }
      expect((await post(note, { authorization: "Bearer shared-lab-secret" })).status).toBe(401)
      expect((await post(note)).status).toBe(401)
      expect((await post(note, { authorization: `Bearer ${token}` })).status).toBe(204)
    } finally {
      delete process.env[authKey]
    }
  })
})
