// Skills — the catalog of playbooks agents load on demand, in the tiers the
// agent itself uses: the Core toolkit first, the user's own skills, then the
// library by subject with each shelf folded until it is wanted. Data,
// selection, authoring and sources all go through the real APIs.
import {
  For,
  Show,
  Switch as Branch,
  Match,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js"
import { Switch } from "@synsci/ui/switch"
import { createStore } from "solid-js/store"
import { AtomLoader } from "@synsci/ui/atom-loader"
import { Icon } from "@synsci/ui/icon"
import { showToast } from "@synsci/ui/toast"
import { useGlobalSDK } from "@/context/global-sdk"
import { steady } from "@/components/settings/_shared"
import { usePlatform } from "@/context/platform"
import { useGlobalSync } from "@/context/global-sync"
import { createOpenScienceClient, type Config } from "@synsci/sdk/v2/client"
import { installFromGit, removeSkillFolder } from "./skills-settings"
import {
  setSkillPinned,
  skillCatalogSnapshot,
  skillAction,
  skillPreferences,
  visibleSkills,
  SKILL_PREFERENCES_EVENT,
} from "./skill-permissions"
import "./skills-page.css"
import { SearchInput, AddMenu, EmptyState, FormField, FormButton } from "@/components/settings/_shared"
import { skillIconFor } from "./skill-icon"
import {
  compareCore,
  coreSkill,
  selectedSkills,
  skillCatalogKey,
  skillSelection,
  skillSource,
  type SkillSource,
  type SkillView,
} from "./skill-selection"

export { skillIconFor } from "./skill-icon"

export interface Skill {
  name: string
  description?: string
  summary?: string
  location: string
  origin?: SkillSource
  category?: string
  tags?: string[]
  entry?: boolean
  permission_action?: "allow" | "ask" | "deny"
  recommended?: boolean
  enabled?: boolean
  disabled_by?: "server" | "project"
  catalog_status?: string
}

export interface SkillRoot {
  path: string
  kind: "bundled" | "project" | "user" | "installed" | "config" | "runtime"
  skills: number
  shadowed: number
}

export interface SkillRoots {
  roots: SkillRoot[]
  shadowed: Array<{ name: string; location: string; by: string }>
}

const memorySkillCache = new Map<string, Skill[]>()
const skillCatalogRequests = new Map<string, Promise<Skill[]>>()
const FLAT_ROWS = 120
const PREVIEW_ROWS = 6

function cachedSkills(key: string) {
  if (memorySkillCache.has(key)) return memorySkillCache.get(key)!
  try {
    if (typeof sessionStorage === "undefined") return []
    const parsed = JSON.parse(sessionStorage.getItem(key) ?? "null") as { skills?: Skill[] } | null
    if (!Array.isArray(parsed?.skills)) return []
    memorySkillCache.set(key, parsed.skills)
    return parsed.skills
  } catch {
    return []
  }
}

function rememberSkills(key: string, skills: Skill[]) {
  memorySkillCache.set(key, skills)
  try {
    if (typeof sessionStorage === "undefined") return
    sessionStorage.setItem(key, JSON.stringify({ skills }))
  } catch {
    // The in-memory cache still makes later Settings visits immediate.
  }
}

function loadSkillCatalog(key: string, load: () => Promise<Skill[]>) {
  const pending = skillCatalogRequests.get(key)
  if (pending) return pending
  const request = load()
    .then((skills) => {
      if (skillCatalogRequests.get(key) === request) rememberSkills(key, skills)
      return skills
    })
    .finally(() => {
      if (skillCatalogRequests.get(key) === request) skillCatalogRequests.delete(key)
    })
  skillCatalogRequests.set(key, request)
  return request
}

type Scratch = { kind: "scratch"; name: string; description: string; body: string }
type Form =
  | { kind: "list" }
  | Scratch
  | { kind: "github" }
  | { kind: "folder" }
  | { kind: "edit"; name: string; content?: string }

function dirty(form: Form) {
  if (form.kind === "scratch") return !!(form.name || form.description || form.body)
  return form.kind === "edit" && form.content !== undefined
}

// Keep only pending edits when a heavy Skills panel is evicted. Drafts belong
// to this tab and the original server and project.
const drafts = new Map<string, ReturnType<typeof createEditor>>()
function createEditor(scope: string) {
  const [form, update] = createSignal<Form>({ kind: "list" })
  const [saving, setSaving] = createSignal(false)
  const editor = {
    form,
    saving,
    setSaving,
    setForm(next: Form) {
      if (dirty(next)) drafts.set(scope, editor)
      else if (drafts.get(scope) === editor) drafts.delete(scope)
      update(next)
      if (drafts.size) window.addEventListener("beforeunload", protectDrafts)
      else window.removeEventListener("beforeunload", protectDrafts)
    },
  }
  return editor
}
function protectDrafts(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ""
}

export function displayLabel(value: string) {
  const words = value.replace(/[-_]+/g, " ").trim()
  if (!words) return value
  return (words[0]!.toUpperCase() + words.slice(1)).replace(
    /\b(ml|llm|ai|cli|api|mcp|pdf|pptx|xlsx|docx|rl|qa|gpu|sql|hud)\b/gi,
    (m) => m.toUpperCase(),
  )
}

const SOURCE_LABEL: Record<SkillSource, string> = {
  default: "Built-in",
  installed: "Installed",
  user: "Personal",
  project: "Project",
}

const ROOT_LABEL: Record<SkillRoot["kind"], string> = {
  bundled: "Bundled",
  project: "Project",
  user: "Personal",
  installed: "Installed",
  config: "Configured",
  runtime: "Registered",
}

// The bundled summaries are routing instructions for the agent. Give the
// settings list a short purpose, without changing the text the agent gets.
const CORE_PURPOSE = new Map([
  ["research-lookup", "Answer a focused question with links to sources"],
  ["literature-review", "Find and compare papers on a research question"],
  ["brainstorming", "Identify research gaps and shortlist promising ideas"],
  ["hypotheses", "Turn an idea into predictions and design a test"],
  ["reproduce", "Repeat an experiment and compare the results"],
  ["autoresearch", "Run a series of experiments to improve a chosen metric"],
  ["compute", "Compare costs and run jobs locally or on a remote machine"],
  ["delegation", "Assign independent tasks to specialist agents"],
  ["figures", "Plot data with uncertainty for papers and reports"],
  ["schematics", "Draw diagrams of methods, workflows and systems"],
  ["paper-writing", "Draft or revise manuscripts, reports and theses"],
  ["ml-paper-writing", "Prepare a machine learning paper for a conference"],
  ["citations", "Verify references and format a bibliography"],
  ["peer-review", "Review methods, evidence and conclusions"],
  ["sources", "Check claims against the passages that support them"],
  ["acceptance-checks", "Turn requirements into tests and run them"],
  ["analysis-report", "Document data, methods, results and limitations"],
  ["execution-hygiene", "Save progress and make long computations reproducible"],
  ["generate-image", "Create or edit illustrations and graphical abstracts"],
  ["scientific-visualization", "Check figures for accessibility and journal requirements"],
  ["statistical-conventions", "Choose statistical tests and report uncertainty"],
  ["submitted-code", "Check that submitted code runs in a clean environment"],
  ["visual-engine", "Build interactive charts, simulations and models"],
  ["web-browsing", "Work with websites in the Browser pane"],
])

function corePurpose(skill: Skill) {
  if (coreSkill(skill) && skillSource(skill) === "default") return CORE_PURPOSE.get(skill.name)
}

// Imported descriptions can contain markdown, YAML and long agent instructions.
// Keep the original text for search and disclosure, and bound preview work.
function preview(value?: string) {
  const text = value
    ?.trim()
    .slice(0, 512)
    .replace(/^---\s*\n[\s\S]*?\n---(?:\s|$)/, "")
    .replace(/^```[\s\S]*?(?:\n```|$)/, "")
    .replace(/^(?:---|(?:name|metadata|tags|version|allowed-tools|license|triggers?)\s*:).*$/gim, "")
    .replace(/^\s*(?:(?:description|summary):\s*)?[>|+-]?\s*(?:#{1,6}\s+)?/i, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+|\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!text || /^(?:[\[{]|https?:\/\/|data:)/i.test(text)) return ""
  const first = text.split(/(?<=[.!?])\s+|;\s+/, 1)[0]!.replace(/[.!]$/, "")
  if (first.length <= 84) return first
  const end = first.lastIndexOf(" ", 83)
  return end < 1 ? "" : first.slice(0, end).replace(/[,.:\s]+$/, "") + "…"
}

export function blurb(skill: Pick<Skill, "summary" | "description">) {
  return preview(skill.summary) || preview(skill.description)
}

export type SkillsPageServices = {
  server: string
  /** The folder of the open project. Without one, only the person's own config can keep a folder. */
  project?: string
  load: () => Promise<Skill[]>
  disabled: () => readonly string[]
  permission: () => unknown
  select: (names: string[], enabled: boolean) => Promise<readonly string[]>
  create: (name: string, content: string) => Promise<unknown>
  read: (name: string) => Promise<string>
  remove: (name: string) => Promise<unknown>
  install: (url: string) => Promise<{ installed: unknown[]; rejected: unknown[] }>
  roots: () => Promise<SkillRoots>
  addRoot: (path: string, persist?: "global" | "project") => Promise<SkillRoot>
  removeRoot: (path: string, saved: boolean) => Promise<unknown>
  watch?: (refresh: () => void) => () => void
}

export default function SkillsPage(props: {
  embedded?: boolean
  scope?: string
  project?: { directory: string; projectID?: string }
  services?: SkillsPageServices
}): JSX.Element {
  const service =
    props.services ??
    (() => {
      const sdk = useGlobalSDK()
      const platform = usePlatform()
      const sync = useGlobalSync()
      const project = props.project
      // Skills belong to a project. A request without one reaches the folder
      // where the server started, not the project that is open.
      const client = project
        ? createOpenScienceClient({
            baseUrl: sdk.url,
            fetch: platform.fetch,
            directory: project.directory,
            projectID: project.projectID,
            throwOnError: true,
          })
        : sdk.client
      type SelectionConfig = Config & { skills?: { paths?: string[]; disabled?: string[] } }
      return {
        server: sdk.url,
        project: project?.directory,
        load: async () => (await client.app.skills()).data ?? [],
        disabled: () => (sync.data.config as SelectionConfig).skills?.disabled ?? [],
        permission: () => sync.data.config.permission,
        select: async (names: string[], enabled: boolean) => {
          // Re-read before a queued edit so selections made elsewhere survive.
          const current = (await sdk.client.global.config.get()).data as SelectionConfig
          const disabled = skillSelection(current.skills?.disabled ?? [], names, enabled)
          const saved = (await sync.updateConfig({ skills: { disabled } } as SelectionConfig)).data as
            SelectionConfig | undefined
          if (
            !saved?.skills?.disabled ||
            JSON.stringify([...saved.skills.disabled].sort()) !== JSON.stringify([...disabled].sort())
          ) {
            throw new Error("This server did not confirm the selection. Update the OpenScience server and try again.")
          }
          sync.set("config", "skills", { ...sync.data.config.skills, disabled } as SelectionConfig["skills"])
          return disabled
        },
        create: (name: string, content: string) => client.app.skill.write({ name, content }),
        read: async (name: string) => {
          const result = await client.app.skill.content({ name })
          if (!result.data) throw new Error("This skill could not be read.")
          return result.data.content
        },
        remove: (name: string) => client.app.skill.delete({ name }),
        install: (url: string) => installFromGit(platform.fetch ?? fetch, sdk.url, url, project?.directory),
        roots: async () => {
          const result = await client.settings.skills.roots()
          if (!result.data) throw new Error("Skill sources could not be read.")
          return result.data
        },
        addRoot: async (path: string, persist?: "global" | "project") => {
          const result = await client.settings.skills.addRoot({ path, persist })
          if (!result.data) {
            const error = result.error as { error?: string } | undefined
            throw new Error(error?.error ?? "This folder could not be added.")
          }
          return result.data
        },
        removeRoot: (path: string, saved: boolean) => removeSkillFolder(client, path, saved, !!project),
        watch: (refresh: () => void) =>
          sdk.event.listen((event) => {
            if (event.details?.type === "skill.updated") refresh()
          }),
      } satisfies SkillsPageServices
    })()

  const cacheKey = skillCatalogKey(service.server, service.project)
  const initialSkills = cachedSkills(cacheKey)
  const [skills, skillsCtl] = steady(
    createResource(() => loadSkillCatalog(cacheKey, service.load), { initialValue: initialSkills }),
  )
  const [roots, rootsCtl] = steady(createResource(() => service.roots().catch(() => undefined)))
  const refresh = () => {
    skillCatalogRequests.delete(cacheKey)
    void skillsCtl.refetch()
    void rootsCtl.refetch()
  }
  if (service.watch) onCleanup(service.watch(refresh))

  const [search, setSearch] = createSignal("")
  const scope = JSON.stringify([service.server, props.scope])
  const { form, setForm, saving, setSaving } = drafts.get(scope) ?? createEditor(scope)
  const [discard, setDiscard] = createSignal(false)
  let container: HTMLDivElement | undefined
  let priorFocus: HTMLElement | undefined
  function leave() {
    const current = form()
    setDiscard(false)
    if (current.kind === "edit" && preferences.view === "all" && !query()) {
      // A restored draft may belong to a row beyond the initial preview.
      if (personal().findIndex((skill) => skill.name === current.name) >= PREVIEW_ROWS) setExpanded("personal", true)
      if (core().findIndex((skill) => skill.name === current.name) >= PREVIEW_ROWS) setExpanded("core", true)
    }
    setForm({ kind: "list" })
    const label = current.kind === "edit" ? `Edit ${current.name}` : "Add skill"
    queueMicrotask(() =>
      Array.from(container?.querySelectorAll<HTMLButtonElement>("button[aria-label]") ?? [])
        .find((button) => button.getAttribute("aria-label") === label)
        ?.focus(),
    )
  }
  function cancel() {
    if (saving()) return
    if (!dirty(form())) return leave()
    priorFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    setDiscard(true)
    queueMicrotask(() => container?.querySelector<HTMLButtonElement>("[data-keep-editing]")?.focus())
  }
  function keep() {
    setDiscard(false)
    queueMicrotask(() => priorFocus?.isConnected && priorFocus.focus())
  }
  onMount(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || form().kind === "list") return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (discard()) keep()
      else cancel()
    }
    container?.addEventListener("keydown", escape, true)
    onCleanup(() => container?.removeEventListener("keydown", escape, true))
  })
  const [busy, setBusy] = createSignal(false)
  const [flatRows, setFlatRows] = createSignal(FLAT_ROWS)
  const [expanded, setExpanded] = createStore({ core: false, personal: false })
  const [details, setDetails] = createSignal<string>()
  const [sourcesOpen, setSourcesOpen] = createSignal(false)
  const [duplicatesOpen, setDuplicatesOpen] = createSignal(false)
  const [openShelves, setOpenShelves] = createSignal<ReadonlySet<string>>(new Set())
  const storage = (() => {
    try {
      return globalThis.localStorage
    } catch {
      return undefined
    }
  })()
  const [preferences, setPreferences] = createStore({
    view: "all" as SkillView,
    feedback: "",
    changes: {} as Record<string, { enabled: boolean; version: number }>,
  })
  const initialPreferences = skillPreferences(storage)
  const [pinned, setPinned] = createSignal(initialPreferences.pinned)
  const [permissionPending, setPermissionPending] = createSignal<Record<string, number>>({})
  const permissionVersions = new Map<string, number>()
  let permissionWrites = Promise.resolve()
  let fileInput: HTMLInputElement | undefined

  // Keep row identities stable across pin and permission changes.
  const all = createMemo(() => visibleSkills(skills() ?? initialSkills, []))
  // Selection never changes permission or re-enables a security-blocked skill.
  const catalog = createMemo(() =>
    skillCatalogSnapshot(
      all().map((skill) => ({
        ...skill,
        enabled:
          skill.disabled_by === "project"
            ? false
            : (preferences.changes[skill.name]?.enabled ?? skill.enabled ?? !service.disabled().includes(skill.name)),
        permission_action: skill.permission_action ?? skillAction(service.permission(), skill.name),
      })),
    ),
  )
  const activeNames = createMemo(() => new Set(catalog().allowed.map((skill) => skill.name)))
  const enabled = (name: string) => activeNames().has(name)
  // When most active skills ask first, that is the permission mode, said
  // once in the summary; rows only mark the exceptions.
  const asksEverywhere = createMemo(() => {
    const allowed = catalog().allowed
    if (!allowed.length) return false
    const asking = allowed.filter((skill) => catalog().action(skill.name) === "ask").length
    return asking * 2 > allowed.length
  })

  function markPermissionPending(name: string, delta: number) {
    setPermissionPending((current) => {
      const next = { ...current }
      const count = (next[name] ?? 0) + delta
      if (count > 0) next[name] = count
      else delete next[name]
      return next
    })
  }

  function toggle(names: string[], next: boolean) {
    if (!names.length) return
    const versions = names.map((name) => {
      const version = (permissionVersions.get(name) ?? 0) + 1
      permissionVersions.set(name, version)
      setPreferences("changes", name, { enabled: next, version })
      markPermissionPending(name, 1)
      return [name, version] as const
    })
    setPreferences("feedback", "Saving selection…")

    const persist = async () => {
      try {
        await service.select(names, next)
        const changed = new Set(names)
        skillsCtl.mutate((current) =>
          (current ?? []).map((skill) =>
            changed.has(skill.name) && skill.disabled_by !== "project"
              ? { ...skill, enabled: next, disabled_by: next ? undefined : "server" }
              : skill,
          ),
        )
        setPreferences(
          "feedback",
          `${names.length === 1 ? "Skill" : `${names.length} skills`} ${next ? "activated" : "turned off"}.`,
        )
      } catch (error) {
        setPreferences("feedback", "Selection could not be saved. Your previous settings are unchanged.")
        showToast({ variant: "error", title: "Could not save skill selection", description: message(error) })
      } finally {
        for (const [name, version] of versions) {
          if (permissionVersions.get(name) === version) setPreferences("changes", name, undefined!)
          markPermissionPending(name, -1)
        }
      }
    }
    permissionWrites = permissionWrites.then(persist, persist)
  }

  const enabledCount = createMemo(() => catalog().allowed.length)
  const pinnedNames = createMemo(() => new Set(pinned()))
  const query = createMemo(() => search().trim().toLowerCase())

  const matches = (skill: Skill) => {
    const q = query()
    if (!q) return true
    return [
      `/${skill.name}`,
      displayLabel(skill.name),
      corePurpose(skill) ?? "",
      skill.description ?? "",
      skill.summary ?? "",
      skill.category ?? "",
      ...(skill.tags ?? []),
    ].some((value) => value.toLowerCase().includes(q))
  }
  const filtered = createMemo(() =>
    selectedSkills(all(), { view: preferences.view, active: activeNames() })
      .filter(matches)
      .sort((a, b) => {
        const core = Number(coreSkill(b)) - Number(coreSkill(a))
        return core || (coreSkill(a) ? compareCore(a, b) : a.name.localeCompare(b.name))
      }),
  )

  // Sections carry the empty-search browse; a search or the Off view is a
  // flat list so every match is in view at once.
  const flat = createMemo(() => !!query() || preferences.view === "off")
  const core = createMemo(() => filtered().filter(coreSkill))
  const personal = createMemo(() => filtered().filter((skill) => !coreSkill(skill) && skillSource(skill) !== "default"))
  const shelves = createMemo(() => {
    const by = new Map<string, Skill[]>()
    for (const skill of filtered()) {
      if (coreSkill(skill) || skillSource(skill) !== "default") continue
      const category = skill.category ?? "other"
      if (!by.has(category)) by.set(category, [])
      by.get(category)!.push(skill)
    }
    return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  })
  const counts = createMemo(() => ({
    core: all().filter(coreSkill).length,
    library: all().filter((skill) => !coreSkill(skill) && skillSource(skill) === "default").length,
    personal: all().filter((skill) => skillSource(skill) !== "default").length,
    off: all().length - enabledCount(),
  }))
  const visibleFlat = createMemo(() => filtered().slice(0, flatRows()))

  const shelfOpen = (category: string) => openShelves().has(category)
  const toggleShelf = (category: string) =>
    setOpenShelves((current) => {
      const next = new Set(current)
      if (next.has(category)) next.delete(category)
      else next.add(category)
      return next
    })

  createEffect(() => {
    query()
    preferences.view
    setFlatRows(FLAT_ROWS)
    const body = container?.querySelector(".skills-workspace__body")
    if (body) body.scrollTop = 0
  })

  onMount(() => {
    const updatePreferences = () => setPinned(skillPreferences(storage).pinned)
    globalThis.addEventListener(SKILL_PREFERENCES_EVENT, updatePreferences)
    onCleanup(() => globalThis.removeEventListener(SKILL_PREFERENCES_EVENT, updatePreferences))
  })

  const row = (skill: Skill, subject?: boolean) => (
    <SkillRow
      skill={skill}
      expanded={details() === skill.name}
      onExpand={() => setDetails((current) => (current === skill.name ? undefined : skill.name))}
      on={enabled(skill.name)}
      pinned={pinnedNames().has(skill.name)}
      saving={Boolean(permissionPending()[skill.name])}
      action={catalog().action(skill.name)}
      quietAsk={asksEverywhere()}
      disabled={skills.loading || !!skills.error}
      subject={subject && !coreSkill(skill) && skill.category ? displayLabel(skill.category) : undefined}
      onToggle={(value) => toggle([skill.name], value)}
      onPin={(value) => {
        setSkillPinned(skill.name, value, storage)
        setPinned(skillPreferences(storage).pinned)
      }}
      onEdit={skillSource(skill) === "user" ? () => setForm({ kind: "edit", name: skill.name }) : undefined}
      onDelete={skillSource(skill) === "user" ? () => void removeSkill(skill.name) : undefined}
    />
  )

  const group = (id: "core" | "personal", items: () => Skill[]) => {
    const compact = () => preferences.view === "all" && items().length > PREVIEW_ROWS
    const rows = createMemo(() => (compact() && !expanded[id] ? items().slice(0, PREVIEW_ROWS) : items()))
    return (
      <Show when={items().length > 0}>
        <section class="skills-workspace__group" aria-labelledby={`skills-group-${id}`}>
          <div class="skills-workspace__group-heading">
            <h3 id={`skills-group-${id}`}>{displayLabel(id)}</h3>
            <Show when={compact()}>
              <button
                type="button"
                class="skills-workspace__expand-group"
                aria-expanded={expanded[id]}
                aria-label={expanded[id] ? `Show fewer ${id} skills` : `Show all ${items().length} ${id} skills`}
                onClick={() => setExpanded(id, !expanded[id])}
              >
                {expanded[id] ? "Show fewer" : `Show all ${items().length}`}
                <Icon name="chevron-down" size="small" classList={{ "rotate-180": expanded[id] }} />
              </button>
            </Show>
          </div>
          <ul class="skills-workspace__rows">
            <For each={rows()}>{(skill) => row(skill)}</For>
          </ul>
        </section>
      </Show>
    )
  }

  const activatable = (items: Skill[]) =>
    items
      .filter(
        (skill) =>
          !enabled(skill.name) &&
          skill.disabled_by !== "project" &&
          catalog().action(skill.name) !== "deny" &&
          skill.catalog_status !== "blocked",
      )
      .map((skill) => skill.name)
  const deactivatable = (items: Skill[]) => items.filter((skill) => enabled(skill.name)).map((skill) => skill.name)

  return (
    <div
      ref={container}
      class="skills-workspace"
      data-dialog-escape-scope={form().kind !== "list" ? "true" : undefined}
      data-layout={props.embedded ? "settings" : "workspace"}
    >
      <div class="skills-workspace__header">
        <div class="skills-workspace__heading">
          <div class="skills-workspace__heading-copy">
            <Show when={!props.embedded}>
              <h1>Skills</h1>
            </Show>
            <p>Choose which skills the agent can use. Pin favorites to the / menu.</p>
          </div>
          <div class="skills-workspace__summary" aria-live="polite">
            <span>{enabledCount()} active</span>
            <span aria-hidden="true">·</span>
            <span>{all().length} in library</span>
            <Show when={asksEverywhere()}>
              <span aria-hidden="true">·</span>
              <span title="The agent asks before loading any skill. Change this under Permissions.">Ask first</span>
            </Show>
          </div>
        </div>

        <Show when={form().kind === "list"}>
          <div class="skills-workspace__toolbar">
            <div class="skills-workspace__views" role="group" aria-label="Skill library views">
              <For
                each={
                  [
                    { id: "all", label: "All", count: all().length },
                    { id: "core", label: "Core", count: counts().core },
                    { id: "library", label: "Library", count: counts().library },
                    { id: "personal", label: "Personal", count: counts().personal },
                    { id: "off", label: "Off", count: counts().off },
                  ] as const
                }
              >
                {(tab) => (
                  <button
                    type="button"
                    aria-pressed={preferences.view === tab.id}
                    onClick={() => setPreferences("view", tab.id)}
                  >
                    {tab.label}
                    <span>{tab.count}</span>
                  </button>
                )}
              </For>
            </div>
            <div class="settings-toolbar skills-workspace__toolbar-controls">
              <SearchInput value={search()} onInput={setSearch} placeholder="Search skills" ariaLabel="Search skills" />
              <AddMenu
                label="Add skill"
                items={[
                  {
                    icon: "pencil-line",
                    label: "Write from scratch",
                    description: "Author a new SKILL.md in the editor",
                    onSelect: () => setForm({ kind: "scratch", name: "", description: "", body: "" }),
                  },
                  {
                    icon: "cloud-upload",
                    label: "Upload a skill",
                    description: "Import a SKILL.md file from disk",
                    onSelect: () => fileInput?.click(),
                  },
                  {
                    icon: "folder",
                    label: "Add a local folder",
                    description: "Register a directory of skills, no restart",
                    onSelect: () => setForm({ kind: "folder" }),
                  },
                  {
                    icon: "github",
                    label: "Import from GitHub",
                    description: "Install from a public git repo URL",
                    onSelect: () => setForm({ kind: "github" }),
                  },
                ]}
              />
            </div>
            <Show when={preferences.feedback}>
              <p class="skills-workspace__feedback" role="status">
                {preferences.feedback}
              </p>
            </Show>
          </div>
        </Show>
      </div>

      <input
        ref={fileInput}
        type="file"
        accept=".md,text/markdown"
        class="hidden"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (file) void uploadSkill(file)
        }}
      />

      <div data-settings-scroll={props.embedded ? "" : undefined} class="atlas-scroll skills-workspace__body">
        <div class="skills-workspace__content">
          <Show when={discard()}>
            <div class="settings-card" role="alertdialog" aria-label="Discard unsaved skill changes?">
              <strong>Discard unsaved skill changes?</strong>
              <div class="skills-workspace__form-actions">
                <button type="button" class="settings-control" data-keep-editing onClick={keep}>
                  Keep editing
                </button>
                <FormButton label="Discard changes" variant="ghost" onClick={leave} />
              </div>
            </div>
          </Show>
          <Branch>
            <Match when={form().kind === "scratch"}>
              <ScratchForm
                inactive={discard()}
                draft={form() as Scratch}
                onInput={setForm}
                busy={saving()}
                onCancel={cancel}
                onCreate={async (name, description, body) => {
                  await save(name, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, "created")
                }}
              />
            </Match>
            <Match when={form().kind === "edit" ? (form() as { name: string }).name : undefined}>
              {(name) => (
                <EditForm
                  name={name()}
                  busy={saving()}
                  inactive={discard()}
                  load={() => service.read(name())}
                  draft={(form() as Extract<Form, { kind: "edit" }>).content}
                  onInput={(content) => setForm({ kind: "edit", name: name(), content })}
                  onCancel={cancel}
                  onSave={(content) => save(name(), content, "saved")}
                />
              )}
            </Match>
            <Match when={form().kind === "github"}>
              <GithubForm
                busy={busy()}
                onCancel={() => setForm({ kind: "list" })}
                onInstall={async (url) => {
                  setBusy(true)
                  try {
                    const res = await service.install(url)
                    refresh()
                    const n = res.installed.length
                    const r = res.rejected.length
                    showToast({
                      variant: n > 0 ? "success" : "error",
                      title: n > 0 ? `Installed ${n} skill${n === 1 ? "" : "s"}` : "No skills installed",
                      description: r > 0 ? `${r} rejected by security review` : undefined,
                    })
                    if (n > 0) setForm({ kind: "list" })
                  } catch (err) {
                    showToast({ variant: "error", title: "Install failed", description: message(err) })
                  } finally {
                    setBusy(false)
                  }
                }}
              />
            </Match>
            <Match when={form().kind === "folder"}>
              <FolderForm
                busy={busy()}
                project={!!service.project}
                onCancel={() => setForm({ kind: "list" })}
                onAdd={async (path, persist) => {
                  setBusy(true)
                  try {
                    const root = await service.addRoot(path, persist)
                    refresh()
                    showToast({
                      variant: "success",
                      title: `Added ${root.skills} skill${root.skills === 1 ? "" : "s"} from ${shortPath(root.path)}`,
                    })
                    setForm({ kind: "list" })
                  } catch (err) {
                    showToast({ variant: "error", title: "Could not add folder", description: message(err) })
                  } finally {
                    setBusy(false)
                  }
                }}
              />
            </Match>
            <Match when={form().kind === "list"}>
              <Show when={skills.error && all().length > 0}>
                <div class="skills-workspace__catalog-warning" role="alert">
                  <span>The saved catalog is shown. Reconnect before changing active skills.</span>
                  <button type="button" onClick={refresh}>
                    Retry
                  </button>
                </div>
              </Show>
              <Show
                when={!skills.loading || all().length > 0}
                fallback={
                  <div class="skills-workspace__loading" role="status" aria-live="polite">
                    <AtomLoader size={144} caption="Loading skills" />
                  </div>
                }
              >
                <Show
                  when={!skills.error || all().length > 0}
                  fallback={
                    <CatalogState
                      icon="alert-circle"
                      title="Skills could not be loaded"
                      hint={message(skills.error)}
                      action="Try again"
                      onAction={refresh}
                    />
                  }
                >
                  <Show
                    when={filtered().length > 0}
                    fallback={
                      <Show
                        when={!!query() || preferences.view !== "all"}
                        fallback={
                          <EmptyState
                            icon="brain"
                            title="No skills yet"
                            hint="Write one from scratch, upload a SKILL.md, add a local folder, or import from GitHub."
                          />
                        }
                      >
                        <CatalogState
                          icon="magnifying-glass"
                          title="No matching skills"
                          hint="Try another search or view."
                          action="Clear search"
                          onAction={() => {
                            setSearch("")
                            setPreferences("view", "all")
                          }}
                        />
                      </Show>
                    }
                  >
                    <Show
                      when={!flat()}
                      fallback={
                        <section class="skills-workspace__group" aria-label="Matching skills">
                          <ul class="skills-workspace__rows">
                            <For each={visibleFlat()}>{(skill) => row(skill, true)}</For>
                          </ul>
                          <Show when={flatRows() < filtered().length}>
                            <button
                              type="button"
                              class="skills-workspace__more"
                              onClick={() => setFlatRows((current) => current + FLAT_ROWS)}
                            >
                              Show more skills
                            </button>
                          </Show>
                        </section>
                      }
                    >
                      <div class="skills-workspace__list">
                        {group("core", core)}
                        {group("personal", personal)}

                        <Show when={shelves().length > 0}>
                          <section class="skills-workspace__group" aria-labelledby="skills-group-library">
                            <div class="skills-workspace__group-heading">
                              <h3 id="skills-group-library">Library</h3>
                            </div>
                            <div class="skills-workspace__shelves">
                              <For each={shelves()}>
                                {([category, items]) => {
                                  const on = () => items.filter((skill) => enabled(skill.name)).length
                                  return (
                                    <section
                                      class="skills-workspace__shelf"
                                      data-open={shelfOpen(category) ? "true" : "false"}
                                      aria-label={displayLabel(category)}
                                    >
                                      <div class="skills-workspace__shelf-head">
                                        <button
                                          type="button"
                                          class="skills-workspace__shelf-toggle"
                                          aria-expanded={shelfOpen(category)}
                                          onClick={() => toggleShelf(category)}
                                        >
                                          <Icon name="chevron-right" size="small" />
                                          <span class="skills-workspace__skill-icon" aria-hidden="true">
                                            <Icon name={skillIconFor({ name: category, category })} size="small" />
                                          </span>
                                          <strong>{displayLabel(category)}</strong>
                                          <span>
                                            {items.length} skill{items.length === 1 ? "" : "s"}
                                            <Show when={on() < items.length}>{` · ${items.length - on()} off`}</Show>
                                          </span>
                                        </button>
                                        <div class="skills-workspace__shelf-actions">
                                          <Show
                                            when={on() < items.length}
                                            fallback={
                                              <button
                                                type="button"
                                                disabled={
                                                  !deactivatable(items).length || skills.loading || !!skills.error
                                                }
                                                onClick={() => toggle(deactivatable(items), false)}
                                              >
                                                Turn off all
                                              </button>
                                            }
                                          >
                                            <button
                                              type="button"
                                              disabled={!activatable(items).length || skills.loading || !!skills.error}
                                              onClick={() => toggle(activatable(items), true)}
                                            >
                                              Activate all
                                            </button>
                                          </Show>
                                        </div>
                                      </div>
                                      <Show when={shelfOpen(category)}>
                                        <ul class="skills-workspace__rows">
                                          <For each={items}>{(skill) => row(skill)}</For>
                                        </ul>
                                      </Show>
                                    </section>
                                  )
                                }}
                              </For>
                            </div>
                          </section>
                        </Show>
                      </div>
                    </Show>
                  </Show>
                </Show>
              </Show>

              <Show when={!flat() && preferences.view === "all" && !!roots()?.roots.length && roots()}>
                {(sources) => (
                  <section
                    class="skills-workspace__group skills-workspace__sources"
                    aria-labelledby="skills-group-sources"
                  >
                    <h3 id="skills-group-sources">
                      <button
                        type="button"
                        class="skills-workspace__shelf-toggle"
                        aria-expanded={sourcesOpen()}
                        onClick={() => setSourcesOpen((open) => !open)}
                      >
                        <Icon name="chevron-right" size="small" />
                        <strong>Sources</strong>
                        <span>
                          {sources().roots.length} folder{sources().roots.length === 1 ? "" : "s"}
                          <Show when={sources().shadowed.length}>
                            {` · ${sources().shadowed.length} duplicate${sources().shadowed.length === 1 ? "" : "s"}`}
                          </Show>
                        </span>
                      </button>
                    </h3>
                    <Show when={sourcesOpen()}>
                      <ul class="skills-workspace__rows">
                        <For each={sources().roots}>
                          {(root) => (
                            <li class="skills-workspace__source" data-kind={root.kind}>
                              <span class="skills-workspace__skill-icon" aria-hidden="true">
                                <Icon name={root.kind === "bundled" ? "archive" : "folder"} size="small" />
                              </span>
                              <div class="skills-workspace__source-copy">
                                <strong>{ROOT_LABEL[root.kind]}</strong>
                                <span>{root.path}</span>
                              </div>
                              <span class="skills-workspace__source-count">
                                {root.skills} skill{root.skills === 1 ? "" : "s"}
                                <Show when={root.shadowed > 0}>{` · ${root.shadowed} skipped`}</Show>
                              </span>
                              <Show when={root.kind === "runtime" || root.kind === "config"}>
                                <button
                                  type="button"
                                  class="skills-workspace__source-remove"
                                  aria-label={`Remove ${root.path}`}
                                  title="Remove this folder from the catalog"
                                  onClick={() => void removeRoot(root)}
                                >
                                  <Icon name="trash" size="small" />
                                </button>
                              </Show>
                            </li>
                          )}
                        </For>
                      </ul>
                      <Show when={sources().shadowed.length > 0}>
                        <button
                          type="button"
                          class="skills-workspace__shelf-toggle"
                          aria-expanded={duplicatesOpen()}
                          onClick={() => setDuplicatesOpen((open) => !open)}
                        >
                          <Icon name="chevron-right" size="small" />
                          <strong>Duplicate skills</strong>
                        </button>
                        <Show when={duplicatesOpen()}>
                          <ul class="skills-workspace__shadowed" aria-label="Duplicate skills">
                            <For each={sources().shadowed}>
                              {(entry) => (
                                <li>
                                  <strong>/{entry.name}</strong>
                                  <dl>
                                    <dt>Used</dt>
                                    <dd>{entry.by}</dd>
                                    <dt>Skipped</dt>
                                    <dd>{entry.location}</dd>
                                  </dl>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </Show>
                    </Show>
                  </section>
                )}
              </Show>
            </Match>
          </Branch>
        </div>
      </div>
    </div>
  )

  async function save(name: string, content: string, verb: "created" | "saved") {
    if (saving()) return
    const submitted = form()
    setSaving(true)
    try {
      await service.create(name, content)
      refresh()
      showToast({ variant: "success", title: `Skill "${name}" ${verb}` })
      if (form() === submitted) leave()
    } catch (err) {
      showToast({ variant: "error", title: `Could not save skill`, description: message(err) })
    } finally {
      setSaving(false)
    }
  }

  async function removeSkill(name: string) {
    if (typeof confirm === "function" && !confirm(`Delete the skill "${name}"? This removes its SKILL.md.`)) return
    try {
      await service.remove(name)
      refresh()
      showToast({ variant: "success", title: `Skill "${name}" deleted` })
    } catch (err) {
      showToast({ variant: "error", title: "Could not delete skill", description: message(err) })
    }
  }

  async function removeRoot(root: SkillRoot) {
    try {
      await service.removeRoot(root.path, root.kind === "config")
      refresh()
      showToast({ variant: "success", title: `Removed ${shortPath(root.path)}` })
    } catch (err) {
      showToast({ variant: "error", title: "Could not remove folder", description: message(err) })
    }
  }

  async function uploadSkill(file: File) {
    setBusy(true)
    try {
      const content = await file.text()
      const name = frontmatterName(content)
      if (!name) {
        throw new Error("The SKILL.md must start with a frontmatter block containing `name:` and `description:`.")
      }
      await service.create(name, content)
      refresh()
      showToast({ variant: "success", title: `Skill "${name}" uploaded` })
    } catch (err) {
      showToast({ variant: "error", title: "Upload failed", description: message(err) })
    } finally {
      setBusy(false)
    }
  }
}

function SkillRow(props: {
  skill: Skill
  expanded: boolean
  onExpand: () => void
  on: boolean
  pinned: boolean
  saving: boolean
  action: "allow" | "ask" | "deny"
  quietAsk?: boolean
  disabled: boolean
  subject?: string
  onToggle: (v: boolean) => void
  onPin: (v: boolean) => void
  onEdit?: () => void
  onDelete?: () => void
}): JSX.Element {
  const source = () => skillSource(props.skill)
  const description = () => props.skill.description?.trim() || props.skill.summary?.trim()
  const purpose = createMemo(() => corePurpose(props.skill) ?? blurb(props.skill))
  const blocked = () => props.skill.catalog_status === "blocked" || props.action === "deny"
  const state = () => {
    if (props.skill.disabled_by === "project") return "Off in this project"
    if (blocked()) return "Blocked by policy"
    if (props.on && props.action === "ask" && (!props.quietAsk || props.expanded)) return "Ask first"
    return undefined
  }
  return (
    <li
      class="skills-workspace__row"
      data-enabled={props.on ? "true" : "false"}
      data-source={source()}
      data-saving={props.saving ? "true" : undefined}
      aria-busy={props.saving ? "true" : undefined}
    >
      <span class="skills-workspace__skill-icon" aria-hidden="true">
        <Icon name={skillIconFor(props.skill)} size="small" />
      </span>
      <button
        type="button"
        class="skills-workspace__identity"
        aria-expanded={props.expanded}
        aria-label={`Details for ${displayLabel(props.skill.name)}`}
        aria-description={purpose() || undefined}
        title={`/${props.skill.name}`}
        onClick={props.onExpand}
      >
        <span class="skills-workspace__title">
          <strong>{displayLabel(props.skill.name)}</strong>
          <Show when={!props.expanded && props.subject}>{(subject) => <small>{subject()}</small>}</Show>
          <Icon name="chevron-right" size="small" />
        </span>
        <Show when={!props.expanded && purpose()}>
          <span class="skills-workspace__details">{purpose()}</span>
        </Show>
      </button>
      <Show when={state()}>
        {(value) => (
          <span
            class="skills-workspace__state"
            data-state={blocked() || props.skill.disabled_by === "project" ? "blocked" : "ask"}
            title={
              props.action === "ask"
                ? "The agent asks before loading this skill."
                : props.action === "deny"
                  ? "Disabled by a permission rule. Selection does not override policy."
                  : undefined
            }
          >
            {value()}
          </span>
        )}
      </Show>
      <div class="skills-workspace__actions">
        <Show when={props.onEdit}>
          <button type="button" aria-label={`Edit ${props.skill.name}`} title="Edit" onClick={props.onEdit}>
            <Icon name="pencil-line" size="small" />
          </button>
        </Show>
        <Show when={props.onDelete}>
          <button type="button" aria-label={`Delete ${props.skill.name}`} title="Delete" onClick={props.onDelete}>
            <Icon name="trash" size="small" />
          </button>
        </Show>
        <button
          type="button"
          class="skills-workspace__pin"
          data-pinned={props.pinned ? "true" : "false"}
          aria-pressed={props.pinned}
          aria-label={`${props.pinned ? "Unpin" : "Pin"} ${props.skill.name}`}
          title={props.pinned ? "Unpin from the / menu" : "Pin near the top of the / menu"}
          onClick={() => props.onPin(!props.pinned)}
        >
          <Icon name={props.pinned ? "pin-filled" : "pin"} size="small" />
        </button>
        <Switch
          data-action="skill-toggle"
          checked={props.on}
          onChange={props.onToggle}
          disabled={props.disabled || blocked() || props.skill.disabled_by === "project"}
          hideLabel
        >
          {props.on ? `Turn off ${props.skill.name}` : `Activate ${props.skill.name}`}
        </Switch>
      </div>
      <div class="skills-workspace__info" hidden={!props.expanded}>
        <div class="skills-workspace__meta">
          <code>/{props.skill.name}</code>
          <span>{SOURCE_LABEL[source()]}</span>
          <Show when={!coreSkill(props.skill) && props.skill.category}>
            {(category) => <span>{displayLabel(category())}</span>}
          </Show>
        </div>
        <Show when={props.expanded && description()}>{(value) => <p>{value()}</p>}</Show>
      </div>
    </li>
  )
}

function FormShell(props: {
  inactive?: boolean
  icon: "pencil-line" | "github" | "folder"
  title: string
  hint: string
  children: JSX.Element
}) {
  return (
    <div class="skills-workspace__form" inert={props.inactive}>
      <div class="skills-workspace__form-heading">
        <div class="skills-workspace__form-icon" aria-hidden="true">
          <Icon name={props.icon} size="small" />
        </div>
        <div>
          <h3>{props.title}</h3>
          <p>{props.hint}</p>
        </div>
      </div>
      <div class="skills-workspace__form-fields">{props.children}</div>
    </div>
  )
}

function ScratchForm(props: {
  inactive: boolean
  draft: Scratch
  onInput: (draft: Scratch) => void
  busy: boolean
  onCancel: () => void
  onCreate: (name: string, description: string, body: string) => void
}): JSX.Element {
  const valid = () =>
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(props.draft.name.trim()) && props.draft.description.trim().length > 0
  return (
    <FormShell
      icon="pencil-line"
      inactive={props.inactive}
      title="Write a new skill"
      hint="A focused playbook the agent loads when it is relevant."
    >
      <FormField
        label="Name"
        value={props.draft.name}
        onInput={(name) => props.onInput({ ...props.draft, name })}
        placeholder="my-skill (letters, digits, - and _)"
      />
      <FormField
        label="Description"
        value={props.draft.description}
        onInput={(description) => props.onInput({ ...props.draft, description })}
        placeholder="When should the agent load this skill?"
      />
      <FormField
        label="Instructions (Markdown)"
        value={props.draft.body}
        onInput={(body) => props.onInput({ ...props.draft, body })}
        multiline
        mono
        placeholder="Step-by-step guidance, code examples, pitfalls…"
      />
      <div class="skills-workspace__form-actions">
        <FormButton
          label={props.busy ? "Creating…" : "Create skill"}
          disabled={props.busy || !valid()}
          onClick={() => props.onCreate(props.draft.name.trim(), props.draft.description.trim(), props.draft.body)}
        />
        <FormButton label="Cancel" variant="ghost" onClick={props.onCancel} disabled={props.busy} />
      </div>
    </FormShell>
  )
}

function EditForm(props: {
  inactive: boolean
  name: string
  busy: boolean
  load: () => Promise<string>
  draft?: string
  onInput: (text: string | undefined) => void
  onCancel: () => void
  onSave: (content: string) => void
}): JSX.Element {
  const [content] = createResource(() => props.load())
  const text = () => props.draft ?? content() ?? ""
  return (
    <FormShell
      inactive={props.inactive}
      icon="pencil-line"
      title={`Edit /${props.name}`}
      hint="The whole SKILL.md, frontmatter included."
    >
      <Show when={!content.loading} fallback={<p class="skills-workspace__form-note">Loading…</p>}>
        <Show when={!content.error} fallback={<p class="skills-workspace__form-note">{message(content.error)}</p>}>
          <FormField
            label="SKILL.md"
            value={text()}
            onInput={(text) => props.onInput(text === content() ? undefined : text)}
            multiline
            mono
          />
        </Show>
      </Show>
      <div class="skills-workspace__form-actions">
        <FormButton
          label={props.busy ? "Saving…" : "Save skill"}
          disabled={props.busy || content.loading || !!content.error || !text().trim()}
          onClick={() => props.onSave(text())}
        />
        <FormButton label="Cancel" variant="ghost" onClick={props.onCancel} disabled={props.busy} />
      </div>
    </FormShell>
  )
}

function GithubForm(props: { busy: boolean; onCancel: () => void; onInstall: (url: string) => void }): JSX.Element {
  const [url, setUrl] = createSignal("")
  return (
    <FormShell icon="github" title="Import from GitHub" hint="Install one or more skills from a public repository.">
      <FormField label="Repository URL" value={url()} onInput={setUrl} placeholder="https://github.com/owner/repo" />
      <p class="skills-workspace__form-note">
        <Icon name="shield" size="small" />
        Skills are fetched, screened by a multi-layer security review, and only installed if they pass.
      </p>
      <div class="skills-workspace__form-actions">
        <FormButton
          label={props.busy ? "Installing…" : "Install"}
          disabled={props.busy || !url().trim()}
          onClick={() => props.onInstall(url().trim())}
        />
        <FormButton label="Cancel" variant="ghost" onClick={props.onCancel} disabled={props.busy} />
      </div>
    </FormShell>
  )
}

function FolderForm(props: {
  busy: boolean
  project: boolean
  onCancel: () => void
  onAdd: (path: string, persist?: "global" | "project") => void
}): JSX.Element {
  const [path, setPath] = createSignal("")
  const [persist, setPersist] = createSignal<"session" | "global" | "project">("global")
  return (
    <FormShell
      icon="folder"
      title="Add a local folder"
      hint="A directory of <name>/SKILL.md folders, nested however you like. Its skills join the catalog at once."
    >
      <FormField
        label="Folder path"
        value={path()}
        onInput={setPath}
        placeholder="/data/team-skills or ~/skills"
        mono
      />
      <Show when={props.project}>
        <label class="skills-workspace__form-choice">
          <span>Keep it</span>
          <select
            aria-label="How long to keep this folder"
            value={persist()}
            onChange={(event) => setPersist(event.currentTarget.value as "session" | "global" | "project")}
          >
            <option value="global">Always (saved to your config)</option>
            <option value="project">For this project (saved to the project config)</option>
            <option value="session">Until the server restarts (this project)</option>
          </select>
        </label>
      </Show>
      <p class="skills-workspace__form-note">
        <Icon name="shield" size="small" />A same-named skill in this folder wins over the bundled and personal copies.
      </p>
      <div class="skills-workspace__form-actions">
        <FormButton
          label={props.busy ? "Adding…" : "Add folder"}
          disabled={props.busy || !path().trim()}
          onClick={() => {
            const scope = persist()
            props.onAdd(path().trim(), scope === "session" ? undefined : scope)
          }}
        />
        <FormButton label="Cancel" variant="ghost" onClick={props.onCancel} disabled={props.busy} />
      </div>
    </FormShell>
  )
}

function CatalogState(props: {
  icon: "alert-circle" | "magnifying-glass"
  title: string
  hint: string
  action?: string
  onAction?: () => void
}): JSX.Element {
  return (
    <div class="skills-workspace__empty" role={props.icon === "alert-circle" ? "alert" : "status"}>
      <div class="settings-empty-state__icon skills-workspace__empty-icon" aria-hidden="true">
        <Icon name={props.icon} size="normal" />
      </div>
      <strong>{props.title}</strong>
      <p>{props.hint}</p>
      <Show when={props.action && props.onAction}>
        <button type="button" class="settings-button" data-variant="ghost" onClick={props.onAction}>
          {props.action}
        </button>
      </Show>
    </div>
  )
}

export function shortPath(value: string) {
  const home = typeof value === "string" && value.match(/^\/(?:Users|home)\/[^/]+/)
  const short = home ? `~${value.slice(home[0].length)}` : value
  return short.length > 60 ? `…${short.slice(-58)}` : short
}

function frontmatterName(content: string): string | undefined {
  const match = content.match(/^---\s*[\r\n]([\s\S]*?)[\r\n]---/)
  if (!match) return undefined
  const line = match[1].split(/\r?\n/).find((l) => /^name\s*:/.test(l))
  return line
    ?.split(":")
    .slice(1)
    .join(":")
    .trim()
    .replace(/^["']|["']$/g, "")
}

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}
