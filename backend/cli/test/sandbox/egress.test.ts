import { afterEach, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import type { Socket } from "bun"
import { Egress } from "../../src/sandbox/egress"

// The rules have their own tests. Here every listed name leads to a local
// server, which stands for the host.

const opened: Array<() => void> = []

afterEach(() => {
  for (const stop of opened.splice(0)) stop()
})

const listed =
  (hosts: string[], addresses = ["127.0.0.1"]): Egress.Check =>
  async (host) =>
    hosts.includes(host) ? { addresses } : { refused: `${host} is not on the list of allowed hosts` }

function proxy(check: Egress.Check, dialTimeout?: number) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "egress-"))
  const socket = path.join(folder, "p.sock")
  const server = Egress.serveProxy({ socket, check, dialTimeout })
  opened.push(() => {
    server.stop(true)
    fs.rmSync(folder, { recursive: true, force: true })
  })
  return socket
}

type Connection = { text: string; bytes: number; closed: boolean }

/** A server that keeps what each connection sent. `reply` answers once, after
 * the end of the request head. */
function origin(reply?: (sock: Socket<Connection>) => void) {
  const seen: Connection[] = []
  const server = Bun.listen<Connection>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        sock.data = { text: "", bytes: 0, closed: false }
        seen.push(sock.data)
      },
      data(sock, chunk) {
        const answered = sock.data.text.includes("\r\n\r\n")
        sock.data.text += chunk.toString("latin1")
        sock.data.bytes += chunk.length
        if (!answered && sock.data.text.includes("\r\n\r\n")) reply?.(sock)
      },
      close(sock) {
        sock.data.closed = true
      },
      error() {},
    },
  })
  opened.push(() => server.stop(true))
  return { port: server.port, seen }
}

/** Send `pieces` one after the other, and give everything that came back. */
async function talk(to: { unix: string } | { hostname: string; port: number }, pieces: string[], gap = 5) {
  const answer = { text: "" }
  const done = Promise.withResolvers<string>()
  const timeout = setTimeout(() => done.reject(new Error(`no end of the answer; so far: ${answer.text}`)), 10_000)
  const socket = {
    data(_sock: Socket<undefined>, chunk: Buffer) {
      answer.text += chunk.toString("latin1")
    },
    close: () => done.resolve(answer.text),
    error: () => done.resolve(answer.text),
  }
  const client =
    "unix" in to
      ? await Bun.connect<undefined>({ unix: to.unix, socket })
      : await Bun.connect<undefined>({ hostname: to.hostname, port: to.port, socket })
  for (const piece of pieces) {
    client.write(piece)
    await Bun.sleep(gap)
  }
  return done.promise.finally(() => clearTimeout(timeout))
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10)
}

const connect = (authority: string, extra = "") => `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${extra}\r\n`

const hello = (sock: Socket<Connection>) => {
  sock.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
  sock.end()
}

test("a tunnel to a listed host carries bytes in both directions", async () => {
  const host = origin(hello)
  const answer = await talk({ unix: proxy(listed(["host.example"])) }, [
    connect(`host.example:${host.port}`),
    "GET / HTTP/1.1\r\n\r\n",
  ])
  expect(answer).toStartWith("HTTP/1.1 200 Connection Established\r\n\r\n")
  expect(answer).toEndWith("hello")
  expect(host.seen[0]!.text).toBe("GET / HTTP/1.1\r\n\r\n")
})

test("a refusal is a 403 with the reason, and nothing is dialled", async () => {
  const host = origin(hello)
  const answer = await talk({ unix: proxy(listed(["host.example"])) }, [connect(`other.example:${host.port}`)])
  expect(answer).toStartWith("HTTP/1.1 403 Forbidden")
  expect(answer).toContain("other.example is not on the list of allowed hosts")
  expect(host.seen).toHaveLength(0)
})

test("the check gets the host and the port, with the usual port when none is given", async () => {
  const asked: Array<[string, number]> = []
  const socket = proxy(async (host, port) => {
    asked.push([host, port])
    return { refused: "no" }
  })
  await talk({ unix: socket }, [connect("a.example:8443")])
  await talk({ unix: socket }, [connect("a.example")])
  await talk({ unix: socket }, ["GET http://a.example/x HTTP/1.1\r\n\r\n"])
  await talk({ unix: socket }, [connect("[::1]:443")])
  expect(asked).toEqual([
    ["a.example", 8443],
    ["a.example", 443],
    ["a.example", 80],
    ["[::1]", 443],
  ])
})

test.each([
  connect("a.example:99999"),
  connect("a.example:x"),
  connect(""),
  "GET /x HTTP/1.1\r\n\r\n",
  "GET ftp://a.example/x HTTP/1.1\r\n\r\n",
  "GET https://a.example/x HTTP/1.1\r\n\r\n",
  "\r\n\r\n",
])("a request that is not a proxy request is refused: %j", async (head) => {
  const answer = await talk({ unix: proxy(async () => ({ addresses: ["127.0.0.1"] })) }, [head])
  expect(answer).toStartWith("HTTP/1.1 400 Bad Request")
})

test("a check that fails refuses the connection", async () => {
  const socket = proxy(async () => {
    throw new Error("settings cannot be read")
  })
  expect(await talk({ unix: socket }, [connect("a.example:443")])).toStartWith("HTTP/1.1 403 Forbidden")
})

test("the next address is used when the first does not answer", async () => {
  const host = origin(hello)
  // Nothing listens on 127.0.0.2 with this port: the server above has 127.0.0.1 only.
  const socket = proxy(listed(["host.example"], ["::1", "127.0.0.2", "127.0.0.1"]))
  const answer = await talk({ unix: socket }, [connect(`host.example:${host.port}`), "GET / HTTP/1.1\r\n\r\n"])
  expect(answer).toEndWith("hello")
})

test("a host that no address reaches gives a 502", async () => {
  // A port that nothing listens on any more. macOS gives no answer at all for 127.0.0.2.
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = server.port
  server.stop(true)
  const socket = proxy(listed(["host.example"]))
  const answer = await talk({ unix: socket }, [connect(`host.example:${port}`)])
  expect(answer).toStartWith("HTTP/1.1 502 Bad Gateway")
  expect(answer).toContain("host.example")
})

test("plain HTTP goes out in origin form, with the checked host and without proxy headers", async () => {
  const host = origin(hello)
  const target = `host.example:${host.port}`
  const answer = await talk({ unix: proxy(listed(["host.example"])) }, [
    `GET http://${target}/a?b=c HTTP/1.1\r\nHost: other.example\r\nProxy-Authorization: Basic eA==\r\nAccept: */*\r\n\r\n`,
  ])
  expect(answer).toEndWith("hello")
  expect(host.seen[0]!.text).toBe(`GET /a?b=c HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\nAccept: */*\r\n\r\n`)
})

test("a second request on one plain HTTP connection does not reach the first host", async () => {
  const host = origin((sock) => void setTimeout(() => hello(sock), 100))
  const target = `host.example:${host.port}`
  await talk({ unix: proxy(listed(["host.example"])) }, [
    `POST http://${target}/one HTTP/1.1\r\nContent-Length: 3\r\n\r\nabc`,
    "GET http://other.example/two HTTP/1.1\r\n\r\n",
  ])
  expect(host.seen).toHaveLength(1)
  expect(host.seen[0]!.text).toEndWith("\r\n\r\nabc")
})

test("a length that is not a number, and a hidden second Host, never leave", async () => {
  const host = origin(hello)
  const target = `host.example:${host.port}`
  const socket = proxy(listed(["host.example"]))
  for (const head of [
    "Content-Length: -1\r\n",
    "Content-Length: 3x\r\n",
    "Content-Length: 1\r\nContent-Length: 30\r\n",
    "X-One: 1\nHost: other.example\r\n",
    "Host : other.example\r\n",
    "X-One: 1\r\n Host: other.example\r\n",
    " Transfer-Encoding: chunked\r\n",
    "X-One: 1\rHost: other.example\r\n",
    "no colon\r\n",
  ]) {
    const reply = await talk({ unix: socket }, [
      `POST http://${target}/ HTTP/1.1\r\n${head}\r\nGET / HTTP/1.1\r\nHost: other.example\r\n\r\n`,
    ])
    expect(reply, JSON.stringify(head)).toStartWith("HTTP/1.1 400")
  }
  const lines = [`GET http://${target}/ HTTP/1.1\nHost: other.example`, `GET\nX http://${target}/ HTTP/1.1`]
  for (const line of lines)
    expect(await talk({ unix: socket }, [`${line}\r\n\r\n`]), JSON.stringify(line)).toStartWith("HTTP/1.1 400")
  expect(host.seen).toHaveLength(0)
})

test("a body that arrives in pieces during a slow check makes one connection", async () => {
  // The body can come after the head, so the server answers when it has both.
  const host = origin((sock) => void until(() => sock.data.text.endsWith("ghi")).then(() => hello(sock)))
  const slow = listed(["host.example"])
  const socket = proxy(async (name, port) => {
    await Bun.sleep(60)
    return slow(name, port)
  })
  await talk({ unix: socket }, [
    `POST http://host.example:${host.port}/ids HTTP/1.1\r\nContent-Length: 9\r\n\r\n`,
    "abc",
    "def",
    "ghi",
  ])
  expect(host.seen).toHaveLength(1)
  expect(host.seen[0]!.text).toEndWith("abcdefghi")
})

test("a client that leaves during the check leaves no connection open", async () => {
  const host = origin()
  const gate = Promise.withResolvers<void>()
  const asked = { count: 0 }
  const socket = proxy(async () => {
    asked.count++
    await gate.promise
    return { addresses: ["127.0.0.1"] }
  })
  const client = await Bun.connect<undefined>({ unix: socket, socket: { data() {}, error() {} } })
  client.write(connect(`host.example:${host.port}`))
  await until(() => asked.count === 1)
  client.end()
  await Bun.sleep(50)
  gate.resolve()
  await Bun.sleep(150)
  expect(asked.count).toBe(1)
  expect(host.seen.filter((item) => !item.closed)).toEqual([])
})

test("megabytes survive byte for byte, in both directions", async () => {
  const size = 8 * 1024 * 1024
  // Not one repeated byte, so a lost, doubled or moved piece shows.
  const sample = Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 13)) % 251))
  const echo = Bun.listen<{ out: Buffer[] }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        sock.data = { out: [] }
      },
      data(sock, chunk) {
        sock.data.out.push(Buffer.from(chunk))
        flush(sock)
      },
      drain: flush,
      error() {},
    },
  })
  function flush(sock: Socket<{ out: Buffer[] }>) {
    while (sock.data.out.length) {
      const wrote = sock.write(sock.data.out[0]!)
      if (wrote < sock.data.out[0]!.length) {
        if (wrote > 0) sock.data.out[0] = sock.data.out[0]!.subarray(wrote)
        return
      }
      sock.data.out.shift()
    }
  }
  opened.push(() => echo.stop(true))

  const got: Buffer[] = []
  const state = { sent: 0, received: 0, open: false }
  const done = Promise.withResolvers<void>()
  const upload = (sock: Socket<undefined>) => {
    while (state.open && state.sent < size) {
      const wrote = sock.write(sample.subarray(state.sent))
      if (wrote <= 0) return
      state.sent += wrote
    }
  }
  const client = await Bun.connect<undefined>({
    unix: proxy(listed(["host.example"])),
    socket: {
      data(sock, chunk) {
        const start = state.open ? 0 : chunk.indexOf("\r\n\r\n") + 4
        state.open = true
        got.push(Buffer.from(chunk.subarray(start)))
        state.received += chunk.length - start
        if (state.received >= size) done.resolve()
        upload(sock)
      },
      drain: upload,
      close: () => done.reject(new Error("closed early")),
      error: () => done.reject(new Error("failed")),
    },
  })
  client.write(connect(`host.example:${echo.port}`))
  await done.promise
  client.end()
  expect(Buffer.concat(got).equals(sample)).toBe(true)
}, 60_000)

/** Send as much as the other end takes, for `ms`. */
async function flood(unix: string, head: string, ms: number) {
  const chunk = Buffer.alloc(1 << 20, 0x41)
  const state = { sent: 0, answer: "", done: false }
  const push = (sock: Socket<undefined>) => {
    while (!state.done) {
      const wrote = sock.write(chunk)
      if (wrote <= 0) return
      state.sent += wrote
    }
  }
  const end = Promise.withResolvers<void>()
  const client = await Bun.connect<undefined>({
    unix,
    socket: {
      drain: push,
      data: (_sock, data) => void (state.answer += data.toString("latin1")),
      close: () => end.resolve(),
      error: () => end.resolve(),
    },
  })
  if (head) client.write(head)
  push(client)
  await Promise.race([end.promise, Bun.sleep(ms)])
  state.done = true
  client.terminate()
  return state
}

const LIMIT = 16 * 1024 * 1024

test("a request head that never ends is refused, not kept", async () => {
  const result = await flood(proxy(listed([])), "", 2_000)
  expect(result.answer).toContain("431 Request Header Fields Too Large")
  expect(result.sent).toBeLessThan(LIMIT)
})

test("a client cannot fill the memory while its host is looked up", async () => {
  const result = await flood(
    proxy(() => new Promise(() => {})),
    connect("host.example:443"),
    1_000,
  )
  expect(result.answer).toBe("")
  expect(result.sent).toBeLessThan(LIMIT)
})

test("an upload to a host that stops reading waits, and is not kept in memory", async () => {
  const stalled = Bun.listen<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    socket: { open: (sock) => void sock.pause(), data() {}, error() {} },
  })
  opened.push(() => stalled.stop(true))
  const result = await flood(proxy(listed(["host.example"])), connect(`host.example:${stalled.port}`), 1_500)
  expect(result.answer).toContain("200 Connection Established")
  expect(result.sent).toBeLessThan(LIMIT)
})

test("a check or connection that takes too long gives a 504", async () => {
  const answer = await talk({ unix: proxy(() => new Promise(() => {}), 100) }, [connect("host.example:443")])
  expect(answer).toStartWith("HTTP/1.1 504 Gateway Timeout")
  expect(answer).toContain("host.example:443")
})

// macOS has no network namespace, so the proxy listens on a local port there.
// Any program on the computer can reach a port, so it asks for a secret.
function onPort(check: Egress.Check) {
  const server = Egress.serveProxy({ hostname: "127.0.0.1", port: 0, secret: "right", check })
  opened.push(() => server.stop(true))
  return { hostname: server.hostname, port: server.port }
}

const basic = (secret: string) => `Proxy-Authorization: Basic ${Buffer.from(`os:${secret}`).toString("base64")}\r\n`

test("on a port, a request without the right secret is refused before the check", async () => {
  const asked = { count: 0 }
  const at = onPort(async () => {
    asked.count++
    return { refused: "no" }
  })
  expect(at.hostname).toBe("127.0.0.1")
  expect(await talk(at, [connect("a.example:443")])).toStartWith("HTTP/1.1 407 Proxy Authentication Required")
  expect(await talk(at, [connect("a.example:443", basic("wrong"))])).toStartWith("HTTP/1.1 407")
  expect(asked.count).toBe(0)
  expect(await talk(at, [connect("a.example:443", basic("right"))])).toStartWith("HTTP/1.1 403")
  expect(asked.count).toBe(1)
})
