/** How long a WebSocket may take to open before the page uses the plain stream. */
const OPEN_MS = 5_000

/** Read the server's events through a WebSocket. A browser opens at most six
 * HTTP/1.1 connections to one server, and a plain event stream holds one for each
 * tab, so a seventh tab could not load. Undefined when the socket does not open. */
export async function openEventSocket<T>(input: { url: string; signal: AbortSignal; timeout?: number }) {
  const url = new URL(`${input.url.replace(/\/+$/, "")}/global/event`)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const socket = new WebSocket(url)
  const queue: T[] = []
  const wait = { wake: () => {}, closed: false }
  const close = () => socket.close()
  input.signal.addEventListener("abort", close, { once: true })
  const timer = setTimeout(close, input.timeout ?? OPEN_MS)
  const opened = await new Promise<boolean>((resolve) => {
    socket.onopen = () => resolve(true)
    socket.onmessage = (event) => {
      queue.push(JSON.parse(event.data) as T)
      wait.wake()
    }
    socket.onclose = () => {
      input.signal.removeEventListener("abort", close)
      wait.closed = true
      wait.wake()
      resolve(false)
    }
  })
  clearTimeout(timer)
  if (!opened) return

  async function* read() {
    try {
      while (true) {
        const event = queue.shift()
        if (event) {
          yield event
          // The server sends more only when earlier events were read.
          if (!wait.closed) socket.send("")
          continue
        }
        if (wait.closed) return
        await new Promise<void>((resolve) => (wait.wake = resolve))
      }
    } finally {
      close()
    }
  }
  return { stream: read() }
}
