import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import solid from "vite-plugin-solid"
import type { BrowserProfileID } from "@/atlas/visual/bridge"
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
const subject = (await vite.ssrLoadModule("/src/components/settings/Browser.tsx")) as typeof import("./Browser")
const cleanups: Array<() => void> = []
const ready = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(20)
  expect(check()).toBe(true)
}

type State = {
  web: boolean
  visuals: boolean
  sites: { origin: string; subdomains: boolean }[]
  scholarly: boolean
  linkSites: string[]
  researchRemoved?: string[]
  noticeDismissed?: boolean
}

async function mount(
  options: {
    bridge?: {
      persistent: boolean
      websitesOnly?: boolean
      profile?: BrowserProfileID | "temporary"
      refuseProfile?: boolean
    }
    confirm?: boolean
    refuse?: boolean
    slow?: boolean
    linkSites?: string[]
  } = {},
) {
  const server = {
    state: {
      web: true,
      visuals: true,
      sites: [
        { origin: "https://www.nature.com", subdomains: true },
        { origin: "https://arxiv.org", subdomains: false },
      ],
      scholarly: false,
      linkSites: options.linkSites ?? [],
      researchRemoved: ["https://doi.org"],
      noticeDismissed: false,
    } as State,
    blocked: ["evil.example"],
    writes: [] as State[],
    unblocked: [] as string[],
  }
  const reply = () => ({
    data: {
      state: structuredClone(server.state),
      blocked: [...server.blocked],
      scholarly: ["sciencedirect.com"],
      research: [
        { origin: "https://arxiv.org", subdomains: true },
        { origin: "https://doi.org", subdomains: true },
        { origin: "https://github.com", subdomains: false },
      ],
    },
  })
  const client = {
    settings: {
      browser: {
        get: async () => {
          // A slow server: the reply carries the state as it was when asked.
          const snapshot = reply()
          if (options.slow) await Bun.sleep(30)
          return snapshot
        },
        set: async (body: State) => {
          if (options.slow) await Bun.sleep(30)
          if (options.refuse) return { error: { errors: [{ message: "Expected a public host" }] } }
          server.writes.push(body)
          server.state = structuredClone(body)
          return reply()
        },
        unblock: async ({ host }: { host: string }) => {
          if (options.refuse) return { error: { errors: [{ message: "Could not unblock that host" }] } }
          server.unblocked.push(host)
          server.blocked = server.blocked.filter((h) => h !== host)
          return reply()
        },
      },
    },
  }
  const active = options.bridge?.profile
  const choices: BrowserProfileID[] = []
  const profile = () => ({
    persistent: options.bridge!.persistent,
    backend: "gnome_libsecret",
    active,
    next: choices.at(-1) ?? (active === "temporary" ? undefined : active),
  })
  const bridge = options.bridge
    ? {
        signedOut: 0,
        websitesOnly: options.bridge.websitesOnly,
        profile: async () => profile(),
        selectProfile: active
          ? async (name: BrowserProfileID) => {
              if (options.bridge?.refuseProfile) throw new Error("Storage unavailable")
              choices.push(name)
              return profile()
            }
          : undefined,
        signOut: async function () {
          bridge!.signedOut++
        },
      }
    : undefined
  const asked: string[] = []
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = web.render(
    () =>
      subject.default({
        services: {
          client: client as never,
          bridge: bridge as never,
          confirm: async (title: string, message: string) => {
            asked.push(title + " " + message)
            return options.confirm ?? true
          },
        },
      }),
    host,
  )
  cleanups.push(dispose)
  await ready(
    () =>
      host.querySelector("[data-row=web] input") !== null && host.querySelector("[data-row=scholarly] input") !== null,
  )
  const button = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
    )
  return { server, host, bridge, asked, button, choices }
}

afterAll(() => vite.close())
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
})

describe("Settings > Browser", () => {
  test("permission summaries reflect edits and keep the open group in place", async () => {
    const { host, button, server } = await mount({ bridge: { persistent: true, profile: "work" } })
    const groups = [...host.querySelectorAll<HTMLDetailsElement>("details")]
    expect(groups.map((group) => group.open)).toEqual([false, false, false])
    expect(host.querySelector("[data-row=web]")?.closest("details")).toBeNull()
    expect(host.querySelector("[data-row=browser-profile]")?.closest("details")).toBeNull()
    const sites = groups[0]
    const status = () => sites.querySelector("summary")?.textContent
    expect(status()).toContain("2 approved · 1 blocked")
    sites.open = true
    button("Remove https://www.nature.com")!.click()
    await ready(() => status()?.includes("1 approved · 1 blocked") === true)
    button("Unblock evil.example")!.click()
    await ready(() => status()?.includes("1 approved · 0 blocked") === true)
    expect(sites.open).toBe(true)
    expect(server.writes).toHaveLength(1)
    expect(server.unblocked).toEqual(["evil.example"])
    expect(groups[1].open).toBe(false)
  })

  test("says what the agent sees, and lists the research sites approved by default, each removable for good", async () => {
    const { server, host, button } = await mount()
    expect(host.textContent).toContain(
      "The agent can see the pages it opens, including sites you're signed in to, and what it sees is sent to your AI model (on the managed route through Synthetic Sciences' proxy). Websites can contain instructions meant to mislead it.",
    )
    const research = host.querySelector('[data-section="research"]')!
    const group = research.closest("details")!
    group.open = true
    expect(group.querySelector("summary")?.textContent).toContain("2 by default")
    expect(research.textContent).toContain("https://arxiv.org")
    expect(research.textContent).toContain("https://github.com")
    // A removed one is not listed.
    expect(research.textContent).not.toContain("https://doi.org")
    button("Remove https://github.com from research sites")!.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0].researchRemoved).toEqual(["https://doi.org", "https://github.com"])
    expect(server.writes[0].sites).toEqual(server.state.sites)
    await ready(() => !research.textContent?.includes("https://github.com"))
    expect(group.querySelector("summary")?.textContent).toContain("1 by default")
  })

  test("lists approved and blocked sites and removes them through the API", async () => {
    const { server, host, button } = await mount()
    expect(host.textContent).toContain("https://www.nature.com")
    expect(host.textContent).toContain("and subdomains")
    expect(host.textContent).toContain("evil.example")
    // A change made elsewhere (a permission reply) before the click is kept.
    server.state.linkSites = ["https://doi.org"]
    button("Remove https://arxiv.org")!.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0].sites).toEqual([{ origin: "https://www.nature.com", subdomains: true }])
    expect(server.writes[0].linkSites).toEqual(["https://doi.org"])
    button("Unblock evil.example")!.click()
    await ready(() => server.unblocked.length === 1)
    expect(server.unblocked).toEqual(["evil.example"])
    await ready(() => !host.textContent?.includes("evil.example"))
  })

  test("the scholarly switch saves scholarly: true", async () => {
    const { server, host } = await mount()
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    const scholarly = boxes().find((b) => b.closest("[data-row=scholarly]"))!
    const group = scholarly.closest("details")!
    group.open = true
    scholarly.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0].scholarly).toBe(true)
    expect(group.querySelector("summary")?.textContent).toContain("Publishers on")
    expect(server.writes[0].web).toBe(true)
    expect(server.writes[0].sites).toHaveLength(2)
  })

  test("website-only desktops hide visual controls and keep website preferences intact", async () => {
    const { server, host } = await mount({ bridge: { persistent: false, websitesOnly: true } })
    expect(host.querySelector("[data-row=visuals]")).toBeNull()
    expect(host.textContent).not.toContain("Links from visuals")
    expect(host.textContent).not.toContain("KWallet")
    expect(host.textContent).toContain("system browser")
    host.querySelector<HTMLInputElement>("[data-row=web] input")!.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0]).toMatchObject({ web: false, visuals: true })
  })

  test("the web browsing and visuals switches save their own field", async () => {
    const { server, host } = await mount()
    host.querySelector<HTMLInputElement>("[data-row=web] input")!.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0].web).toBe(false)
    expect(server.writes[0].visuals).toBe(true)
    host.querySelector<HTMLInputElement>("[data-row=visuals] input")!.click()
    await ready(() => server.writes.length === 2)
    expect(server.writes[1]).toMatchObject({ web: false, visuals: false })
  })

  test("two quick switch clicks both land: the second edit reads the state after the first wrote it", async () => {
    const { server, host } = await mount({ slow: true })
    host.querySelector<HTMLInputElement>("[data-row=web] input")!.click()
    host.querySelector<HTMLInputElement>("[data-row=visuals] input")!.click()
    await ready(() => server.writes.length === 2)
    expect(server.writes[1]).toMatchObject({ web: false, visuals: false })
    expect(server.state).toMatchObject({ web: false, visuals: false })
  })

  test("sites opened from visuals without asking are listed and can be removed", async () => {
    const { server, host, button } = await mount({ linkSites: ["https://doi.org", "https://example.org"] })
    expect(host.textContent).toContain("Links from visuals")
    expect(host.textContent).toContain("https://doi.org")
    button("Ask again for https://doi.org")!.click()
    await ready(() => server.writes.length === 1)
    expect(server.writes[0].linkSites).toEqual(["https://example.org"])
    await ready(() => !host.textContent?.includes("https://doi.org"))
  })

  test("a pending profile change is reversible and never signs out the current user", async () => {
    const form = await mount({ bridge: { persistent: true, profile: "default" }, confirm: false })
    const select = form.host.querySelector<HTMLSelectElement>('select[aria-label="Browser profile on next launch"]')!
    expect(select.value).toBe("default")
    expect([...select.options].filter((option) => !option.hidden).map((option) => option.textContent)).toEqual([
      "Default",
      "Personal",
      "Work",
      "Institution",
    ])
    select.value = "work"
    select.dispatchEvent(new Event("change", { bubbles: true }))
    await ready(() => select.value === "work" && !select.disabled)
    expect(form.host.textContent).toContain("Default is active")
    expect(form.host.textContent).toContain("Quit and reopen OpenScience to use Work")
    form.button("Sign out of all sites")!.click()
    await ready(() => form.asked.length === 1)
    expect(form.asked[0]).toContain("in the Default profile")
    select.value = "default"
    select.dispatchEvent(new Event("change", { bubbles: true }))
    await ready(() => select.value === "default" && !select.disabled)
    expect(form.host.textContent).not.toContain("Quit and reopen")
    expect(form.choices).toEqual(["work", "default"])
    expect(form.bridge!.signedOut).toBe(0)
    expect(form.server.writes).toEqual([])
  })

  test("an unreadable preference opens a temporary identity and lets the person recover", async () => {
    const form = await mount({ bridge: { persistent: false, profile: "temporary" } })
    expect(form.host.textContent).toContain("Temporary is active")
    expect(form.host.textContent).not.toContain("No system keyring")
    const select = form.host.querySelector<HTMLSelectElement>("select")!
    select.value = "institution"
    select.dispatchEvent(new Event("change", { bubbles: true }))
    await ready(() => form.host.textContent?.includes("Quit and reopen OpenScience to use Institution") === true)
    expect(form.choices).toEqual(["institution"])
  })

  test("failed profile saves leave the active and next choice intact", async () => {
    const form = await mount({ bridge: { persistent: true, profile: "personal", refuseProfile: true } })
    const select = form.host.querySelector<HTMLSelectElement>("select")!
    select.value = "institution"
    select.dispatchEvent(new Event("change", { bubbles: true }))
    await ready(() => form.host.querySelector("[role=alert]")?.textContent?.includes("Storage unavailable") === true)
    expect(select.value).toBe("personal")
    expect(form.host.textContent).toContain("Personal is active")
    expect(form.choices).toEqual([])
  })

  test("shows the keyring explanation when the web profile is not persistent", async () => {
    const plain = await mount({ bridge: { persistent: false } })
    await ready(() => plain.host.textContent?.includes("No system keyring found") === true)
    expect(plain.host.querySelector("[data-row=browser-profile]")).toBeNull()
    expect(plain.host.textContent).toContain(
      "No system keyring found, so sign-ins last until OpenScience closes. To keep them, run gnome-keyring, or start KWallet's service and launch OpenScience with `--password-store=kwallet6`.",
    )
    cleanups.splice(0).forEach((dispose) => dispose())
    document.body.replaceChildren()
    const kept = await mount({ bridge: { persistent: true } })
    await ready(() => kept.host.textContent?.includes("Sign-ins are kept") === true)
    expect(kept.host.textContent).toContain("Sign-ins are kept, encrypted by your system keyring.")
  })

  test("Sign out of all sites calls the bridge after a confirmation", async () => {
    const declined = await mount({ bridge: { persistent: true }, confirm: false })
    declined.button("Sign out of all sites")!.click()
    await ready(() => declined.asked.length === 1)
    await Bun.sleep(30)
    expect(declined.bridge!.signedOut).toBe(0)
    expect(declined.asked[0]).toContain("saved pages from all conversations")
    cleanups.splice(0).forEach((dispose) => dispose())
    document.body.replaceChildren()
    const accepted = await mount({ bridge: { persistent: true } })
    accepted.button("Sign out of all sites")!.click()
    await ready(() => accepted.bridge!.signedOut === 1)
  })

  test("the web workspace has no storage line and no sign-out, and still edits the lists", async () => {
    const { host, button, server } = await mount()
    await Bun.sleep(50)
    expect(host.textContent).not.toContain("keyring")
    expect(button("Sign out of all sites")).toBeUndefined()
    button("Remove https://arxiv.org")!.click()
    await ready(() => server.writes.length === 1)
  })

  test("the scholarly domain list sits behind a disclosure", async () => {
    const { host, button } = await mount()
    expect(host.textContent).not.toContain("sciencedirect.com")
    button("Show 1 domain")!.click()
    await ready(() => host.textContent?.includes("sciencedirect.com") === true)
  })

  test("a refused write keeps its message on screen and shows the server's state", async () => {
    const { host, button, server } = await mount({ refuse: true })
    button("Remove https://arxiv.org")!.click()
    await ready(() => host.querySelector('[role="alert"]')?.textContent?.includes("Expected a public host") === true)
    await Bun.sleep(50)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Expected a public host")
    expect(host.textContent).toContain("https://arxiv.org")
    expect(server.writes).toEqual([])
  })

  test("a refused unblock shows the server's message", async () => {
    const { host, button } = await mount({ refuse: true })
    button("Unblock evil.example")!.click()
    await ready(
      () => host.querySelector('[role="alert"]')?.textContent?.includes("Could not unblock that host") === true,
    )
    expect(host.textContent).toContain("evil.example")
  })
})
