import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../workspace/test/vite"
import solid from "vite-plugin-solid"

// Plain `bun test` resolves Solid's server build, where the typewriter returns
// the text unchanged. Loading through Vite gives the browser build.
const vite = await createServer({
  root: fileURLToPath(new URL("../../../workspace", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const reactive = (await vite.ssrLoadModule("solid-js")) as typeof import("solid-js")
const subject = (await vite.ssrLoadModule(
  fileURLToPath(new URL("./typewriter.ts", import.meta.url)),
)) as typeof import("./typewriter")

/** Animation frames the test runs by hand. */
const frames = { queue: new Map<number, FrameRequestCallback>(), next: 1, now: 0 }
function runFrames(count: number) {
  for (let index = 0; index < count; index++) {
    frames.now += 1000 / 60
    const due = [...frames.queue.values()]
    frames.queue.clear()
    due.forEach((callback) => callback(frames.now))
  }
}

const globals = ["requestAnimationFrame", "cancelAnimationFrame", "matchMedia"] as const
const saved = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
const disposers: Array<() => void> = []
const media = { calls: 0, reduce: false }

beforeEach(() => {
  media.calls = 0
  media.reduce = false
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (callback: FrameRequestCallback) => {
      frames.queue.set(frames.next, callback)
      return frames.next++
    },
  })
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => frames.queue.delete(id),
  })
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      media.calls++
      return {
        media: query,
        get matches() {
          return media.reduce
        },
      }
    },
  })
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  frames.queue.clear()
})

afterAll(async () => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  await vite.close()
})

function mount(text: string, done = false) {
  const [source, setSource] = reactive.createSignal(text)
  const [finished, setFinished] = reactive.createSignal(done)
  const shown = reactive.createRoot((dispose) => {
    disposers.push(dispose)
    return subject.createTypewriter(source, finished)
  })
  return { shown, setSource, setFinished }
}

test("a body mounted mid-stream starts at the held limit, not on open markup", () => {
  const typed = mount("Intro paragraph. Some **bold")
  expect(typed.shown()).toBe("Intro paragraph. Some ")
  typed.setSource("Intro paragraph. Some **bold** text")
  runFrames(60)
  expect(typed.shown()).toBe("Intro paragraph. Some **bold** text")
})

test("a body mounted with complete text shows all of it at once", () => {
  expect(mount("Some **bold", true).shown()).toBe("Some **bold")
})

test("reduced motion shows everything at mount and new text at once", () => {
  media.reduce = true
  expect(mount("Some **bold").shown()).toBe("Some **bold")
  const typed = mount("Intro")
  typed.setSource("Intro and a long sentence that arrives in one burst.")
  expect(typed.shown()).toBe("Intro and a long sentence that arrives in one burst.")
})

test("the reduced-motion query is built once, not on every frame", () => {
  const typed = mount("")
  typed.setSource("A sentence long enough to take many frames to reveal at the steady pace.")
  runFrames(30)
  expect(typed.shown().length).toBeGreaterThan(0)
  expect(media.calls).toBeLessThanOrEqual(1)
})
