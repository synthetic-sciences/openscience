import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { VisualChannel } from "../../src/visual/channel"

const token = "ab".repeat(32)
let seen: { auth: string | null; body: any }[] = []
let reply: () => Response = () => Response.json({ ok: true, result: {} })
let server: ReturnType<typeof Bun.serve>
const saved = {
  url: process.env.OPENSCIENCE_DESKTOP_VISUAL_URL,
  token: process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN,
}
const input = { sessionID: "ses_1", directory: "/tmp/p", action: "capture" as const, args: { a: 1 } }

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({ auth: req.headers.get("authorization"), body: await req.json() })
      return reply()
    },
  })
  process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = `http://127.0.0.1:${server.port}`
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = token
})
afterEach(() => {
  seen = []
})
afterAll(() => {
  server.stop(true)
  for (const [key, value] of [
    ["OPENSCIENCE_DESKTOP_VISUAL_URL", saved.url],
    ["OPENSCIENCE_DESKTOP_VISUAL_TOKEN", saved.token],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test("send maps 200, 409 and 202 to ok, refused and queued", async () => {
  reply = () => Response.json({ ok: true, result: { x: 1 }, images: [{ mime: "image/png", data: "AAA", label: "l" }] })
  expect(await VisualChannel.send(input)).toEqual({
    kind: "ok",
    result: { x: 1 },
    images: [{ mime: "image/png", data: "AAA", label: "l" }],
  })
  expect(seen[0].auth).toBe(`Bearer ${token}`)
  expect(seen[0].body).toEqual(input)
  reply = () => Response.json({ ok: true, result: {} })
  expect(await VisualChannel.send(input)).toEqual({ kind: "ok", result: {}, images: [] })
  reply = () => Response.json({ ok: false, refused: "person" }, { status: 409 })
  expect(await VisualChannel.send(input)).toEqual({ kind: "refused" })
  reply = () => Response.json({ ok: true, queued: true }, { status: 202 })
  expect(await VisualChannel.send(input)).toEqual({ kind: "queued" })
})

test("errors carry the shell's message; odd replies throw clearly", async () => {
  reply = () => Response.json({ ok: false, error: "page crashed" }, { status: 500 })
  await expect(VisualChannel.send(input)).rejects.toThrow("page crashed")
  reply = () => Response.json({ ok: false, error: "bad args" }, { status: 400 })
  await expect(VisualChannel.send(input)).rejects.toThrow("bad args")
  reply = () => new Response("not json", { status: 200 })
  await expect(VisualChannel.send(input)).rejects.toThrow("unreadable reply")
  reply = () => new Response("nope", { status: 401 })
  await expect(VisualChannel.send(input)).rejects.toThrow("401")
})

test("an aborted signal cancels the request", async () => {
  await expect(VisualChannel.send(input, AbortSignal.abort())).rejects.toThrow()
})

test("available is false without both variables or with a malformed token", () => {
  expect(VisualChannel.available()).toBe(true)
  const url = process.env.OPENSCIENCE_DESKTOP_VISUAL_URL
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "short"
  expect(VisualChannel.available()).toBe(false)
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "AB".repeat(32)
  expect(VisualChannel.available()).toBe(false)
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = token
  delete process.env.OPENSCIENCE_DESKTOP_VISUAL_URL
  expect(VisualChannel.available()).toBe(false)
  process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = url
  expect(VisualChannel.available()).toBe(true)
})

test("send throws when unavailable", async () => {
  process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = "x"
  try {
    await expect(VisualChannel.send(input)).rejects.toThrow("The visual engine is unavailable")
  } finally {
    process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN = token
  }
})

test("a shell that is gone is told as the visual engine being unavailable, not the raw connect error", async () => {
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const port = closed.port
  closed.stop(true)
  const before = process.env.OPENSCIENCE_DESKTOP_VISUAL_URL
  process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = `http://127.0.0.1:${port}`
  try {
    await expect(VisualChannel.send(input)).rejects.toThrow(
      "The visual engine is unavailable (the desktop app may have closed)",
    )
    // The call's own abort stays an abort.
    const abort = new AbortController()
    abort.abort()
    const error = await VisualChannel.send(input, abort.signal).catch((e) => e)
    expect(String(error)).not.toContain("unavailable")
  } finally {
    process.env.OPENSCIENCE_DESKTOP_VISUAL_URL = before
  }
})
