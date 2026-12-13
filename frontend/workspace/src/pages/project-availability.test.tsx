import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { JSX } from "solid-js"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"

const cleanups: Array<() => void> = []
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: {
    noExternal: true,
    resolve: { conditions: ["browser", "production"] },
  },
})
const [subject, web] = await Promise.all([
  server.ssrLoadModule("/src/pages/project-availability.tsx") as Promise<typeof import("./project-availability")>,
  server.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
])

afterAll(() => server.close())

afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
})

const mount = (view: () => JSX.Element) => {
  const host = document.createElement("div")
  document.body.append(host)
  cleanups.push(web.render(view, host))
  return host
}

describe("project availability recovery", () => {
  test("recognizes only a confirmed stale project directory", () => {
    expect(
      subject.missingProject({
        name: "ProjectStaleError",
        data: { reason: "missing_directory", directory: "/research/CERBench" },
      }),
    ).toEqual({ directory: "/research/CERBench" })
    expect(subject.missingProject({ response: { status: 410 } })).toEqual({})
    expect(subject.missingProject({ name: "ProjectUnknownError", data: { projectID: "prj_unknown" } })).toBeUndefined()
    expect(subject.missingProject(new Error("Failed to fetch"))).toBeUndefined()
  })

  test("offers safe recovery without suggesting another folder", () => {
    const actions: string[] = []
    const host = mount(() =>
      subject.ProjectUnavailable({
        directory: "/research/CERBench",
        onBack: () => actions.push("back"),
        onRemove: () => actions.push("remove"),
      }),
    )

    expect(host.querySelector("h1")?.textContent).toBe("This project folder can’t be found")
    expect(host.textContent).toContain("It won’t recreate the folder or switch this session to another location.")
    expect(host.textContent).toContain("/research/CERBench")
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")]
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Back to Projects", "Remove from home"])
    buttons.forEach((button) => button.click())
    expect(actions).toEqual(["back", "remove"])
  })
})

describe("workspace recovery", () => {
  const render = async (error: unknown) => {
    const platform = (await server.ssrLoadModule("/src/context/platform.tsx")) as typeof import("@/context/platform")
    const language = (await server.ssrLoadModule("/src/context/language.tsx")) as typeof import("@/context/language")
    const page = (await server.ssrLoadModule("/src/pages/error.tsx")) as typeof import("./error")
    return mount(() =>
      web.createComponent(platform.PlatformProvider, {
        value: {
          platform: "web",
          openLink() {},
          back() {},
          forward() {},
          notify: async () => {},
          restart: async () => {
            throw new Error("Reload blocked")
          },
          checkUpdate: async () => ({ updateAvailable: false }),
        },
        get children() {
          return web.createComponent(language.LanguageProvider, {
            get children() {
              return web.createComponent(page.ErrorPage, { error })
            },
          })
        },
      }),
    )
  }

  test("a refused folder offers Projects ahead of reload and leaves diagnostics collapsed", async () => {
    const host = await render({ name: "ProjectUnknownError", data: { projectID: "prj_unknown" } })
    expect(host.querySelector("button")?.textContent?.trim()).toBe("Back to Projects")
    expect(host.querySelector("details")?.open).toBe(false)
    expect(host.querySelector("pre")?.textContent).toContain("ProjectUnknownError")
  })

  test("a failed module load offers reload and announces recovery failures and update results", async () => {
    const host = await render(new Error("Failed to fetch dynamically imported module"))
    const status = host.querySelector('[role="status"]')!
    expect(host.querySelector("h1")?.textContent).toContain("Part of the workspace")
    const reload = host.querySelector("button")!
    expect(reload.textContent?.trim()).toBe("Reload workspace")
    reload.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(status.textContent).toContain("Reload failed")
    expect(reload.disabled).toBe(false)
    host.querySelector("footer button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(status.textContent).toContain("up to date")
  })
})
