import { createOpenScienceClient, type Event, type GlobalEvent } from "@synsci/sdk/v2/client"
import { createSimpleContext } from "@synsci/ui/context"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { batch, createSignal, onCleanup } from "solid-js"
import { usePlatform } from "./platform"
import { useServer } from "./server"
import { openEventSocket } from "./event-socket"
import { consumeReconnectingStream } from "./reconnecting-event-stream"

export const { use: useGlobalSDK, provider: GlobalSDKProvider } = createSimpleContext({
  name: "GlobalSDK",
  init: () => {
    const server = useServer()
    const platform = usePlatform()
    const [reconnecting, setReconnecting] = createSignal(false)

    const eventSdk = createOpenScienceClient({
      baseUrl: server.url,
      fetch: platform.fetch,
    })
    const emitter = createGlobalEmitter<{
      [key: string]: Event
    }>()

    type Queued = { directory: string; payload: Event }

    let queue: Array<Queued | undefined> = []
    let buffer: Array<Queued | undefined> = []
    const coalesced = new Map<string, number>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let last = 0
    let disposed = false

    const key = (directory: string, payload: Event) => {
      if (payload.type === "session.status") return `session.status:${directory}:${payload.properties.sessionID}`
      if (payload.type === "lsp.updated") return `lsp.updated:${directory}`
      if (payload.type === "message.part.updated") {
        const part = payload.properties.part
        return `message.part.updated:${directory}:${part.messageID}:${part.id}`
      }
    }

    const flush = () => {
      if (timer) clearTimeout(timer)
      timer = undefined

      if (disposed) return
      if (queue.length === 0) return

      const events = queue
      queue = buffer
      buffer = events
      queue.length = 0
      coalesced.clear()

      last = Date.now()
      batch(() => {
        for (const event of events) {
          if (!event) continue
          emitter.emit(event.directory, event.payload)
        }
      })

      buffer.length = 0
    }

    const schedule = () => {
      if (timer) return
      const elapsed = Date.now() - last
      timer = setTimeout(flush, Math.max(0, 16 - elapsed))
    }

    let yielded = Date.now()
    let reader: AbortController | undefined
    let warning: ReturnType<typeof setTimeout> | undefined
    let lastEvent = Date.now()
    const interrupted = () => {
      if (warning || disposed) return
      warning = setTimeout(() => setReconnecting(true), 1_500)
    }

    // The generated client normally retries inside its stream. Let our reconnect
    // loop own the backoff so failed requests and clean EOF have the same UI.
    const reconnect = () => {
      if (disposed) return
      reader?.abort()
      const controller = new AbortController()
      reader = controller
      lastEvent = Date.now()
      void consumeReconnectingStream({
        connect: async () =>
          (await openEventSocket<GlobalEvent>({ url: server.url, signal: controller.signal })) ??
          eventSdk.global.event({ signal: controller.signal, sseMaxRetryAttempts: 1 }),
        signal: controller.signal,
        onDisconnect: interrupted,
        onEvent: async (event) => {
          lastEvent = Date.now()
          if (warning) {
            clearTimeout(warning)
            warning = undefined
            setReconnecting(false)
          }
          const directory = event.directory ?? "global"
          const payload = event.payload
          const k = key(directory, payload)
          if (k) {
            const i = coalesced.get(k)
            if (i !== undefined) {
              queue[i] = undefined
            }
            coalesced.set(k, queue.length)
          }
          queue.push({ directory, payload })
          schedule()

          if (Date.now() - yielded < 8) return
          yielded = Date.now()
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        },
      }).finally(flush)
    }
    reconnect()

    // The server emits a heartbeat every 30s. A dead socket can outlive a
    // healthy HTTP connection, especially after a laptop wakes up.
    const watchdog = setInterval(() => {
      if (Date.now() - lastEvent < 75_000) return
      interrupted()
      reconnect()
    }, 15_000)

    // Deliver what is already queued while the owner is still alive; anything
    // that arrives after this point must not be emitted into a disposed tree.
    onCleanup(() => {
      flush()
      disposed = true
      clearTimeout(warning)
      clearInterval(watchdog)
      reader?.abort()
    })

    const sdk = createOpenScienceClient({
      baseUrl: server.url,
      fetch: platform.fetch,
      throwOnError: true,
    })

    return { url: server.url, client: sdk, event: emitter, reconnecting, reconnect }
  },
})
