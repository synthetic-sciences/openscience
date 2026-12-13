import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import { createTestServer } from "../../test/vite"
import { localProfilesAvailable } from "./terminal-endpoint"

const server = await createTestServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const [subject, platform, web, persist] = await Promise.all([
  server.ssrLoadModule("/src/atlas/ClaudeProfiles.tsx") as Promise<typeof import("./ClaudeProfiles")>,
  server.ssrLoadModule("/src/context/platform.tsx") as Promise<typeof import("@/context/platform")>,
  server.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
  server.ssrLoadModule("/src/utils/persist.ts") as Promise<typeof import("@/utils/persist")>,
])
afterAll(() => server.close())

const cleanups: VoidFunction[] = []
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
  persist.flushPersisted()
  localStorage.clear()
})

function mount(open: (name: string) => Promise<void>) {
  const closed: boolean[] = []
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = web.render(
    () =>
      web.createComponent(platform.PlatformProvider, {
        value: {
          platform: "web",
          openLink() {},
          back() {},
          forward() {},
          notify: async () => {},
          restart: async () => {},
        },
        get children() {
          return web.createComponent(subject.ClaudeProfiles, {
            disabled: false,
            open,
            close: (opened) => closed.push(opened),
          })
        },
      }),
    host,
  )
  cleanups.push(dispose)
  const input = host.querySelector("input")!
  return {
    host,
    closed,
    input,
    async submit(name: string) {
      input.value = name
      input.dispatchEvent(new Event("input", { bubbles: true }))
      host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
      await Bun.sleep(0)
    },
    unmount() {
      dispose()
      host.remove()
      persist.flushPersisted()
    },
  }
}

test("the profile picker is restricted to a local workspace and a local server", () => {
  const local = "http://localhost:4000"
  expect(localProfilesAvailable("/prefix", local)).toBe(true)
  expect(localProfilesAvailable("http://127.0.0.1:4096", local)).toBe(true)
  expect(localProfilesAvailable("https://workspace.invalid", local)).toBe(false)
  expect(localProfilesAvailable(local, "https://workspace.invalid")).toBe(false)
  expect(localProfilesAvailable("//localhost.invalid", local)).toBe(false)
  expect(localProfilesAvailable(local, "file://localhost")).toBe(false)
})

test("opening and forgetting a recent name never submits a command or a sign-out", async () => {
  const names: string[] = []
  const open = async (name: string) => {
    names.push(name)
  }
  const first = mount(open)
  expect(document.activeElement).toBe(first.input)
  await first.submit("  Lab One  ")
  expect(first.closed).toEqual([true])
  first.unmount()
  const second = mount(open)
  second.host.querySelector<HTMLButtonElement>("li button")!.click()
  await Bun.sleep(0)
  expect(names).toEqual(["Lab One", "Lab One"])
  second.unmount()
  const third = mount(open)
  await third.submit("LAB ONE")
  expect(third.host.querySelectorAll("li")).toHaveLength(1)
  third.host.querySelector<HTMLButtonElement>('[aria-label="Forget name LAB ONE"]')!.click()
  third.unmount()
  expect(mount(open).host.querySelector("li")).toBeNull()
  expect(names).toEqual(["Lab One", "Lab One", "LAB ONE"])
})

test("rejected names and failed launches stay editable and never appear in recents", async () => {
  const names: string[] = []
  const view = mount(async (name) => {
    names.push(name)
    throw { message: "Install the CLI first" }
  })
  await view.submit("Lab; echo")
  expect(names).toEqual([])
  expect(view.host.querySelector('[role="alert"]')).not.toBeNull()
  await view.submit("Lab")
  expect(names).toEqual(["Lab"])
  expect(view.host.querySelector('[role="alert"]')?.textContent).toBe("Install the CLI first")
  expect(view.input.value).toBe("Lab")
  expect(view.host.querySelector("li")).toBeNull()
  expect(view.closed).toEqual([])
  view.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(view.closed).toEqual([false])
})
