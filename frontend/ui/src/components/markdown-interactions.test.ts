import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../workspace/test/vite"
import solid from "vite-plugin-solid"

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
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const reactive = (await vite.ssrLoadModule("solid-js")) as typeof import("solid-js")
const marked = (await vite.ssrLoadModule("@synsci/ui/context/marked")) as typeof import("../context/marked")
const subject = (await vite.ssrLoadModule("@synsci/ui/markdown")) as typeof import("./markdown")

const cleanups: Array<() => void> = []
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const ready = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await settle()
  expect(check()).toBe(true)
}

/** Mount a streaming Markdown whose text the test grows. */
function mountStream(text: string, opened: string[] = []) {
  const [source, setSource] = reactive.createSignal(text)
  const [streaming, setStreaming] = reactive.createSignal(true)
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        marked.MarkedProvider({
          get children() {
            return subject.Markdown({
              get text() {
                return source()
              },
              get streaming() {
                return streaming()
              },
              resolveFile: (href) => (href === "notes.md" ? "/project/notes.md" : undefined),
              onOpenFile: (path) => opened.push(path),
            })
          },
        }),
      host,
    ),
  )
  return { host, setSource, setStreaming }
}

const copied: string[] = []
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text: string) => void copied.push(text) },
})

afterAll(async () => {
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard)
  else Reflect.deleteProperty(navigator, "clipboard")
  await vite.close()
})
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
  copied.length = 0
})

test("a code block's copy button works while the reply is still streaming", async () => {
  const intro = "Intro\n\n```text\nalpha\n"
  const stream = mountStream(intro)
  const button = () => stream.host.querySelector<HTMLButtonElement>('[data-slot="markdown-copy-button"]')
  await ready(() => button() !== null)
  // Click on the frame right after an update, as a reader does mid-stream.
  button()!.click()
  await ready(() => copied.length === 1)
  expect(copied).toEqual(["alpha"])
  expect(button()!.getAttribute("data-copied")).toBe("true")

  const pressed = button()
  for (const line of ["beta", "gamma", "delta"]) {
    stream.setSource((text) => `${text}${line}\n`)
    await ready(() => stream.host.textContent?.includes(line) === true)
    button()!.click()
  }
  await ready(() => copied.length === 4)
  expect(copied.at(-1)).toBe("alpha\nbeta\ngamma\ndelta")
  expect(button()).toBe(pressed)
  expect(stream.host.querySelectorAll('[data-slot="markdown-copy-button"]')).toHaveLength(1)
})

test("link and copy listeners are attached once per container, not on every update", async () => {
  const attached: string[] = []
  const original = HTMLElement.prototype.addEventListener
  HTMLElement.prototype.addEventListener = function (
    this: HTMLElement,
    ...args: Parameters<HTMLElement["addEventListener"]>
  ) {
    if (this.getAttribute("data-component") === "markdown") attached.push(args[0])
    return original.apply(this, args)
  }
  const opened: string[] = []
  try {
    const stream = mountStream("See [the notes](notes.md) and", opened)
    await ready(() => stream.host.querySelector('a[data-file-link="true"]') !== null)
    const before = attached.slice()
    expect(before.filter((type) => type === "click")).toHaveLength(2)
    expect(before.filter((type) => type === "keydown")).toHaveLength(1)

    for (let index = 0; index < 20; index++) {
      stream.setSource((text) => `${text} word${index}`)
      await ready(() => stream.host.textContent?.includes(`word${index}`) === true)
    }
    stream.setStreaming(false)
    await ready(() => stream.host.textContent?.trim().endsWith("word19") === true)
    await settle()
    expect(attached).toEqual(before)

    stream.host.querySelector<HTMLAnchorElement>('a[data-file-link="true"]')!.click()
    expect(opened).toEqual(["/project/notes.md"])
  } finally {
    HTMLElement.prototype.addEventListener = original
  }
})
