import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createControl } from "../../../../frontend/desktop/src/visual/control.mjs"
import { createNotePusher, startChannel } from "../../../../frontend/desktop/src/visual/channel.mjs"

type Channel = Awaited<ReturnType<typeof startChannel>>
const open: Channel[] = []
afterEach(async () => {
  while (open.length) await open.pop()!.close()
})

async function start(execute: (cmd: any, signal: AbortSignal) => Promise<any>, control = createControl()) {
  const channel = await startChannel({ control, execute })
  open.push(channel)
  return { channel, control }
}

const command = (over: Record<string, unknown> = {}) => ({
  sessionID: "ses_1",
  directory: "/tmp/project",
  action: "capture",
  args: {},
  ...over,
})

function post(channel: Channel, body: unknown, token: string | null = channel.token, path = "/command") {
  return fetch(`${channel.url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}

test("rejects a missing or wrong token with 401, compared in constant time", async () => {
  const { channel } = await start(async () => ({ result: {} }))
  expect(channel.token).toMatch(/^[0-9a-f]{64}$/)
  expect((await post(channel, command(), null)).status).toBe(401)
  expect((await post(channel, command(), "0".repeat(64))).status).toBe(401)
  expect((await post(channel, command(), "short")).status).toBe(401)
  expect((await post(channel, command())).status).toBe(200)
  const source = readFileSync(new URL("../../../../frontend/desktop/src/visual/channel.mjs", import.meta.url), "utf8")
  expect(source).toContain("timingSafeEqual")
})

test("only POST /command is routed; anything else is 404", async () => {
  const { channel } = await start(async () => ({ result: {} }))
  expect((await post(channel, command(), channel.token, "/other")).status).toBe(404)
  expect(
    (await fetch(`${channel.url}/command`, { headers: { Authorization: `Bearer ${channel.token}` } })).status,
  ).toBe(404)
})

test("startChannel validates a given token", async () => {
  await expect(
    startChannel({ control: createControl(), execute: async () => ({ result: {} }), token: "nope" }),
  ).rejects.toThrow()
  const token = "ab".repeat(32)
  const channel = await startChannel({ control: createControl(), execute: async () => ({ result: {} }), token })
  open.push(channel)
  expect(channel.token).toBe(token)
})

test("routes a command through the control queue to execute and returns images", async () => {
  const seen: any[] = []
  const images = [{ mime: "image/png", data: "AAAA", label: "one" }]
  const { channel } = await start(async (cmd, signal) => {
    seen.push([cmd, signal instanceof AbortSignal])
    return { result: { title: "x" }, images }
  })
  const res = await post(channel, command({ args: { a: 1 } }))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ ok: true, result: { title: "x" }, images })
  expect(seen).toEqual([[command({ args: { a: 1 } }), true]])
  const plain = await start(async () => ({ result: { n: 1 } }))
  const body: any = await (await post(plain.channel, command())).json()
  expect(body.ok).toBe(true)
  expect(body.images ?? []).toEqual([])
})

test("a missing args is treated as an empty object", async () => {
  let got: any
  const { channel } = await start(async (cmd) => ((got = cmd), { result: {} }))
  const { args: _args, ...noArgs } = command()
  expect((await post(channel, noArgs)).status).toBe(200)
  expect(got.args).toEqual({})
})

test("an executor that rejects gives 500 and the server keeps serving", async () => {
  let n = 0
  const { channel } = await start(async () => {
    if (n++ === 0) throw new Error("boom")
    return { result: {} }
  })
  const res = await post(channel, command())
  expect(res.status).toBe(500)
  expect(await res.json()).toEqual({ ok: false, error: "boom" })
  expect((await post(channel, command())).status).toBe(200)
})

test("returns 409 with refused: person for act while the person has control", async () => {
  let ran = false
  const { channel, control } = await start(async () => ((ran = true), { result: {} }))
  control.takeOver("ses_1")
  const res = await post(channel, command({ action: "act" }))
  expect(res.status).toBe(409)
  expect(await res.json()).toEqual({ ok: false, refused: "person" })
  expect(ran).toBe(false)
})

test("returns 202 queued for an open of another file during person control", async () => {
  let ran = false
  const { channel, control } = await start(async () => ((ran = true), { result: {} }))
  control.takeOver("ses_1")
  const res = await post(channel, command({ action: "open", args: { file: "/tmp/project/a.html" } }))
  expect(res.status).toBe(202)
  expect(await res.json()).toEqual({ ok: true, queued: true })
  expect(ran).toBe(false)
})

test("rejects bodies over 1 MB and unknown actions with 400", async () => {
  const { channel } = await start(async () => ({ result: {} }))
  const big = await post(channel, command({ args: { pad: "x".repeat(1_100_000) } }))
  expect(big.status).toBe(400)
  const cases = [
    "not json",
    "[]",
    "null",
    command({ action: "explode" }),
    command({ sessionID: "" }),
    command({ sessionID: 5 }),
    command({ directory: "relative/dir" }),
    command({ directory: undefined }),
    command({ args: [] }),
    command({ args: "x" }),
  ]
  for (const body of cases) {
    const res = await post(channel, body)
    expect(res.status).toBe(400)
    const json: any = await res.json()
    expect(json.ok).toBe(false)
    expect(typeof json.error).toBe("string")
  }
  expect((await post(channel, command())).status).toBe(200)
})

function fakeFetch(failures: number) {
  const calls: any[] = []
  let left = failures
  const fn = async (url: string, init: any) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    if (left-- > 0) throw new Error("down")
    return new Response("{}", { status: 200 })
  }
  return { fn: fn as unknown as typeof fetch, calls }
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))

test("a note pushed while the sidecar is down is resent in order once it answers", async () => {
  const { fn, calls } = fakeFetch(2)
  const pusher = createNotePusher({
    sidecar: () => "http://127.0.0.1:9",
    token: "t".repeat(64),
    fetch: fn,
    retryMs: 10,
    log: () => {},
  })
  pusher.push("ses_1", "took_over")
  pusher.push("ses_1", "handed_back")
  await settle()
  pusher.close()
  const ok = calls.slice(2)
  expect(ok.map((c) => c.body)).toEqual([
    { sessionID: "ses_1", note: "took_over" },
    { sessionID: "ses_1", note: "handed_back" },
  ])
  expect(calls[0].url).toBe("http://127.0.0.1:9/desktop/visual/notes")
  expect(calls[0].init.method).toBe("POST")
  expect(calls[0].init.headers.Authorization).toBe(`Bearer ${"t".repeat(64)}`)
  expect(calls[0].init.headers["Content-Type"]).toBe("application/json")
})

test("a note is dropped and logged after three failed attempts; the next note still goes", async () => {
  const logs: unknown[][] = []
  let first = true
  const calls: any[] = []
  const fn = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.note === "took_over") return new Response("{}", { status: 500 })
    first = false
    return new Response("{}", { status: 200 })
  }) as unknown as typeof fetch
  const pusher = createNotePusher({
    sidecar: () => "http://x",
    token: "t",
    fetch: fn,
    retryMs: 10,
    log: (...a) => logs.push(a),
  })
  pusher.push("ses_1", "took_over")
  pusher.push("ses_1", "handed_back")
  await settle()
  pusher.close()
  expect(calls.filter((c) => c.note === "took_over").length).toBe(3)
  expect(calls.at(-1)).toEqual({ sessionID: "ses_1", note: "handed_back" })
  expect(first).toBe(false)
  expect(logs.length).toBe(1)
})

test("an unknown sidecar address counts as a failed attempt; a new push flushes at once", async () => {
  const { fn, calls } = fakeFetch(0)
  let url: string | undefined
  const pusher = createNotePusher({ sidecar: () => url, token: "t", fetch: fn, retryMs: 60_000, log: () => {} })
  pusher.push("ses_1", "took_over")
  await settle(20)
  expect(calls.length).toBe(0)
  url = "http://y"
  pusher.push("ses_1", "handed_back")
  await settle(50)
  pusher.close()
  expect(calls.map((c) => c.body.note)).toEqual(["took_over", "handed_back"])
})

test("push answers whether the sidecar got the note: true once sent, false when dropped or closed", async () => {
  const fn = (async (_url: string, init: any) =>
    new Response("{}", { status: JSON.parse(init.body).note === "took_over" ? 500 : 200 })) as unknown as typeof fetch
  const pusher = createNotePusher({ sidecar: () => "http://x", token: "t", fetch: fn, retryMs: 10, log: () => {} })
  const dropped = pusher.push("ses_1", "took_over")
  const sent = pusher.push("ses_1", "handed_back")
  expect(await sent).toBe(true)
  expect(await dropped).toBe(false)

  const down = createNotePusher({ sidecar: () => undefined, token: "t", retryMs: 60_000, log: () => {} })
  const waiting = down.push("ses_1", "handed_back")
  down.close()
  expect(await waiting).toBe(false)
})
