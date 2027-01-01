/** How long a WebSocket may take to open before the page uses the plain stream. */
const OPEN_MS = 5_000

/** Read the server's events through a WebSocket. A browser opens at most six
 * HTTP/1.1 connections to one server, and a plain event stream holds one for each
 * tab, so a seventh tab could not load. Undefined when the socket does not open. */
export async function openEventSocket<T>(input: { url: string; signal: AbortSignal; timeout?: number }) {
  if (input.signal.aborted) return
  const url = new URL(`${input.url.replace(/\/+$/, "")}/global/event`)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const socket = new WebSocket(url)
  const queue: T[] = []
  const wait = { wake: () => {}, closed: false }
  const opened = await new Promise<boolean>((resolve) => {
    // A browser policy can block the socket and fire error without ever firing close.
    const close = () => {
      if (wait.closed) return
      wait.closed = true
      clearTimeout(timer)
      input.signal.removeEventListener("abort", close)
      wait.wake()
      resolve(false)
      socket.close()
    }
    const timer = setTimeout(close, input.timeout ?? OPEN_MS)
    input.signal.addEventListener("abort", close, { once: true })
    socket.onerror = close
    socket.onclose = close
    socket.onopen = () => {
      clearTimeout(timer)
      resolve(true)
    }
    socket.onmessage = (event) => {
      queue.push(JSON.parse(event.data) as T)
      wait.wake()
    }
  })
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
      socket.close()
    }
  }
  return { stream: read() }
}
