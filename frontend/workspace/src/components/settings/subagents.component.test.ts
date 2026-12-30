import { createOpenScienceClient } from "@synsci/sdk/v2/client"
import { afterAll, afterEach, expect, test } from "bun:test"
import { once } from "node:events"
import { createServer } from "node:http"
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
const solidJS = (await vite.ssrLoadModule("solid-js")) as typeof import("solid-js")
const stack = (await vite.ssrLoadModule("/src/components/settings/panel-stack.tsx")) as typeof import("./panel-stack")
const subject = (await vite.ssrLoadModule("/src/components/settings/subagents.tsx")) as typeof import("./subagents")
const cleanups: Array<() => void> = []

const ready = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10)
  expect(check()).toBe(true)
}

const fixtureProvider = (models: Record<string, unknown> = {}) => ({
  id: "fixture",
  name: "Fixture",
  source: "env",
  env: [],
  options: {},
  models: { model: { id: "model", name: "Test model", status: "active", limit: { context: 200000 } }, ...models },
})

/** `firstStatus` holds the first /worker/status reply, built from the providers at the time, until it resolves. */
async function mount(settings: Record<string, unknown> = {}, catalog?: Promise<void>, firstStatus?: Promise<void>) {
  const refreshed = new Set<() => void>()
  const state = {
    settings,
    experimental: undefined as Record<string, unknown> | undefined,
    providers: { connected: ["fixture"], all: [fixtureProvider()] } as { connected: string[]; all: unknown[] },
    status: { roles: [] } as unknown,
    statusFails: false,
    saveNewer: false,
    saveGate: undefined as Promise<void> | undefined,
    refresh: () => refreshed.forEach((callback) => callback()),
    reject: false,
    readError: false,
    writes: [] as unknown[],
    requests: [] as { path: string; directory: string | null; project: string | null }[],
  }
  const server = createServer(async (request, response) => {
    const json = (value: unknown, status = 200) => {
      response.writeHead(status, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, PATCH, OPTIONS",
        "access-control-allow-headers": "content-type",
      })
      response.end(JSON.stringify(value))
    }
    if (request.method === "OPTIONS") return json(null, 204)
    const path = request.url ?? ""
    state.requests.push({
      path,
      directory: request.headers["x-openscience-directory"]?.toString() ?? null,
      project: request.headers["x-openscience-project"]?.toString() ?? null,
    })
    if (path === "/provider") {
      await catalog
      return json({ connected: state.providers.connected, default: {}, all: state.providers.all })
    }
    if (path === "/worker/status") {
      if (state.statusFails) return json({ message: "no" }, 500)
      // The server's routes for the connected models unless a test names its own.
      const routes = (state.providers.all as { id: string; source: string; models: Record<string, { id: string }> }[])
        .filter((provider) => state.providers.connected.includes(provider.id))
        .flatMap((provider) =>
          Object.values(provider.models).map((model) => ({
            providerID: provider.id,
            modelID: model.id,
            route: provider.source === "managed" ? "managed" : "byok",
          })),
        )
      const body = { routes, ...(state.status as object) }
      if (firstStatus && state.requests.filter((item) => item.path.startsWith("/worker/status")).length === 1)
        await firstStatus
      return json(body)
    }
    if (path !== "/global/config") return json({}, 404)
    if (request.method === "PATCH") {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString())
      state.writes.push(body)
      await state.saveGate
      if (state.saveNewer)
        return json(
          {
            name: "UnknownError",
            data: {
              message:
                "worker.json was saved by a newer version of OpenScience; update before changing worker settings",
            },
          },
          500,
        )
      if (state.reject) return json({ message: "Disk is read-only" }, 503)
      const config = body as { subagents: Record<string, unknown>; experimental?: Record<string, unknown> }
      state.settings = config.subagents
      if (config.experimental) state.experimental = { ...state.experimental, ...config.experimental }
    }
    if (state.readError) return json({ message: "Config is unavailable" }, 503)
    return json({ subagents: state.settings, experimental: state.experimental })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener")
  const host = document.createElement("div")
  document.body.append(host)
  const client = createOpenScienceClient({ baseUrl: `http://127.0.0.1:${address.port}`, throwOnError: true })
  const [active, navigate] = solidJS.createSignal("general")
  const general = {
    id: "general",
    component: () =>
      subject.Subagents({
        services: {
          client,
          sync: {
            onProvidersRefreshed: (callback: () => void) => {
              refreshed.add(callback)
              return () => refreshed.delete(callback)
            },
          },
        },
      }),
  }
  // Only the active panel is mounted, forcing an eviction on each visit.
  const other = { id: "network", component: () => null }
  const open = () =>
    web.render(
      () => stack.SettingsPanelStack({ active, panels: () => [active() === general.id ? general : other] }),
      host,
    )
  let dispose = open()
  const reopen = () => {
    dispose()
    navigate("general")
    dispose = open()
  }
  cleanups.push(() => {
    dispose()
    server.closeAllConnections()
    server.close()
  })
  const field = (name: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
  const toggle = () => host.querySelector<HTMLInputElement>('input[role="switch"]')!
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label)!
  const fill = (name: string, value: string) => {
    field(name).value = value
    field(name).dispatchEvent(new Event("input", { bubbles: true }))
  }
  const save = () => button("Save subagent defaults").click()
  await ready(() => button("Save subagent defaults")?.disabled === false)
  await ready(() => host.querySelector("[data-worker-list]") !== null)
  const lists = (role: "deep" | "fast") => host.querySelector<HTMLElement>(`[data-worker-list="${role}"]`)!
  /** Options need both the catalog and the server's routes, which arrive on their own requests. */
  const tick = async (role: "deep" | "fast", label: string) => {
    lists(role).querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
    const box = () => lists(role).querySelector<HTMLButtonElement>(`button[data-worker-option][aria-label^="${label}"]`)
    await ready(() => box() !== null)
    box()!.click()
  }
  return { state, host, field, toggle, fill, save, button, lists, tick, navigate, reopen, refreshed }
}

afterAll(() => vite.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

test("fresh defaults leave bounded runs off with recommended values and no single worker model", async () => {
  const app = await mount()
  expect(app.toggle()?.checked).toBe(false)
  expect(app.host.querySelector("select")).toBeNull()
  expect(app.host.textContent).not.toContain("Subagent model")
  expect(app.field("Paid allowance (USD)").value).toBe("5")
  expect(app.field("Subscription allowance (tokens)").value).toBe("1000000")
  expect(app.field("Assignment deadline (minutes)").value).toBe("10")
  expect(app.field("USD increase amount").value).toBe("1")
  expect(app.field("Token increase amount").value).toBe("250000")
  expect(app.field("Paid allowance (USD)").disabled).toBe(true)
  expect(app.state.writes).toEqual([])
  app.toggle().click()
  expect(app.toggle().checked).toBe(true)
  expect(app.field("Paid allowance (USD)").disabled).toBe(false)
  expect(app.state.writes).toEqual([])
  expect(app.host.textContent).toContain("model inference only")
  expect(app.host.textContent).toContain("main agent")
  expect(app.host.textContent).toContain("existing conversations keep their saved mode and limits")
})

test("the deadline shows its default when customized and restores it after a blank save", async () => {
  const app = await mount({ enabled: true, deadlineMs: 900000 })
  const label = "Assignment deadline (minutes)"
  const input = app.field(label)
  const hint = () => document.getElementById(input.getAttribute("aria-describedby")!)!.textContent
  expect(input.value).toBe("15")
  expect(hint()).toContain("Defaults to 10")
  app.fill(label, "10")
  expect(hint()).not.toContain("Default")
  app.fill(label, "")
  expect(input.placeholder).toBe("10")
  app.save()
  await ready(() => input.value === "10")
  expect(app.state.settings.deadlineMs).toBe(600000)
})

test("saving converts minutes and writes only user-global subagent defaults", async () => {
  const app = await mount()
  app.toggle().click()
  await app.tick("deep", "Test model")
  app.fill("Paid allowance (USD)", "2.5")
  app.fill("Subscription allowance (tokens)", "12000")
  app.fill("Assignment deadline (minutes)", "15")
  app.fill("USD increase amount", "1.25")
  app.fill("Token increase amount", "3000")
  app.save()
  await ready(() => app.host.querySelector('[role="status"]')?.textContent?.includes("Saved") === true)
  expect(app.state.writes).toEqual([
    {
      subagents: {
        enabled: true,
        usd: 2.5,
        tokens: 12000,
        deadlineMs: 900000,
        usdIncrease: 1.25,
        tokenIncrease: 3000,
        deep: [{ providerID: "fixture", modelID: "model", route: "byok" }],
        fast: [],
        walletCap: 5,
      },
    },
  ])
  expect(app.state.requests.every((request) => request.directory === null)).toBe(true)
  expect(app.state.requests.every((request) => request.project === null)).toBe(true)
  expect(app.state.requests.some((request) => request.path === "/config")).toBe(false)
})

test("each direction of messages is off until switched on, and a save sends only what changed", async () => {
  const app = await mount()
  const names = ["Main agent to subagents", "Subagents to main agent", "Between subagents"]
  const direction = (index: number) => app.host.querySelectorAll<HTMLInputElement>('input[role="switch"]')[index + 1]!
  const states = () => names.map((_, index) => direction(index).checked)
  const saved = async (count: number) => {
    app.save()
    await ready(() => app.state.writes.length === count && app.button("Save subagent defaults")?.disabled === false)
    return (app.state.writes.at(-1) as { experimental?: unknown }).experimental
  }
  names.forEach((name) => expect(app.host.textContent).toContain(name))
  expect(states()).toEqual([false, false, false])
  direction(1).click()
  expect(await saved(1)).toEqual({ agent_messages: { to_subagent: false, to_parent: true, between_subagents: false } })
  expect(states()).toEqual([false, true, false])
  app.fill("Paid allowance (USD)", "3")
  expect(await saved(2)).toBeUndefined()
  direction(1).click()
  expect(await saved(3)).toEqual({ agent_messages: { to_subagent: false, to_parent: false, between_subagents: false } })
  expect(states()).toEqual([false, false, false])
})

test("a failed save keeps all edits available for an explicit retry", async () => {
  const app = await mount({ enabled: true, usd: 1, deadlineMs: 600000 })
  app.fill("Paid allowance (USD)", "3.75")
  app.fill("Subscription allowance (tokens)", "24000")
  app.state.reject = true
  app.save()
  await ready(() => app.host.querySelector('[role="alert"]') !== null)
  expect(app.field("Paid allowance (USD)").value).toBe("3.75")
  expect(app.field("Subscription allowance (tokens)").value).toBe("24000")
  expect(app.button("Save subagent defaults").disabled).toBe(false)
  expect(app.host.querySelector('[role="alert"]')?.textContent).toContain("could not be saved")
  app.toggle().click()
  expect(app.field("Paid allowance (USD)").disabled).toBe(true)
  app.toggle().click()
  expect(app.field("Paid allowance (USD)").value).toBe("3.75")
  expect(app.field("Subscription allowance (tokens)").value).toBe("24000")
  app.state.reject = false
  app.save()
  await ready(() => app.host.querySelector('[role="status"]')?.textContent?.includes("Saved") === true)
  expect(app.state.settings).toEqual({
    enabled: true,
    usd: 3.75,
    tokens: 24000,
    deadlineMs: 600000,
    usdIncrease: 1,
    tokenIncrease: 250000,
    deep: [],
    fast: [],
    walletCap: 5,
  })
})

test.each([
  ["Paid allowance (USD)", "0"],
  ["Paid allowance (USD)", "-1"],
  ["Subscription allowance (tokens)", "1.5"],
  ["Subscription allowance (tokens)", "9007199254740992"],
  ["Assignment deadline (minutes)", "0"],
  ["USD increase amount", "-2"],
  ["Token increase amount", "0.5"],
])("invalid %s (%s) prevents persistence and retains the edit", async (name, value) => {
  const app = await mount({ enabled: true })
  app.fill(name, value)
  app.save()
  await ready(() => app.host.querySelector('[role="alert"]') !== null)
  expect(app.state.writes).toEqual([])
  expect(app.field(name).value).toBe(value)
})

const defaults = { usd: 5, tokens: 1000000, deadlineMs: 600000, usdIncrease: 1, tokenIncrease: 250000 }
const byok = { providerID: "fixture", modelID: "model", route: "byok" }

test("leaving General releases its subscriptions but keeps pending limits and worker lists in this dialog", async () => {
  const app = await mount({ fast: [byok] })
  app.toggle().click()
  const paid = "Paid allowance (USD)"
  const deadline = "Assignment deadline (minutes)"
  app.fill(paid, "7.50")
  app.fill(deadline, "")
  await app.tick("deep", "Test model")
  app.lists("fast").querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!.click()
  app.navigate("network")
  expect(app.host.querySelector("[data-worker-list]")).toBeNull()
  expect(app.refreshed.size).toBe(0)
  expect(app.state.writes).toHaveLength(0)

  app.navigate("general")
  await ready(() => app.lists("deep").textContent?.includes("Test model") === true)
  expect(app.refreshed.size).toBe(1)
  expect(app.toggle().checked).toBe(true)
  expect(app.field(paid).value).toBe("7.50")
  expect(app.field(deadline).value).toBe("")
  expect(app.lists("fast").querySelector("[data-worker-row]")).toBeNull()
  expect(app.host.querySelector("[data-unsaved]")).not.toBeNull()
  app.save()
  await ready(() => app.host.querySelector('[role="status"]') !== null)
  expect(app.state.settings).toMatchObject({ usd: 7.5, deep: [byok], fast: [] })

  app.navigate("network")
  app.state.settings.usd = 9
  app.navigate("general")
  await ready(() => app.field(paid).value === "9")
  expect(app.host.querySelector("[data-unsaved]")).toBeNull()
  app.fill(paid, "11")
  app.navigate("network")
  app.reopen()
  await ready(() => app.field(paid).value === "9")
  expect(app.host.querySelector("[data-unsaved]")).toBeNull()
  expect(app.state.writes).toHaveLength(1)
})

test("a save spanning an eviction stays pending and preserves edits when the server refuses it", async () => {
  const app = await mount({ enabled: true })
  const gate = Promise.withResolvers<void>()
  app.state.saveGate = gate.promise
  app.state.reject = true
  const paid = "Paid allowance (USD)"
  app.fill(paid, "6")
  app.save()
  await ready(() => app.state.writes.length === 1)
  app.navigate("network")
  app.navigate("general")
  expect(app.field(paid).disabled).toBe(true)
  expect(app.button("Saving…").disabled).toBe(true)
  gate.resolve()
  await ready(() => app.host.querySelector('[role="alert"]') !== null)
  expect(app.field(paid).value).toBe("6")
  expect(app.host.querySelector("[data-unsaved]")).not.toBeNull()
  app.state.reject = false
  app.save()
  await ready(() => app.host.querySelector('[role="status"]') !== null)
  expect(app.state.settings.usd).toBe(6)
  expect(app.state.writes).toHaveLength(2)
})

test("blank numeric fields reset to recommended values while disabling preserves the lists", async () => {
  const app = await mount({
    enabled: true,
    usd: 2,
    tokens: 1000,
    deadlineMs: 120000,
    deep: [byok],
    fast: [byok],
    walletCap: 3,
  })
  app.fill("Paid allowance (USD)", "")
  app.fill("Subscription allowance (tokens)", " ")
  app.fill("Assignment deadline (minutes)", "")
  app.fill("USD increase amount", "")
  app.fill("Token increase amount", "")
  app.toggle().click()
  expect(app.state.writes).toEqual([])
  app.save()
  await ready(() => app.host.querySelector('[role="status"]')?.textContent?.includes("Saved") === true)
  expect(app.state.writes).toEqual([
    { subagents: { enabled: false, ...defaults, tokens: 1000000, deep: [byok], fast: [byok], walletCap: 3 } },
  ])
  expect(app.toggle().checked).toBe(false)
  app.toggle().click()
  expect(app.field("Paid allowance (USD)").value).toBe("5")
})

test("a saved legacy model field is not written back", async () => {
  const app = await mount({ model: "fixture/model", usd: 2, tokens: 1000, deadlineMs: 120000 })
  app.save()
  await ready(() => app.state.writes.length === 1)
  expect(app.state.writes).toEqual([
    {
      subagents: {
        enabled: false,
        usd: 2,
        tokens: 1000,
        deadlineMs: 120000,
        usdIncrease: 1,
        tokenIncrease: 250000,
        deep: [],
        fast: [],
        walletCap: 5,
      },
    },
  ])
})

test("each list keeps its own order and saves as { deep, fast, walletCap }", async () => {
  const app = await mount()
  await app.tick("deep", "Test model")
  await app.tick("fast", "Test model")
  app.save()
  await ready(() => app.state.writes.length === 1)
  const written = app.state.writes[0] as { subagents: Record<string, unknown> }
  expect(written.subagents.deep).toEqual([byok])
  expect(written.subagents.fast).toEqual([byok])
  expect(written.subagents.walletCap).toBe(5)
})

test("the Wallet cap field shows only while a list holds a Wallet entry", async () => {
  const app = await mount({ walletCap: 7 })
  const cap = () => app.host.querySelector<HTMLInputElement>('input[aria-label="Wallet spend cap (USD)"]')
  expect(cap()).toBeNull()
  app.state.providers = {
    connected: ["fixture", "synsci"],
    all: [
      fixtureProvider(),
      {
        id: "openrouter",
        name: "OpenRouter",
        source: "managed",
        env: [],
        options: {},
        models: {
          "moonshotai/kimi": { id: "moonshotai/kimi", name: "Kimi", status: "active", limit: { context: 1050000 } },
        },
      },
    ],
  }
  app.state.providers.connected = ["fixture", "openrouter"]
  app.state.refresh()
  await ready(() => app.lists("deep").textContent !== null)
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
  await ready(() => app.lists("deep").querySelector('button[data-worker-option][aria-label^="Kimi"]') !== null)
  app.lists("deep").querySelector<HTMLButtonElement>('button[data-worker-option][aria-label^="Kimi"]')!.click()
  await ready(() => cap() !== null)
  expect(cap()!.value).toBe("7")
  expect(app.lists("deep").textContent).toContain("costs you")
  app.fill("Wallet spend cap (USD)", "12")
  app.save()
  await ready(() => app.state.writes.length === 1)
  expect((app.state.writes[0] as { subagents: { walletCap: number } }).subagents.walletCap).toBe(12)
  // The lists are disabled until the save's reply lands; the server seeing the write is not enough.
  await ready(() => app.host.textContent?.includes("Saved for new conversations") === true)
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!.click()
  await ready(() => cap() === null)
})

test("a late reply from before a providers refresh does not undo it", async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const app = await mount({}, undefined, held)
  // The first reply is built now, before the refresh, and held back.
  await ready(() => app.state.requests.some((request) => request.path.startsWith("/worker/status")))
  app.state.providers = {
    connected: ["fixture", "openrouter"],
    all: [
      fixtureProvider(),
      {
        id: "openrouter",
        name: "OpenRouter",
        source: "managed",
        env: [],
        options: {},
        models: {
          "moonshotai/kimi": { id: "moonshotai/kimi", name: "Kimi", status: "active", limit: { context: 1050000 } },
        },
      },
    ],
  }
  app.state.refresh()
  const kimi = () => app.lists("deep").querySelector('button[data-worker-option][aria-label^="Kimi"]')
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
  await ready(() => kimi() !== null)
  release()
  await Bun.sleep(50)
  expect(kimi()).not.toBeNull()
})

test("an invalid Wallet cap prevents persistence", async () => {
  const app = await mount({ deep: [{ providerID: "openrouter", modelID: "x", route: "managed" }] })
  app.fill("Wallet spend cap (USD)", "0")
  app.save()
  await ready(() => app.host.querySelector('[role="alert"]') !== null)
  expect(app.state.writes).toEqual([])
})

test("a providers-refreshed event reloads the pickable options", async () => {
  const app = await mount()
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
  expect(app.lists("deep").querySelector('button[data-worker-option][aria-label^="Later"]')).toBeNull()
  app.state.providers = {
    connected: ["fixture"],
    all: [fixtureProvider({ later: { id: "later", name: "Later model", status: "active", limit: { context: 1000 } } })],
  }
  app.state.refresh()
  await ready(() => app.lists("deep").querySelector('button[data-worker-option][aria-label^="Later"]') !== null)
})

test("an entry whose model is no longer connected is kept and marked", async () => {
  const gone = { providerID: "removed", modelID: "old-model", route: "byok" }
  const app = await mount({ deep: [gone] })
  await ready(() => app.lists("deep").textContent?.includes("(not connected)") === true)
  app.save()
  await ready(() => app.state.writes.length === 1)
  expect((app.state.writes[0] as { subagents: { deep: unknown } }).subagents.deep).toEqual([gone])
})

test("a late catalog does not flag saved entries as disconnected before it arrives", async () => {
  const catalog = Promise.withResolvers<void>()
  const app = await mount({ deep: [byok] }, catalog.promise)
  expect(app.lists("deep").textContent).not.toContain("(not connected)")
  catalog.resolve()
  await ready(() => app.lists("deep").textContent?.includes("Test model") === true)
  expect(app.lists("deep").textContent).not.toContain("(not connected)")
})

test("options take the route the server reports, not one guessed from the provider source", async () => {
  const app = await mount()
  // A config-defined provider reports source "custom"; the server resolves its key to Your key.
  app.state.providers = {
    connected: ["fixture", "mine"],
    all: [
      fixtureProvider(),
      {
        id: "mine",
        name: "Mine",
        source: "custom",
        env: [],
        options: {},
        models: { glm: { id: "glm", name: "GLM", status: "active", limit: { context: 1000 } } },
      },
    ],
  }
  app.state.status = {
    roles: [],
    routes: [
      { providerID: "fixture", modelID: "model", route: "byok" },
      { providerID: "mine", modelID: "glm", route: "byok" },
    ],
  }
  app.state.refresh()
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
  await ready(() => app.lists("deep").querySelector('button[data-worker-option][aria-label^="GLM"]') !== null)
  app.lists("deep").querySelector<HTMLButtonElement>('button[data-worker-option][aria-label^="GLM"]')!.click()
  app.save()
  await ready(() => app.state.writes.length === 1)
  expect((app.state.writes[0] as { subagents: { deep: unknown } }).subagents.deep).toEqual([
    { providerID: "mine", modelID: "glm", route: "byok" },
  ])
})

test("a model the server gives no route for is not offered", async () => {
  const app = await mount()
  app.state.status = { roles: [], routes: [] }
  app.state.refresh()
  await Bun.sleep(50)
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label="Add models"]')!.click()
  await Bun.sleep(30)
  expect(app.lists("deep").querySelector('button[data-worker-option][aria-label^="Test model"]')).toBeNull()
})

test("an empty list says it borrows the other list, and the lead's model only when both are empty", async () => {
  const app = await mount({ deep: [byok] })
  await ready(() => app.lists("fast").textContent?.includes("Uses the Deep list") === true)
  expect(app.lists("fast").textContent).not.toContain("calling agent's model")
  app.lists("deep").querySelector<HTMLButtonElement>('button[aria-label^="Remove"]')!.click()
  await ready(() => app.lists("fast").textContent?.includes("calling agent's model") === true)
  expect(app.lists("deep").textContent).toContain("Workers use the calling agent's model")
  await app.tick("fast", "Test model")
  await ready(() => app.lists("deep").textContent?.includes("Uses the Fast list") === true)
})

test("a subscription entry shows the usage line from the worker status route", async () => {
  const entry = { providerID: "openai-codex", modelID: "gpt-5.6", route: "chatgpt" }
  const app = await mount({ deep: [entry] })
  app.state.status = {
    roles: [
      {
        role: "deep",
        entries: [
          {
            label: "GPT-5.6",
            route: "chatgpt",
            usage: { usedPercent: 42, windowMinutes: 10080, resetAt: Date.now() + 3600_000 },
            next: true,
          },
        ],
      },
      { role: "fast", entries: [] },
    ],
  }
  app.state.refresh()
  await ready(() => app.lists("deep").textContent?.includes("42%") === true)
  expect(app.state.requests.some((request) => request.path.startsWith("/worker/status"))).toBe(true)
})

test("a failing worker status route leaves the lists usable", async () => {
  const app = await mount({ deep: [byok] })
  // mount() does not wait for the first status reply, which carries the routes that name the row.
  await ready(() => app.lists("deep").textContent?.includes("Test model") === true)
  const before = app.state.requests.filter((request) => request.path.startsWith("/worker/status")).length
  app.state.statusFails = true
  app.state.refresh()
  await ready(() => app.state.requests.filter((request) => request.path.startsWith("/worker/status")).length > before)
  await Bun.sleep(30)
  expect(app.lists("deep").textContent).toContain("Test model")
  expect(app.host.querySelector('[role="alert"]')).toBeNull()
})

const NEWER = "Saved by a newer OpenScience; update to change these settings"

test("a file saved by a newer OpenScience shows the notice and disables Save", async () => {
  const app = await mount({ deep: [byok] })
  app.state.status = { newer: true, roles: [] }
  app.state.refresh()
  await ready(() => app.host.textContent?.includes(NEWER) === true)
  expect(app.button("Save subagent defaults").disabled).toBe(true)
  app.save()
  await Bun.sleep(30)
  expect(app.state.writes).toEqual([])
})

test("a save refused because the file is newer shows the same notice", async () => {
  const app = await mount()
  app.state.saveNewer = true
  app.save()
  await ready(() => app.host.textContent?.includes(NEWER) === true)
  expect(app.host.textContent).not.toContain("could not be saved")
  expect(app.button("Save subagent defaults").disabled).toBe(true)
})

test("entry fields this build does not know survive a save", async () => {
  const entry = { providerID: "fixture", modelID: "model", route: "byok", extra: 1 }
  const app = await mount({ deep: [entry], futureKey: "kept" })
  app.save()
  await ready(() => app.state.writes.length === 1)
  const written = (app.state.writes[0] as { subagents: { deep: unknown } }).subagents
  expect(written.deep).toEqual([entry])
})

test("a migrated entry without a route matches its connected model", async () => {
  const app = await mount({ deep: [{ providerID: "fixture", modelID: "model", route: null }] })
  await ready(() => app.lists("deep").textContent?.includes("Test model") === true)
  expect(app.lists("deep").textContent).not.toContain("(not connected)")
  expect(app.lists("deep").textContent).toContain("Your key · Fixture · 200K context")
  app.save()
  await ready(() => app.state.writes.length === 1)
  expect((app.state.writes[0] as { subagents: { deep: unknown } }).subagents.deep).toEqual([
    { providerID: "fixture", modelID: "model", route: null },
  ])
})

test("Save stands out with an unsaved-changes note after an edit, and goes quiet once saved", async () => {
  const app = await mount()
  const pending = () => app.button("Save subagent defaults").dataset.variant === "primary"
  const note = () => app.host.querySelector("[data-unsaved]")?.textContent?.trim() ?? ""
  expect(pending()).toBe(false)
  expect(note()).toBe("")

  app.toggle().click()
  expect(pending()).toBe(true)
  expect(note()).toBe("Unsaved changes")

  app.save()
  await ready(() => app.host.querySelector('[role="status"]')?.textContent?.includes("Saved") === true)
  expect(pending()).toBe(false)
  expect(note()).toBe("")

  app.fill("Paid allowance (USD)", "7")
  expect(pending()).toBe(true)
  app.save()
  await ready(() => app.button("Save subagent defaults") !== undefined && !pending())

  await app.tick("deep", "Test model")
  expect(pending()).toBe(true)
})
