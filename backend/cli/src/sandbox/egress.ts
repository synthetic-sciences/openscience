import { isIP } from "net"
import type { Socket, SocketHandler } from "bun"
import type { EgressRules } from "./egress-rules"

/**
 * The proxy that sandboxed commands reach the network through. It runs in the
 * OpenScience process, outside the sandbox, and speaks HTTP: `CONNECT` for TLS,
 * and plain `http://` requests.
 *
 * It holds data for a process that the sandbox exists to contain, so nothing a
 * client or host does may make it keep an unlimited amount: a direction whose
 * other end is slow is paused.
 */
export namespace Egress {
  export type Check = (host: string, port: number) => Promise<EgressRules.Verdict>

  /** A request head beyond this is refused. The tools here send a few hundred bytes. */
  const HEAD_LIMIT = 64 * 1024
  /** For the look-up and the connection together. The system alone waits minutes. */
  const DIAL_TIMEOUT = 30_000
  /** For one address, while others are left to try. */
  const ADDRESS_TIMEOUT = 5_000

  /**
   * One direction, with backpressure. `Socket.write` says how much the socket
   * took; the rest must be kept and sent from its `drain`. The source is paused
   * meanwhile, and `end` waits for what is kept.
   */
  function pump(target: Socket<Client> | Socket<Upstream>) {
    const queue: Buffer[] = []
    const held = {
      source: undefined as Socket<Client> | Socket<Upstream> | undefined,
      ending: false,
      send(chunk: Buffer) {
        const wrote = queue.length ? 0 : Math.max(target.write(chunk), 0)
        if (wrote >= chunk.length) return
        // Copied: the buffer belongs to the caller once this returns.
        queue.push(Buffer.from(chunk.subarray(wrote)))
        held.source?.pause()
      },
      flush() {
        while (queue.length) {
          const wrote = Math.max(target.write(queue[0]!), 0)
          if (wrote < queue[0]!.length) {
            queue[0] = queue[0]!.subarray(wrote)
            return
          }
          queue.shift()
        }
        held.source?.resume()
        if (held.ending) target.end()
      },
      end() {
        held.ending = true
        if (!queue.length) target.end()
      },
    }
    return held
  }

  type Pump = ReturnType<typeof pump>

  /**
   * Bun does not wait for an async `data` handler before it calls it again, so
   * the state changes before each `await`, and is read again after it.
   *
   *   head    — reading the request head
   *   dialing — checking and connecting; the client is paused
   *   linked  — bytes flow both ways
   *   closed  — refused, failed, or the client left
   */
  interface Client {
    phase: "head" | "dialing" | "linked" | "closed"
    buffer: string
    out: Pump
    upstream?: Pump
    /** How much more of the client's data belongs to its one plain request. */
    remaining: number
  }

  interface Upstream {
    client?: Client
    out?: Pump
    /** What the host sent before the client was linked. */
    early: Buffer[]
    closed: boolean
  }

  interface Request {
    host: string
    port: number
    authority: string
    /** The head to send on, for a plain request. */
    head?: string
    /** The length of the body, for a plain request. */
    body: number
  }

  const latin1 = (text: string) => Buffer.from(text, "latin1")

  const answer = (status: string, reason: string, header = "") =>
    latin1(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\n${header}Connection: close\r\n\r\n${reason}\n`)

  function authorityOf(value: string, usual: number) {
    const [, host, text] = /^(\[[^\]]+\]|[^:[\]@/]+)(?::(\d{1,5}))?$/.exec(value) ?? []
    const port = text === undefined ? usual : Number(text)
    if (!host || port < 1 || port > 65535) return
    return { host, port, authority: value }
  }

  function parse(head: string): Request | undefined {
    const [request = "", ...lines] = head.split("\r\n")
    // Only headers that every server reads in the same way: no space before the
    // colon, no line that continues the one above, no lone CR or LF.
    if (lines.some((line) => line !== "" && !/^[!#$%&'*+.^_`|~0-9a-z-]+:[^\r\n]*$/i.test(line))) return
    const [method, target = "", version] = request.split(" ")
    if (!/^[A-Z-]+$/i.test(method ?? "") || !/^HTTP\/1\.[01]$/.test(version ?? "")) return
    if (method === "CONNECT") {
      const to = authorityOf(target, 443)
      return to && { ...to, body: Infinity }
    }
    if (!/^http:\/\//i.test(target) || !URL.canParse(target)) return
    const url = new URL(target)
    const to = authorityOf(url.host, 80)
    if (!to) return
    const named = (line: string) => line.slice(0, line.indexOf(":")).toLowerCase()
    const lengths = lines
      .filter((line) => named(line) === "content-length")
      .map((line) => line.split(":")[1]?.trim() ?? "")
    if (lengths.length > 1 || lengths.some((length) => !/^\d{1,15}$/.test(length))) return
    return {
      ...to,
      // A client may send its next request, for another host, on the same
      // connection. That one must be checked as well, so this connection ends
      // after one request, and what follows its body is dropped.
      body: lines.some((line) => named(line) === "transfer-encoding") ? Infinity : Number(lengths[0] ?? 0),
      head: [
        `${method} ${url.pathname}${url.search} ${version}`,
        `Host: ${url.host}`,
        "Connection: close",
        ...lines.filter((line) => !/^(proxy-.*|host|connection)$/.test(named(line))),
        "\r\n",
      ].join("\r\n"),
    }
  }

  /** Connect to the first address that answers. IPv4 goes first, because many
   * networks give IPv6 addresses for a host and then cannot reach them. */
  async function dial(addresses: readonly string[], port: number, wanted: () => boolean) {
    const order = [...addresses].sort((a, b) => isIP(a) - isIP(b))
    for (const [index, hostname] of order.entries()) {
      if (!wanted()) return
      const state: Upstream = { early: [], closed: false }
      const pending = Bun.connect<Upstream>({ hostname, port, data: state, socket: upstreamHandlers })
      const last = index === order.length - 1
      const socket = await (last ? pending : Promise.race([pending, Bun.sleep(ADDRESS_TIMEOUT)])).catch(() => undefined)
      if (socket) return socket
      // It can still connect later, when nobody waits for it.
      pending.then(
        (late) => late.terminate(),
        () => undefined,
      )
    }
  }

  const upstreamHandlers: SocketHandler<Upstream> = {
    data(sock, chunk) {
      if (sock.data.client) return sock.data.client.out.send(chunk)
      sock.data.early.push(Buffer.from(chunk))
      sock.pause()
    },
    drain: (sock) => sock.data.out?.flush(),
    close(sock) {
      sock.data.closed = true
      sock.data.client?.out.end()
    },
    error(sock) {
      sock.data.closed = true
      sock.data.client?.out.end()
    },
  }

  export interface Options {
    check: Check
    onEvent?: (line: string) => void
    dialTimeout?: number
  }

  /** Listen on a socket file, whose folder decides who may connect (Linux). */
  export function serveProxy(input: Options & { socket: string }): Bun.UnixSocketListener<Client>
  /** Listen on a local port. Every program on the computer can reach a port, so
   * each request must carry the secret (macOS). */
  export function serveProxy(
    input: Options & { hostname: string; port: number; secret: string },
  ): Bun.TCPSocketListener<Client>
  export function serveProxy(
    input: Options & ({ socket: string } | { hostname: string; port: number; secret: string }),
  ) {
    const log = input.onEvent ?? (() => {})
    const authorization =
      "secret" in input ? `Basic ${Buffer.from(`os:${input.secret}`).toString("base64")}` : undefined

    const refuse = (client: Socket<Client>, message: Buffer) => {
      client.data.phase = "closed"
      client.data.buffer = ""
      client.resume()
      client.data.out.send(message)
      client.data.out.end()
    }

    const forward = (client: Client, chunk: Buffer) => {
      const part = chunk.subarray(0, client.remaining)
      client.remaining -= part.length
      if (part.length) client.upstream?.send(part)
    }

    const link = async (client: Socket<Client>, request: Request) => {
      const held = client.data
      const { host, port, authority } = request
      const waiting = () => held.phase === "dialing"
      const timer = setTimeout(() => {
        if (!waiting()) return
        log(`timeout ${authority}`)
        refuse(client, answer("504 Gateway Timeout", `Timed out connecting to ${authority}.`))
      }, input.dialTimeout ?? DIAL_TIMEOUT)
      try {
        const verdict = await input.check(host, port).catch((error) => {
          log(`check failed for ${authority}: ${error}`)
          return { refused: `${host} could not be checked against the list of allowed hosts` }
        })
        if (!waiting()) return
        if ("refused" in verdict) {
          log(`refused ${authority}: ${verdict.refused}`)
          return refuse(client, answer("403 Forbidden", `OpenScience refused this connection: ${verdict.refused}.`))
        }
        const upstream = await dial(verdict.addresses, port, waiting)
        if (!waiting()) return void upstream?.terminate()
        if (!upstream || upstream.data.closed) {
          log(`unreachable ${authority}`)
          return refuse(client, answer("502 Bad Gateway", `Cannot reach ${authority}.`))
        }
        log(`connected ${authority}`)
        held.phase = "linked"
        held.upstream = pump(upstream)
        held.upstream.source = client
        held.out.source = upstream
        held.remaining = request.body
        upstream.data.out = held.upstream
        // Resumed first: sending can pause them again.
        upstream.resume()
        client.resume()
        if (request.head) held.upstream.send(latin1(request.head))
        else held.out.send(latin1("HTTP/1.1 200 Connection Established\r\n\r\n"))
        for (const chunk of upstream.data.early.splice(0)) held.out.send(chunk)
        upstream.data.client = held
        const rest = latin1(held.buffer)
        held.buffer = ""
        forward(held, rest)
      } finally {
        clearTimeout(timer)
      }
    }

    const leave = (client: Socket<Client>) => {
      client.data.phase = "closed"
      client.data.buffer = ""
      client.data.upstream?.end()
    }

    const socket: SocketHandler<Client> = {
      open(client) {
        client.data = { phase: "head", buffer: "", out: pump(client), remaining: 0 }
      },
      data(client, chunk) {
        const held = client.data
        if (held.phase === "linked") return forward(held, chunk)
        if (held.phase === "closed") return
        held.buffer += chunk.toString("latin1")
        if (held.phase === "dialing") return
        const end = held.buffer.indexOf("\r\n\r\n")
        if (end > HEAD_LIMIT || (end === -1 && held.buffer.length > HEAD_LIMIT))
          return refuse(client, answer("431 Request Header Fields Too Large", "The proxy request is too long."))
        if (end === -1) return
        const head = held.buffer.slice(0, end)
        if (authorization && !head.split("\r\n").some((line) => credentials(line) === authorization))
          return refuse(
            client,
            answer(
              "407 Proxy Authentication Required",
              "The proxy needs its secret.",
              'Proxy-Authenticate: Basic realm="openscience"\r\n',
            ),
          )
        const request = parse(head)
        if (!request) return refuse(client, answer("400 Bad Request", "This is not a proxy request."))
        held.buffer = held.buffer.slice(end + 4)
        held.phase = "dialing"
        client.pause()
        void link(client, request)
      },
      drain: (client) => client.data.out.flush(),
      close: leave,
      error: leave,
    }
    return "socket" in input
      ? Bun.listen<Client>({ unix: input.socket, socket })
      : Bun.listen<Client>({ hostname: input.hostname, port: input.port, socket })
  }

  const credentials = (line: string) => /^proxy-authorization:\s*(.*?)\s*$/i.exec(line)?.[1]
}
