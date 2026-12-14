import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import type { JSX } from "solid-js"
import type { HomeProject } from "./home-workbench"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"

const style = fileURLToPath(new URL("./home-workbench.css", import.meta.url))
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
// Load the signal runtime before rendering so Vite gives both sides the same reactive graph.
const runtime = (await server.ssrLoadModule("solid-js")) as typeof import("solid-js")
const web = (await server.ssrLoadModule("solid-js/web")) as typeof import("solid-js/web")
const subject = (await server.ssrLoadModule("/src/pages/home-workbench.tsx")) as typeof import("./home-workbench")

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

const props = {
  state: "recent" as const,
  projects: [
    {
      id: "prj_atlas",
      name: "Gateway",
      worktree: "/Users/aayam/Research/gateway",
      time: { created: Date.now() - 172_800_000, activity: Date.now() - 86_400_000 },
      updatedAt: Date.now() - 86_400_000,
      pinned: false,
      sessions: 4,
    },
  ],
  archivedProjects: [],
  totalProjects: 1,
  query: "",
  serverName: "Local server",
  serverStatus: "healthy" as const,
  onQuery: (_value: string) => {},
  onOpen: (_project: { id: string }) => {},
  onPin: (_project: { id: string }) => {},
  onArchive: (_project: { id: string }) => {},
  onRestore: (_project: { id: string }) => {},
  onCreate: () => {},
  onRetry: () => {},
  onSettings: () => {},
  onServer: () => {},
}

describe("ProjectsWorkbench", () => {
  test("refreshes activity labels when returning to the app without changing project data", async () => {
    const original = Date.now
    const now = original()
    Date.now = () => now
    try {
      const host = mount(() =>
        subject.ProjectsWorkbench({
          ...props,
          projects: [
            {
              ...props.projects[0],
              time: { created: now - 172_800_000, activity: now - 86_400_000 },
              updatedAt: now - 86_400_000,
            },
          ],
        }),
      )
      await Promise.resolve()
      expect(host.querySelector("time")?.textContent).toContain("1 day")
      Date.now = () => now + 172_800_000
      document.dispatchEvent(new Event("visibilitychange"))
      expect(host.querySelector("time")?.textContent).toContain("3 days")
    } finally {
      Date.now = original
    }
  })

  test("uses creation rather than edit language when no research activity is recorded", () => {
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [{ ...props.projects[0], time: { created: props.projects[0].updatedAt } }],
      }),
    )
    expect(host.querySelector("time")?.textContent).toContain("Created")
    expect(host.querySelector("time")?.textContent).not.toContain("Edited")
  })

  test("renders a useful project row and opens the selected project", async () => {
    const opened: string[] = []
    const host = mount(() => subject.ProjectsWorkbench({ ...props, onOpen: (project) => opened.push(project.id) }))
    const row = host.querySelector<HTMLButtonElement>('[data-project="prj_atlas"]')

    expect(host.querySelector("h1")?.textContent).toBe("Projects")
    expect(row?.querySelector("time")?.title).toBeTruthy()
    expect(row?.textContent).toContain("Gateway")
    expect(row?.textContent).not.toContain("Local project")
    expect(row?.textContent).toContain("4 sessions")
    expect(row?.textContent).toContain("Active")
    expect(row?.textContent).not.toContain("Edited")
    expect(row?.querySelector("time")?.dateTime).toBeTruthy()
    row?.click()
    expect(host.textContent).not.toContain("/Users/aayam")
    expect(opened).toEqual(["prj_atlas"])
  })

  test("keeps in-page search keyboard-accessible and separates global from project actions", async () => {
    const queries: string[] = []
    const host = mount(() => subject.ProjectsWorkbench({ ...props, onQuery: (query) => queries.push(query) }))
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search projects"]')

    if (search) {
      search.value = "gateway"
      search.dispatchEvent(new InputEvent("input", { bubbles: true }))
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    }

    expect(queries).toEqual(["gateway", ""])
    expect(search?.closest(".science-home__toolbar")).toBeTruthy()
    expect(host.querySelector(".science-home__bar input")).toBeNull()
    expect(host.querySelector('button[aria-label="New project"]')).toBeTruthy()
    expect(host.querySelector('button[aria-label="Import existing folder"]')).toBeNull()
    expect(host.querySelector('button[aria-label*="Switch to"]')).toBeNull()
    expect(host.querySelector('button[aria-label="Settings"]')).toBeTruthy()
    expect(host.querySelector('button[aria-label="Local server"]')).toBeTruthy()
    expect(host.querySelector("button.atlas-wordmark")).toBeNull()
    expect(host.querySelector('[role="img"][aria-label="OpenScience"]')).toBeTruthy()
    const wordmark = host.querySelector<HTMLElement>(".atlas-wordmark > span")
    expect(wordmark?.style.fontSize).toBe("14.5px")
    expect(wordmark?.style.fontWeight).toBe("var(--font-weight-emphasis)")
  })

  test("refreshes project details in place and activates the latest record after a reorder", async () => {
    const original = props.projects[0]
    const [projects, update] = runtime.createSignal<HomeProject[]>([original])
    const opened: HomeProject[] = []
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        get projects() {
          return projects()
        },
        onOpen: (project) => opened.push(project),
      }),
    )
    const button = host.querySelector<HTMLButtonElement>("[data-project]")!
    button.focus()
    const revised = { ...original, name: "Updated notes", sessions: 5, working: true }
    update([revised])
    expect(button.textContent).toContain("5 sessions")
    expect(button.textContent).toContain("Working now")
    expect(document.activeElement === button).toBe(true)

    const other = { ...original, name: "Another study", id: "prj_other" }
    update([other, { ...revised, working: false }])
    await Promise.resolve()
    expect(document.activeElement === button).toBe(true)
    expect(button.textContent).not.toContain("Working now")
    button.click()
    expect(opened.map((project) => [project.id, project.name, project.working])).toEqual([
      [original.id, revised.name, false],
    ])
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))
    expect(document.activeElement?.getAttribute("data-project")).toBe(other.id)
  })

  test("recovers a removed row at search without taking focus from a newer selection", async () => {
    const original = props.projects[0]
    const other = { ...original, name: "Another study", id: "prj_other" }
    const [projects, update] = runtime.createSignal([original, other])
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        get projects() {
          return projects()
        },
      }),
    )
    host.querySelector<HTMLButtonElement>('[aria-label="Project actions for Gateway"]')!.focus()
    update([other])
    await Promise.resolve()
    expect(document.activeElement === host.querySelector("input")).toBe(true)
    host.querySelector<HTMLButtonElement>("[data-project]")!.focus()
    update([original])
    const settings = host.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!
    settings.focus()
    await Promise.resolve()
    expect(document.activeElement === settings).toBe(true)
  })

  test("keeps the archive control for the same project and respects an open dialog", async () => {
    const original = props.projects[0]
    const [archived, update] = runtime.createSignal([original])
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [],
        get archivedProjects() {
          return archived()
        },
        shortcutsBlocked: true,
      }),
    )
    host.querySelector("details")!.open = true
    const restore = host.querySelector<HTMLButtonElement>('[aria-label="Restore Gateway"]')!
    restore.focus()
    update([{ ...original, name: "Renamed" }])
    expect(restore.getAttribute("aria-label")).toBe("Restore Renamed")
    expect(document.activeElement === restore).toBe(true)
    update([])
    await Promise.resolve()
    expect(document.activeElement === host.querySelector("input")).toBe(false)
  })

  test("reports work in progress and leaves keyboard input to the active dialog", async () => {
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [{ ...props.projects[0], working: true }],
        shortcutsBlocked: true,
      }),
    )
    await Promise.resolve()
    expect(host.querySelector("[data-project]")?.textContent).toContain("Working now")
    const event = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(document.activeElement).not.toBe(host.querySelector("input"))
  })

  test("announces dynamic result counts without leaving a visual count badge", async () => {
    const total = mount(() => subject.ProjectsWorkbench({ ...props, totalProjects: 43 }))
    expect(total.querySelector(".science-home__results-summary")?.textContent).toBe("43 projects")
    expect(total.querySelector(".science-home__results-summary")?.classList.contains("sr-only")).toBe(true)
    expect(total.querySelector(".science-home__count")).toBeNull()
    cleanups.pop()?.()
    total.remove()

    const filtered = mount(() => subject.ProjectsWorkbench({ ...props, totalProjects: 43, query: "gateway" }))
    expect(filtered.querySelector(".science-home__results-summary")?.textContent).toBe("1 of 43 projects")
  })

  test("exposes independent pin and archive controls without opening the project", async () => {
    const calls: string[] = []
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [{ ...props.projects[0], pinned: true }],
        onOpen: (project) => calls.push(`open:${project.id}`),
        onPin: (project) => calls.push(`pin:${project.id}`),
        onArchive: (project) => calls.push(`archive:${project.id}`),
      }),
    )

    // happy-dom has no animation timeline to finish a closing menu.
    const styles = document.createElement("style")
    styles.textContent = '[role="menu"] { animation-name: none; }'
    host.append(styles)
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Project actions for Gateway"]')!
    const choose = async (label: string) => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
      await Bun.sleep(0)
      const action = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (item) => item.textContent?.trim() === label,
      )
      expect(action).toBeDefined()
      action!.focus()
      action!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
      for (let i = 0; i < 20 && (action!.isConnected || document.activeElement !== trigger); i++) await Bun.sleep(5)
      expect(action!.isConnected).toBe(false)
    }
    await choose("Unpin project")
    await choose("Archive project…")
    for (let i = 0; i < 20 && calls.length < 2; i++) await Bun.sleep(5)

    expect(host.querySelector('[data-pinned="true"]')).toBeTruthy()
    expect(calls).toEqual(["pin:prj_atlas", "archive:prj_atlas"])
  })

  test("discloses archived projects and restores them without exposing their path", async () => {
    const restored: string[] = []
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        archivedProjects: [
          {
            ...props.projects[0],
            id: "prj_archived",
            name: "Archived study",
            worktree: "/Users/aayam/Research/private-path",
            time: { created: 1, archived: 2 },
          },
        ],
        onRestore: (project) => {
          restored.push(project.id)
        },
      }),
    )

    expect(host.querySelector(".science-home__archived")?.textContent).toContain("Archived")
    expect(host.textContent).toContain("Archived study")
    expect(host.textContent).not.toContain("/Users/aayam")
    host.querySelector<HTMLButtonElement>(".science-home__archived button")?.click()
    expect(restored).toEqual(["prj_archived"])
  })

  test("keeps an archived-only home recoverable instead of calling it a search miss", async () => {
    const host = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [],
        totalProjects: 0,
        archivedProjects: [{ ...props.projects[0], time: { created: 1, archived: 2 } }],
      }),
    )

    expect(host.textContent).toContain("No active projects")
    expect(host.textContent).not.toContain("No matching projects")
    expect(host.querySelector(".science-home__archived")).toBeTruthy()
  })

  test("keeps loading, error, empty, and no-match recovery explicit", async () => {
    const calls: string[] = []
    const loading = mount(() => subject.ProjectsWorkbench({ ...props, state: "loading", projects: [] }))
    expect(loading.querySelector('[role="status"]')?.textContent).toContain("Loading projects")
    cleanups.pop()?.()
    loading.remove()

    const error = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        state: "error",
        projects: [],
        onRetry: () => calls.push("retry"),
      }),
    )
    expect(error.querySelector('[role="alert"]')?.textContent).toContain("Try again")
    cleanups.pop()?.()
    error.remove()

    const empty = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        state: "empty",
        projects: [],
        onCreate: () => calls.push("create"),
      }),
    )
    empty.querySelector<HTMLButtonElement>('button[aria-label="New project"]')?.click()
    expect(empty.querySelector(".science-home__state")?.textContent).toContain("Create your first project")
    // The empty state carries its own create action so a first run never has
    // to find the toolbar button.
    const before = calls.length
    empty.querySelector<HTMLButtonElement>(".science-home__state button")?.click()
    expect(calls.length).toBe(before + 1)
    expect(empty.querySelector('[aria-label="Import existing folder"]')).toBeNull()
    cleanups.pop()?.()
    empty.remove()

    const missing = mount(() =>
      subject.ProjectsWorkbench({
        ...props,
        projects: [],
        query: "missing",
        onQuery: (query) => calls.push(`query:${query}`),
      }),
    )
    expect(missing.textContent).toContain("No matching projects")
    Array.from(missing.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Clear search"))
      ?.click()

    expect(calls).toEqual(["create", "create", "query:"])
  })
})
