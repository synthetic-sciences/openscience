import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../../test/vite"
import solid from "vite-plugin-solid"
import type { VisualLink } from "./bridge"
import type { LinkSites } from "./LinkBar"

const server = await createServer({
  root: fileURLToPath(new URL("../../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web", "solid-js/store"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const runtime = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const subject = (await server.ssrLoadModule("/src/atlas/visual/LinkBar.tsx")) as typeof import("./LinkBar")
const cleanups: Array<() => void> = []

afterAll(() => server.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const URL_ = "https://www.Nature.com./articles/s41586-024-00001?ref=visual#fig-2"

function mount(link: VisualLink, options: { sites?: string[]; auto?: boolean; failAdd?: string } = {}) {
  const origins = [...(options.sites ?? [])]
  const calls: unknown[][] = []
  const sites: LinkSites = {
    list: async () => [...origins],
    add: async (origin) => {
      calls.push(["add", origin])
      if (options.failAdd) throw new Error(options.failAdd)
      origins.push(origin)
    },
  }
  const [current, setLink] = runtime.createSignal(link)
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(
    web.render(
      () =>
        web.createComponent(subject.LinkBar, {
          get link() {
            return current()
          },
          sites,
          auto: options.auto ?? true,
          open: async (url: string) => void calls.push(["open", url]),
          dismiss: () => void calls.push(["dismiss"]),
        }),
      host,
    ),
  )
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)
  return { host, calls, button, setLink, origins }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe("Link bar", () => {
  test("the link bar highlights after the host and Open creates a website tab", async () => {
    const bar = mount({ url: URL_, agent: false })
    await settle()
    const address = bar.host.querySelector('[data-slot="link-address"]')!
    // The address as the browser will load it.
    expect(address.textContent).toBe("https://www.nature.com./articles/s41586-024-00001?ref=visual#fig-2")
    // Everything after the host is marked; the host itself is not.
    expect(address.querySelector("strong")?.textContent).toBe("www.nature.com.")
    expect(address.querySelector("mark")?.textContent).toBe("/articles/s41586-024-00001?ref=visual#fig-2")
    bar.button("Open")!.click()
    await settle()
    expect(bar.calls).toEqual([["open", URL_]])
  })

  test("Always open this site remembers the origin, then opens", async () => {
    const bar = mount({ url: URL_, agent: false })
    await settle()
    bar.button("Always open this site")!.click()
    await settle()
    // The origin as the backend stores it: lower case, no trailing dot.
    expect(bar.calls).toEqual([
      ["add", "https://www.nature.com"],
      ["open", URL_],
    ])
  })

  test("a site that cannot be remembered says why and does not open", async () => {
    const bar = mount({ url: URL_, agent: false }, { failAdd: "Expected a canonical http(s) origin" })
    await settle()
    bar.button("Always open this site")!.click()
    await settle()
    expect(bar.calls).toEqual([["add", "https://www.nature.com"]])
    expect(bar.host.querySelector('[role="alert"]')?.textContent).toContain("Expected a canonical http(s) origin")
  })

  test("a link to an origin in linkSites opens without the bar, unless the agent caused it", async () => {
    const person = mount({ url: URL_, agent: false }, { sites: ["https://www.nature.com"] })
    await settle()
    expect(person.calls).toEqual([["open", URL_]])
    expect(person.button("Open")).toBeUndefined()

    const agent = mount({ url: URL_, agent: true }, { sites: ["https://www.nature.com"] })
    await settle()
    expect(agent.calls).toEqual([])
    expect(agent.button("Open")).toBeDefined()

    // Another site, or a pane that may not open on its own (shown in another window): the bar.
    const other = mount({ url: "https://example.org/a", agent: false }, { sites: ["https://www.nature.com"] })
    const hidden = mount({ url: URL_, agent: false }, { sites: ["https://www.nature.com"], auto: false })
    await settle()
    expect(other.calls).toEqual([])
    expect(other.button("Open")).toBeDefined()
    expect(hidden.calls).toEqual([])
    expect(hidden.button("Open")).toBeDefined()
  })

  test("dismiss clears the link", async () => {
    const bar = mount({ url: URL_, agent: true })
    await settle()
    bar.host.querySelector<HTMLElement>('[aria-label="Dismiss link"]')!.click()
    expect(bar.calls).toEqual([["dismiss"]])
  })

  test("remembering a site writes the whole browser settings back with the origin added", async () => {
    const state = {
      web: true,
      visuals: true,
      sites: [{ origin: "https://arxiv.org", subdomains: false }],
      scholarly: true,
      linkSites: ["https://doi.org"],
    }
    const written: unknown[] = []
    const settings = {
      get: async () => ({ data: { state: structuredClone(state), blocked: [], scholarly: [] } }),
      set: async (body: typeof state) => {
        written.push(body)
        return { data: { state: body, blocked: [], scholarly: [] } }
      },
    }
    const sites = subject.browserLinkSites(() => settings as never)
    expect(await sites.list()).toEqual(["https://doi.org"])
    await sites.add("https://www.nature.com")
    await sites.add("https://doi.org")
    // Nothing else changes, and an origin already there is not written again.
    expect(written).toEqual([{ ...state, linkSites: ["https://doi.org", "https://www.nature.com"] }])

    const refusing = subject.browserLinkSites(
      () =>
        ({
          get: settings.get,
          set: async () => ({ error: { success: false, data: null, errors: [{ message: "Expected a public host" }] } }),
        }) as never,
    )
    await expect(refusing.add("https://example.org")).rejects.toThrow("Expected a public host")
  })

  test("the host shown is the one the address resolves to, never a look-alike", async () => {
    const shown = async (url: string) => {
      const bar = mount({ url, agent: true })
      await settle()
      const address = bar.host.querySelector('[data-slot="link-address"]')!
      return {
        text: address.textContent,
        host: address.querySelector("strong")?.textContent,
        marked: [...address.querySelectorAll("mark")].map((mark) => mark.textContent),
      }
    }
    // A backslash ends the host: the page goes to evil.com.
    expect(await shown("https://evil.com\\@bank.com/")).toEqual({
      text: "https://evil.com/@bank.com/",
      host: "evil.com",
      marked: ["/@bank.com/"],
    })
    // A Cyrillic look-alike shows as punycode.
    expect((await shown("https://\u0430pple.com/")).host).toBe("xn--pple-43d.com")
    // No slashes after the scheme still names a host.
    expect(await shown("https:evil.com/x")).toEqual({ text: "https://evil.com/x", host: "evil.com", marked: ["/x"] })
    // Credentials before the host are marked, not mistaken for it.
    expect(await shown("https://accounts.google.com:pw@bank.example/p")).toEqual({
      text: "https://accounts.google.com:pw@bank.example/p",
      host: "bank.example",
      marked: ["accounts.google.com:pw@", "/p"],
    })
  })

  test("an address that does not parse cannot be opened", async () => {
    const bar = mount({ url: "https://exa mple.com/", agent: false }, { sites: ["https://exa mple.com"] })
    await settle()
    expect(bar.calls).toEqual([])
    expect(bar.host.querySelector('[data-slot="link-address"]')?.textContent).toBe("https://exa mple.com/")
    expect(bar.button("Open")).toBeUndefined()
    expect(bar.button("Always open this site")).toBeUndefined()
    bar.host.querySelector<HTMLElement>('[aria-label="Dismiss link"]')!.click()
    expect(bar.calls).toEqual([["dismiss"]])
  })
})
