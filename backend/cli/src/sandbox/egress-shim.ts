import type { Socket } from "bun"

/**
 * The helper inside the Linux sandbox. Tools want a proxy at a host and port,
 * and the proxy is a socket file there, so this passes bytes from one to the
 * other. It runs as its own small program: its text is written to a file, and
 * the program that runs OpenScience also runs that file, as Bun. It must not use
 * anything from outside the function.
 */
async function shim() {
  type End = { queue: Uint8Array[]; ending: boolean; peer?: Socket<End> }
  const [socket, port, ready] = process.argv.slice(2) as [string, string, string]

  const flush = (sock: Socket<End>) => {
    const held = sock.data
    while (held.queue.length) {
      const wrote = Math.max(sock.write(held.queue[0]!), 0)
      if (wrote < held.queue[0]!.length) {
        held.queue[0] = held.queue[0]!.subarray(wrote)
        return
      }
      held.queue.shift()
    }
    held.peer?.resume()
    if (held.ending) sock.end()
  }
  const send = (sock: Socket<End>, from: Socket<End>, chunk: Uint8Array) => {
    sock.data.queue.push(new Uint8Array(chunk))
    flush(sock)
    if (sock.data.queue.length) from.pause()
  }
  const finish = (sock?: Socket<End>) => {
    if (!sock) return
    sock.data.ending = true
    if (!sock.data.queue.length) sock.end()
  }
  const common = {
    data: (sock: Socket<End>, chunk: Uint8Array) => {
      if (sock.data.peer) send(sock.data.peer, sock, chunk)
      // Bytes that were already on the way when the pause below took effect.
      else sock.data.queue.push(new Uint8Array(chunk))
    },
    drain: flush,
    close: (sock: Socket<End>) => {
      sock.data.ending = true
      finish(sock.data.peer)
    },
    error: (sock: Socket<End>) => finish(sock.data.peer),
  }
  Bun.listen<End>({
    hostname: "127.0.0.1",
    port: Number(port),
    socket: {
      ...common,
      open(client) {
        client.data = { queue: [], ending: false }
        client.pause()
        Bun.connect<End>({ unix: socket, data: { queue: [], ending: false }, socket: common }).then(
          (proxy) => {
            if (client.data.ending) return proxy.end()
            const early = client.data.queue.splice(0)
            client.data.peer = proxy
            proxy.data.peer = client
            client.resume()
            for (const chunk of early) send(proxy, client, chunk)
          },
          () => client.end(),
        )
      },
    },
  })
  await Bun.write(ready, "")
}

/** The files of the folder that the sandbox gets. */
export const SOCKET = "proxy.sock"
export const HELPER = "shim.js"

export const source = `(${shim.toString()})()\n`
