import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../../test/vite"

const vite = await createTestServer({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const web = (await vite.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const core = (await vite.ssrLoadModule("solid-js")) as typeof import("solid-js")
const subject = (await vite.ssrLoadModule(
  "/src/components/settings/worker-lists.tsx",
)) as typeof import("./worker-lists")
const cleanups: Array<() => void> = []

type Entry = import("./worker-lists").WorkerEntry
type Option = import("./worker-lists").RouteOption

const options: Option[] = [
  {
    providerID: "openai-codex",
    modelID: "gpt-5.6",
    route: "chatgpt",
    label: "GPT-5.6",
    byline: "Subscription · OpenAI · 500K context",
  },
  { providerID: "zai", modelID: "glm-5", route: "byok", label: "GLM-5", byline: "Your key · Z.AI · 200K context" },
  {
    providerID: "openrouter",
    modelID: "moonshotai/kimi-k3",
    route: "managed",
    label: "Kimi K3",
    byline: "Wallet · Moonshot AI · 1.05M context",
  },
]

function mount(input: { entries?: Entry[]; options?: Option[]; usage?: Record<string, string> } = {}) {
  const [entries, setEntries] = core.createSignal<Entry[]>(input.entries ?? [])
  const changes: Entry[][] = []
  const [opts, setOpts] = core.createSignal<Option[]>(input.options ?? options)
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = web.render(
    () =>
      subject.WorkerLists({
        role: "deep",
        get entries() {
          return entries()
        },
        get options() {
          return opts()
        },
        usage: input.usage ?? {},
        onChange: (next) => {
          changes.push(next)
          setEntries(next)
        },
      }),
    host,
  )
  cleanups.push(dispose)
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const tick = (label: string) => {
    const box = host.querySelector<HTMLButtonElement>(`button[data-worker-option][aria-label^="${label}"]`)!
    box.click()
  }
  const rows = () => [...host.querySelectorAll<HTMLElement>("[data-worker-row]")]
  const names = () => rows().map((row) => row.querySelector("[data-worker-name]")?.textContent)
  const open = () => button("Add models")!.click()
  return { host, changes, entries, setOpts, button, tick, rows, names, open }
}

afterAll(() => vite.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

test("ticking options appends entries in tick order, one row each with a position", () => {
  const app = mount()
  app.open()
  app.tick("Kimi K3")
  app.tick("GLM-5")
  expect(app.entries()).toEqual([
    { providerID: "openrouter", modelID: "moonshotai/kimi-k3", route: "managed" },
    { providerID: "zai", modelID: "glm-5", route: "byok" },
  ])
  expect(app.names()).toEqual(["Kimi K3", "GLM-5"])
  expect(app.rows().map((row) => row.querySelector("[data-worker-position]")?.textContent)).toEqual(["1", "2"])
  expect(app.rows()[1]!.textContent).toContain("Your key · Z.AI · 200K context")
})

test("the picker lists a model once per route it can use", () => {
  const twice: Option[] = [
    ...options,
    {
      providerID: "openrouter",
      modelID: "z-ai/glm-5",
      route: "managed",
      label: "GLM-5",
      byline: "Wallet · Z.AI · 200K context",
    },
  ]
  const app = mount({ options: twice })
  app.open()
  const boxes = [...app.host.querySelectorAll<HTMLButtonElement>("button[data-worker-option]")]
  expect(boxes.filter((box) => box.getAttribute("aria-label")!.startsWith("GLM-5")).length).toBe(2)
})

test("a duplicate tick is ignored", () => {
  const app = mount({ entries: [{ providerID: "zai", modelID: "glm-5", route: "byok" }] })
  app.open()
  app.tick("GLM-5")
  expect(app.changes).toEqual([])
  expect(app.entries().length).toBe(1)
})

test("move up swaps neighbours, move down swaps back, the ends cannot move past the list", () => {
  const app = mount({
    entries: [
      { providerID: "zai", modelID: "glm-5", route: "byok" },
      { providerID: "openai-codex", modelID: "gpt-5.6", route: "chatgpt" },
    ],
  })
  expect(app.rows()[0]!.querySelector<HTMLButtonElement>('button[aria-label^="Move up"]')!.disabled).toBe(true)
  expect(app.rows()[1]!.querySelector<HTMLButtonElement>('button[aria-label^="Move down"]')!.disabled).toBe(true)
  app.rows()[1]!.querySelector<HTMLButtonElement>('button[aria-label^="Move up"]')!.click()
  expect(app.names()).toEqual(["GPT-5.6", "GLM-5"])
  app.rows()[0]!.querySelector<HTMLButtonElement>('button[aria-label^="Move down"]')!.click()
  expect(app.names()).toEqual(["GLM-5", "GPT-5.6"])
})

test("remove renumbers the rows that remain", () => {
  const app = mount({
    entries: [
      { providerID: "zai", modelID: "glm-5", route: "byok" },
      { providerID: "openai-codex", modelID: "gpt-5.6", route: "chatgpt" },
      { providerID: "openrouter", modelID: "moonshotai/kimi-k3", route: "managed" },
    ],
  })
  app.rows()[0]!.querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!.click()
  expect(app.names()).toEqual(["GPT-5.6", "Kimi K3"])
  expect(app.rows().map((row) => row.querySelector("[data-worker-position]")?.textContent)).toEqual(["1", "2"])
})

test("only a Wallet row carries the costs-you tag", () => {
  const app = mount({
    entries: [
      { providerID: "zai", modelID: "glm-5", route: "byok" },
      { providerID: "openrouter", modelID: "moonshotai/kimi-k3", route: "managed" },
    ],
  })
  expect(app.rows()[0]!.textContent).not.toContain("costs you")
  expect(app.rows()[1]!.textContent).toContain("costs you")
})

test("a subscription row shows its usage line and an unconnected entry says so", () => {
  const app = mount({
    entries: [
      { providerID: "openai-codex", modelID: "gpt-5.6", route: "chatgpt" },
      { providerID: "gone", modelID: "old", route: "byok" },
    ],
    usage: { "openai-codex/gpt-5.6/chatgpt": "42% of the weekly allowance used" },
  })
  expect(app.rows()[0]!.textContent).toContain("42% of the weekly allowance used")
  expect(app.rows()[1]!.textContent).toContain("gone/old")
  expect(app.rows()[1]!.textContent).toContain("(not connected)")
  expect(app.rows()[0]!.textContent).not.toContain("(not connected)")
})

test("access chips narrow the worker picker to one kind of access", () => {
  const view = mount()
  view.open()
  const chips = () =>
    [...view.host.querySelectorAll("[data-model-route-filter]")].map(
      (chip) => `${chip.textContent?.trim()}${chip.getAttribute("aria-checked") === "true" ? "*" : ""}`,
    )
  const listed = () =>
    [...view.host.querySelectorAll("[data-worker-option] strong")].map((label) => label.textContent?.trim())
  expect(chips()).toEqual(["All*", "Subscription", "Wallet", "Your key"])
  expect(listed().sort()).toEqual(["GLM-5", "GPT-5.6", "Kimi K3"])

  view.host.querySelector<HTMLButtonElement>('[data-model-route-filter="Wallet"]')!.click()
  expect(chips()[2]).toBe("Wallet*")
  expect(listed()).toEqual(["Kimi K3"])
  view.tick("Kimi K3")
  expect(view.changes.at(-1)).toEqual([{ providerID: "openrouter", modelID: "moonshotai/kimi-k3", route: "managed" }])

  view.host.querySelector<HTMLButtonElement>('[data-model-route-filter="Subscription"]')!.click()
  expect(listed()).toEqual(["GPT-5.6"])
})

test("the worker picker shows no chips when only one kind of access is connected", () => {
  const view = mount({ options: options.filter((option) => option.route === "managed") })
  view.open()
  expect(view.host.querySelector("[data-model-route-filters]")).toBeNull()
})
