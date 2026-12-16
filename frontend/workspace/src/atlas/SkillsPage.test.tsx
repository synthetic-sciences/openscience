import { afterAll, afterEach, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { createTestServer as createServer } from "../../test/vite"
import solid from "vite-plugin-solid"
import type { Skill, SkillsPageServices, SkillRoot } from "./SkillsPage"
import { skillSelection } from "./skill-selection"

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  mode: "production",
  logLevel: "silent",
  plugins: [solid({ ssr: false, dev: false })],
  server: { middlewareMode: true },
  appType: "custom",
  resolve: { conditions: ["browser", "production"], dedupe: ["solid-js", "solid-js/web"] },
  ssr: { noExternal: true, resolve: { conditions: ["browser", "production"] } },
})
const [subject, web, stores] = await Promise.all([
  vite.ssrLoadModule("/src/atlas/SkillsPage.tsx") as Promise<typeof import("./SkillsPage")>,
  vite.ssrLoadModule("solid-js/web") as Promise<typeof import("solid-js/web")>,
  vite.ssrLoadModule("solid-js/store") as Promise<typeof import("solid-js/store")>,
])
const cleanups: Array<() => void> = []
afterAll(() => vite.close())
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup())
  document.body.replaceChildren()
  localStorage.clear()
})
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

// A core skill, two library skills on one shelf, a personal skill, and a
// policy-blocked library skill on another shelf.
const fixtures = [
  { name: "figures", category: "core", location: "/skills/core/figures/SKILL.md", action: "allow" as const },
  { name: "biology", category: "biology", location: "/skills/biology/biology/SKILL.md", action: "ask" as const },
  { name: "chemistry", category: "biology", location: "/skills/biology/chemistry/SKILL.md", action: "allow" as const },
  { name: "restricted", category: "physics", location: "/skills/physics/restricted/SKILL.md", action: "deny" as const },
  {
    name: "my-notes",
    category: "writing",
    location: "/home/me/.openscience/user-skills/my-notes/SKILL.md",
    action: "allow" as const,
    origin: "user" as const,
  },
]
function fixture(
  server: string,
  disabled: string[] = [],
  projectDisabled = false,
  hold?: Promise<void>,
  catalog: (Skill & { action: NonNullable<Skill["permission_action"]> })[] = fixtures,
  scope?: string,
) {
  const [config, setConfig] = stores.createStore({ disabled })
  const calls: Array<{ names: string[]; enabled: boolean }> = []
  const writes: Array<{ name: string; content: string }> = []
  const removed: string[] = []
  const roots: SkillRoot[] = [
    { path: "/app/skills", kind: "bundled", skills: 4, shadowed: 0 },
    { path: "/home/me/.openscience/user-skills", kind: "user", skills: 1, shadowed: 0 },
    { path: "/data/team-skills", kind: "runtime", skills: 3, shadowed: 1 },
  ]
  const added: Array<{ path: string; persist?: string }> = []
  const service: SkillsPageServices = {
    server,
    load: async () => {
      await hold
      return catalog.map((skill) => ({
        name: skill.name,
        description: skill.description ?? `${skill.name} research workflow. More detail follows.`,
        summary: skill.summary,
        location: skill.location,
        category: skill.category,
        origin: skill.origin,
        permission_action: skill.action,
        enabled: projectDisabled && skill.name === "chemistry" ? false : !disabled.includes(skill.name),
        disabled_by:
          projectDisabled && skill.name === "chemistry"
            ? "project"
            : disabled.includes(skill.name)
              ? "server"
              : undefined,
      }))
    },
    disabled: () => config.disabled,
    permission: () => ({ skill: "allow" }),
    select: async (names, enabled) => {
      calls.push({ names, enabled })
      const next = skillSelection(config.disabled, names, enabled)
      setConfig("disabled", next)
      return next
    },
    create: async (name, content) => void writes.push({ name, content }),
    read: async (name) => `---\nname: ${name}\ndescription: existing\n---\n\nBody of ${name}.\n`,
    remove: async (name) => void removed.push(name),
    install: async () => ({ installed: [], rejected: [] }),
    roots: async () => ({
      roots,
      shadowed: [
        { name: "biology", location: "/data/team-skills/biology/SKILL.md", by: "/skills/biology/biology/SKILL.md" },
      ],
    }),
    addRoot: async (path, persist) => {
      added.push({ path, persist })
      return { path, kind: "runtime", skills: 2, shadowed: 0 }
    },
    removeRoot: async () => undefined,
  }
  const host = document.createElement("div")
  document.body.append(host)
  const unmount = web.render(() => subject.default({ embedded: true, scope, services: service }), host)
  cleanups.push(unmount)
  return { host, calls, writes, removed, added, service, config, unmount }
}
const button = (host: HTMLElement, prefix: string) =>
  Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((element) =>
    element.textContent?.trim().startsWith(prefix),
  )!
const rows = (host: HTMLElement) => Array.from(host.querySelectorAll(".skills-workspace__row"))
const names = (host: HTMLElement) => rows(host).map((row) => row.querySelector("code")?.textContent)
const toggleOf = (host: HTMLElement, name: string) =>
  rows(host)
    .find((row) => row.querySelector("code")?.textContent === `/${name}`)
    ?.querySelector<HTMLInputElement>('input[role="switch"]')

test("the catalog waits on the atom mark and yields it to the first shelves", async () => {
  const gate = Promise.withResolvers<void>()
  const { host } = fixture("http://skills-test:4100", [], false, gate.promise)
  await settle()

  const loader = host.querySelector('[data-component="atom-loader"]')
  expect(loader?.getAttribute("caption")).toBe("Loading skills")
  // A pane, not a whole surface.
  expect(Number(loader?.getAttribute("size"))).toBeGreaterThanOrEqual(120)
  expect(Number(loader?.getAttribute("size"))).toBeLessThanOrEqual(160)
  expect(loader?.closest('[role="status"]')).not.toBeNull()
  expect(host.textContent).not.toContain("Fetching the latest catalog")

  gate.resolve()
  await settle()
  expect(host.querySelector('[data-component="atom-loader"]')).toBeNull()
  expect(names(host)).toEqual(["/figures", "/my-notes"])
})

test("core leads, the library folds into shelves, and views narrow the catalog without touching policy", async () => {
  const { host, calls, config } = fixture("http://skills-test:4101", ["chemistry"])
  await settle()
  // restricted is denied by policy, so it never counts as active.
  expect(host.textContent).toContain("3 active")
  expect(host.textContent).toContain("5 in library")
  // Sections: Core and Personal rows are open; library shelves are folded.
  expect(names(host)).toEqual(["/figures", "/my-notes"])
  expect(host.textContent).toContain("Biology")
  expect(host.textContent).toContain("2 skills · 1 off")
  expect(toggleOf(host, "figures")?.checked).toBe(true)

  const shelf = host.querySelector<HTMLButtonElement>('.skills-workspace__shelf-toggle[aria-expanded="false"]')!
  shelf.click()
  expect(names(host)).toEqual(["/figures", "/my-notes", "/biology", "/chemistry"])
  expect(host.textContent).toContain("Ask first")
  expect(toggleOf(host, "restricted")).toBeUndefined()

  button(host, "Off").click()
  expect(names(host)).toEqual(["/chemistry", "/restricted"])
  expect(host.textContent).toContain("Blocked by policy")
  expect(toggleOf(host, "restricted")?.disabled).toBe(true)

  button(host, "Core").click()
  expect(names(host)).toEqual(["/figures"])
  button(host, "Personal").click()
  expect(names(host)).toEqual(["/my-notes"])
  button(host, "Library").click()
  expect(names(host)).not.toContain("/figures")
  expect(names(host)).not.toContain("/my-notes")
  expect(host.querySelectorAll(".skills-workspace__shelf")).toHaveLength(2)

  button(host, "All").click()
  // Bulk selection stays inside one shelf and never re-enables a denied skill.
  const activate = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
    (element) => element.textContent?.trim() === "Activate all",
  )!
  activate.click()
  await settle()
  expect(calls).toEqual([{ names: ["chemistry"], enabled: true }])
  expect(config.disabled).toEqual([])
})

test("search is one flat list with the subject beside each library skill", async () => {
  const { host, calls } = fixture("http://skills-test:4102")
  await settle()
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  search.value = "bio"
  search.dispatchEvent(new Event("input", { bubbles: true }))
  // The subject matches too, so the whole Biology shelf answers "bio".
  expect(names(host)).toEqual(["/biology", "/chemistry"])
  expect(host.querySelector(".skills-workspace__row")?.textContent).toContain("Biology")
  expect(host.querySelector(".skills-workspace__shelf")).toBeNull()
  toggleOf(host, "biology")!.click()
  await settle()
  expect(calls).toEqual([{ names: ["biology"], enabled: false }])
  search.value = ""
  search.dispatchEvent(new Event("input", { bubbles: true }))
  expect(names(host)).toEqual(["/figures", "/my-notes"])
})

test("failed selection rolls back the visible optimistic result", async () => {
  const { host, service } = fixture("http://skills-test:4103")
  await settle()
  service.select = async () => {
    throw new Error("Offline")
  }
  toggleOf(host, "figures")!.click()
  await settle()
  expect(host.textContent).toContain("4 active")
  expect(host.textContent).toContain("Selection could not be saved")
})

test("server catalog overrides stale global state and cannot activate project-local off skills", async () => {
  const { host, calls } = fixture("http://skills-test:4104", [], true)
  await settle()
  expect(host.textContent).toContain("3 active")
  button(host, "Off").click()
  expect(host.textContent).toContain("Off in this project")
  expect(host.textContent).toContain("Blocked by policy")
  expect(toggleOf(host, "chemistry")?.disabled).toBe(true)
  expect(calls).toEqual([])
})

test("personal skills can be edited and deleted; sources list every root and the shadowed names", async () => {
  const { host, writes, removed, added } = fixture("http://skills-test:4105")
  await settle()
  expect(host.querySelector('[aria-label="Edit figures"]')).toBeNull()
  host.querySelector<HTMLButtonElement>('[aria-label="Edit my-notes"]')!.click()
  await settle()
  const editor = host.querySelector<HTMLTextAreaElement>("textarea")!
  expect(editor.value).toContain("Body of my-notes.")
  editor.value = editor.value.replace("Body of my-notes.", "Revised body.")
  editor.dispatchEvent(new Event("input", { bubbles: true }))
  button(host, "Save skill").click()
  await settle()
  expect(writes).toEqual([{ name: "my-notes", content: expect.stringContaining("Revised body.") }])

  const confirmed = globalThis.confirm
  globalThis.confirm = () => true
  try {
    host.querySelector<HTMLButtonElement>('[aria-label="Delete my-notes"]')!.click()
    await settle()
  } finally {
    globalThis.confirm = confirmed
  }
  expect(removed).toEqual(["my-notes"])

  const sources = button(host, "Sources")
  expect(sources.textContent).toContain("3 folders · 1 duplicate")
  expect(sources.getAttribute("aria-expanded")).toBe("false")
  expect(host.textContent).not.toContain("/data/team-skills")
  sources.click()
  expect(sources.getAttribute("aria-expanded")).toBe("true")
  expect(host.textContent).toContain("Registered")
  expect(host.textContent).toContain("3 skills · 1 skipped")
  expect(host.querySelector('[aria-label="Remove /data/team-skills"]')).not.toBeNull()
  expect(host.querySelector('[aria-label="Remove /app/skills"]')).toBeNull()
  expect(host.textContent).not.toContain("/skills/biology/biology/SKILL.md")
  button(host, "Duplicate skills").click()
  const duplicates = host.querySelector('ul[aria-label="Duplicate skills"]')!
  expect(duplicates.textContent).toContain("/biology")
  expect(duplicates.textContent).toContain("Used/skills/biology/biology/SKILL.md")
  expect(duplicates.textContent).toContain("Skipped/data/team-skills/biology/SKILL.md")
  sources.click()
  expect(host.textContent).not.toContain("/data/team-skills")

  // The Add menu is a portal exercised by the browser suite; the folder form
  // itself is reached there too.
  expect(added).toEqual([])
})

test("skill previews keep prose, skip metadata and avoid broken words in long instructions", () => {
  expect(subject.blurb({ summary: "  **Plot**   results. More steps.", description: "Full text." })).toBe(
    "Plot results",
  )
  expect(
    subject.blurb({ summary: "tags: [ml]", description: "### Build [models](https://example.org) with `R`." }),
  ).toBe("Build models with R")
  expect(subject.blurb({ description: "---\nname: charts\ntags: [ml]\n---\nDraw a chart." })).toBe("Draw a chart")
  expect(subject.blurb({ description: "description: |\n  Review\n  results." })).toBe("Review results")
  expect(subject.blurb({ description: '{"generated":true}' })).toBe("")
  expect(subject.blurb({ description: "x".repeat(10_000) })).toBe("")
  expect(subject.blurb({ description: "Read a source " + "carefully ".repeat(500) })).toMatch(
    /^Read a source( carefully)+…$/,
  )
})

test("full imported descriptions and commands are disclosed on demand and searchable", async () => {
  const description = "Read the **data**. " + "Additional details. ".repeat(100) + "Trace provenance."
  const { host, calls } = fixture("http://skills-test:4107", [], false, undefined, [
    { name: "data-qa", origin: "installed", location: "/skills/data-qa/SKILL.md", action: "allow", description },
  ])
  await settle()
  const row = rows(host)[0]!
  const details = button(host, "Data QA")
  expect(details.textContent).toContain("Read the data")
  expect(row.textContent).not.toContain("Trace provenance")
  expect(row.querySelector("code")?.closest("[hidden]")).toBeTruthy()
  expect(row.querySelector('[aria-label="Edit data-qa"]')).toBeNull()
  details.click()
  expect(details.getAttribute("aria-expanded")).toBe("true")
  expect(row.querySelector("code")?.closest("[hidden]")).toBeNull()
  expect(row.querySelector("code")?.textContent).toBe("/data-qa")
  expect(row.textContent).toContain("Installed")
  expect(row.textContent).toContain(description)
  row.querySelector<HTMLButtonElement>('[aria-label="Pin data-qa"]')!.click()
  expect(details.isConnected).toBe(true)
  expect(details.getAttribute("aria-expanded")).toBe("true")
  expect(row.querySelector('[aria-label="Unpin data-qa"]')).not.toBeNull()
  details.click()
  expect(row.textContent).not.toContain("Trace provenance")
  expect(calls).toHaveLength(0)
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  for (const query of ["provenance", "data QA", "/data-qa"]) {
    search.value = query
    search.dispatchEvent(new Event("input", { bubbles: true }))
    expect(names(host)).toEqual(["/data-qa"])
  }
})

test("the bundled purpose is searchable without overriding a same-named local skill", async () => {
  const { host } = fixture("http://skills-test:4109", [], false, undefined, [
    { name: "figures", category: "core", location: "/skills/core/figures/SKILL.md", action: "allow" },
    {
      name: "citations",
      origin: "project",
      category: "core",
      location: "/team/citations/SKILL.md",
      summary: "Review our lab bibliography.",
      action: "allow",
    },
  ])
  await settle()
  expect(button(host, "Citations").textContent).toContain("Review our lab bibliography")
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  search.value = "uncertainty"
  search.dispatchEvent(new Event("input", { bubbles: true }))
  expect(names(host)).toEqual(["/figures"])
  button(host, "Figures").click()
  expect(rows(host)[0]?.textContent).toContain("figures research workflow. More detail follows.")
})

test("large sections expand independently and regular views and search include the entire catalog", async () => {
  const catalog = Array.from({ length: 20 }, (_, index) => ({
    name: `workflow-${index}`,
    category: index < 10 ? "core" : "writing",
    origin: index < 10 ? ("default" as const) : ("user" as const),
    location: `/skills/workflow-${index}/SKILL.md`,
    action: "allow" as const,
  }))
  const { host } = fixture("http://skills-test:4108", [], false, undefined, catalog)
  await settle()
  expect(rows(host)).toHaveLength(12)
  const more = host.querySelector<HTMLButtonElement>('[aria-label="Show all 10 core skills"]')!
  more.click()
  expect(names(host)).toContain("/workflow-9")
  expect(names(host)).not.toContain("/workflow-19")
  more.click()
  expect(names(host)).not.toContain("/workflow-9")
  button(host, "Core").click()
  expect(rows(host)).toHaveLength(10)
  button(host, "Personal").click()
  expect(names(host)).toContain("/workflow-19")
  button(host, "All").click()
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  search.value = "workflow"
  search.dispatchEvent(new Event("input", { bubbles: true }))
  expect(rows(host)).toHaveLength(20)
})

test("skill labels keep acronym casing instead of sentence-casing it", async () => {
  const { host } = fixture("http://skills-test:4106", [], false, undefined, [
    { name: "MCP", category: "core", location: "/skills/core/MCP/SKILL.md", action: "allow" as const },
    { name: "API", category: "core", location: "/skills/core/API/SKILL.md", action: "allow" as const },
    // The lowercase acronym prefix the label already promotes.
    { name: "llm-judge", category: "core", location: "/skills/core/llm-judge/SKILL.md", action: "allow" as const },
  ])
  await settle()
  const labels = () =>
    rows(host)
      .map((row) => row.querySelector(".skills-workspace__identity strong")?.textContent)
      .sort()
  expect(labels()).toEqual(["API", "LLM judge", "MCP"])
})

test("a selection beyond the initial page keeps the other search results open", async () => {
  const catalog = Array.from({ length: 121 }, (_, index) => ({
    name: `workflow-${String(index).padStart(3, "0")}`,
    category: "writing",
    location: `/skills/workflow-${index}/SKILL.md`,
    action: "allow" as const,
  }))
  const { host } = fixture("http://skills-test:4110", [], false, undefined, catalog)
  await settle()
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
  search.value = "workflow"
  search.dispatchEvent(new Event("input", { bubbles: true }))
  expect(names(host)).not.toContain("/workflow-120")
  button(host, "Show more skills").click()
  toggleOf(host, "workflow-120")!.click()
  await settle()
  expect(toggleOf(host, "workflow-120")?.checked).toBe(false)
})

test("a dirty personal skill survives remount and stays with its server and project", async () => {
  const open = (server: string, project: string) => fixture(server, [], false, undefined, fixtures, project)
  const original = open("http://editor-a", "study")
  await settle()
  original.host.querySelector<HTMLButtonElement>('[aria-label="Edit my-notes"]')!.click()
  await settle()
  const textarea = original.host.querySelector("textarea")!
  textarea.value = "Unpublished draft"
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  original.unmount()
  const otherProject = open("http://editor-a", "another-study")
  const otherServer = open("http://editor-b", "study")
  const restored = open("http://editor-a", "study")
  await settle()
  expect(otherProject.host.querySelector("textarea")).toBeNull()
  expect(otherServer.host.querySelector("textarea")).toBeNull()
  const editor = restored.host.querySelector("textarea")!
  expect(editor.value).toBe("Unpublished draft")
  editor.focus()
  editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  await settle()
  expect(document.activeElement).toBe(button(restored.host, "Keep editing"))
  button(restored.host, "Keep editing").click()
  await settle()
  expect(document.activeElement).toBe(editor)
  button(restored.host, "Cancel").click()
  button(restored.host, "Discard changes").click()
  await settle()
  expect(restored.host.querySelector("textarea")).toBeNull()
  expect(document.activeElement).toBe(restored.host.querySelector('[aria-label="Edit my-notes"]'))
  expect(restored.writes).toHaveLength(0)
  const reopened = open("http://editor-a", "study")
  await settle()
  expect(reopened.host.querySelector("textarea")).toBeNull()
})
