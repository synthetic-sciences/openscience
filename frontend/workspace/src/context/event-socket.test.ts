import { expect, test } from "bun:test"
import { openEventSocket } from "./event-socket"

type Event = { n: number }

function serve(open: (socket: Bun.ServerWebSocket<undefined>) => void, read?: () => void) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      new URL(request.url).pathname === "/base/global/event" && server.upgrade(request)
        ? undefined
        : new Response("Not here", { status: 404 }),
    websocket: { open, message: () => read?.() },
  })
  return { url: `http://127.0.0.1:${server.port}/base`, [Symbol.dispose]: () => void server.stop(true) }
}

test("yields the events in order, reports each one as read, and ends with the socket", async () => {
  const reads = { count: 0 }
  using server = serve(
    (socket) => {
      for (const n of [1, 2, 3]) socket.send(JSON.stringify({ n }))
      setTimeout(() => socket.close(), 50)
    },
    () => reads.count++,
  )
  const events = await openEventSocket<Event>({ url: server.url, signal: new AbortController().signal })
  const seen: number[] = []
  for await (const event of events!.stream) seen.push(event.n)
  expect(seen).toEqual([1, 2, 3])
  expect(reads.count).toBe(3)
})

test("skips opening the socket when the page has already cancelled the connection", async () => {
  using server = serve(() => {})
  expect(await openEventSocket<Event>({ url: server.url, signal: AbortSignal.abort() })).toBeUndefined()
})

test("gives nothing when the server does not accept a WebSocket", async () => {
  using server = serve(() => {})
  const signal = new AbortController().signal
  expect(await openEventSocket<Event>({ url: `${server.url}/other`, signal })).toBeUndefined()
})

test("gives nothing when the socket does not open in time", async () => {
  const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const signal = new AbortController().signal
  const url = `http://127.0.0.1:${silent.port}`
  expect(await openEventSocket<Event>({ url, signal, timeout: 50 })).toBeUndefined()
  silent.stop(true)
})

test("ends when the page gives the connection up", async () => {
  using server = serve((socket) => void socket.send(JSON.stringify({ n: 1 })))
  const controller = new AbortController()
  const events = await openEventSocket<Event>({ url: server.url, signal: controller.signal })
  const seen: number[] = []
  for await (const event of events!.stream) {
    seen.push(event.n)
    controller.abort()
  }
  expect(seen).toEqual([1])
})
