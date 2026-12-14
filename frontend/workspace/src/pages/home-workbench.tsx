import { createComputed, For, Match, Show, Switch, on, onCleanup, onMount, type JSX } from "solid-js"
import { projectColor, projectInk } from "@/atlas/project-color"
import { createStore } from "solid-js/store"
import { DateTime } from "luxon"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { AtomLoader } from "@synsci/ui/atom-loader"
import { AppHeader } from "@/atlas/AppHeader"
import {
  IconArchive,
  IconChevronRight,
  IconFolder,
  IconMoreH,
  IconPin,
  IconPinFilled,
  IconPlus,
  IconSearch,
  IconSettings,
  IconX,
} from "@/atlas/shared/Icon"
import { Wordmark } from "@/atlas/Wordmark"
import { projectName, type LauncherState, type PreparedProject } from "./home-projects"
import { preloadSession } from "./session-loader"
import "./home-workbench.css"

export type HomeProject = PreparedProject & {
  sessions?: number
  working?: boolean
}

function ProjectActions(props: {
  project: HomeProject
  onPin: (project: HomeProject) => void
  onArchive: (project: HomeProject) => void
}) {
  let archive = false
  return (
    <DropdownMenu placement="bottom-end" gutter={4}>
      <DropdownMenu.Trigger
        class="science-home__project-action"
        aria-label={`Project actions for ${projectName(props.project)}`}
        title="Project actions"
      >
        <IconMoreH size={18} strokeWidth={1.5} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          class="science-home__project-menu"
          onCloseAutoFocus={() => {
            if (!archive) return
            archive = false
            // Let the menu return focus to its button before the confirmation takes it.
            queueMicrotask(() => props.onArchive(props.project))
          }}
        >
          <DropdownMenu.Item onSelect={() => props.onPin(props.project)}>
            <Show when={props.project.pinned} fallback={<IconPin size={16} strokeWidth={1.5} />}>
              <IconPinFilled size={16} />
            </Show>
            <DropdownMenu.ItemLabel>{props.project.pinned ? "Unpin project" : "Pin project"}</DropdownMenu.ItemLabel>
          </DropdownMenu.Item>
          <DropdownMenu.Item
            onSelect={() => {
              archive = true
            }}
          >
            <IconArchive size={16} strokeWidth={1.5} />
            <DropdownMenu.ItemLabel>Archive project…</DropdownMenu.ItemLabel>
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}

// Live counts, names and badges arrive as fresh objects. Key by project ID
// so the focused button survives those updates and reads the current record.
function ProjectRows(props: { items: HomeProject[]; children: (project: () => HomeProject) => JSX.Element }) {
  return (
    <For each={props.items.map((project) => project.id)}>
      {(_, index) => props.children(() => props.items[index()])}
    </For>
  )
}

export function ProjectsWorkbench(props: {
  state: LauncherState
  projects: HomeProject[]
  archivedProjects: HomeProject[]
  totalProjects: number
  query: string
  refreshing?: boolean
  shortcutsBlocked?: boolean
  accessory?: JSX.Element
  notice?: JSX.Element
  serverName: string
  serverStatus: "checking" | "healthy" | "error"
  onQuery: (query: string) => void
  onOpen: (project: HomeProject) => void
  onPin: (project: HomeProject) => void
  onArchive: (project: HomeProject) => void
  onRestore: (project: HomeProject) => void | Promise<void>
  onCreate: () => void
  onRetry: () => void
  onSettings: () => void
  onServer: () => void
}): JSX.Element {
  const recent = () => props.state === "recent"
  const [clock, setClock] = createStore({ now: Date.now() })
  let input: HTMLInputElement | undefined
  let list: HTMLUListElement | undefined
  let archived: HTMLUListElement | undefined
  let view: HTMLDivElement | undefined

  // Moving a row and closing a dialog can both drop focus on the page body.
  // Never override a newer focus choice, another dialog or a route change.
  const restore = (origin: HTMLElement) => {
    queueMicrotask(() => {
      if (!view?.isConnected || props.shortcutsBlocked || document.activeElement !== document.body) return
      if (view.contains(origin)) origin.focus()
      else input?.focus()
    })
  }

  createComputed(
    on(
      [() => props.projects, () => props.archivedProjects],
      () => {
        const button = document.activeElement
        if (button instanceof HTMLButtonElement && (list?.contains(button) || archived?.contains(button)))
          restore(button)
      },
      { defer: true },
    ),
  )

  createComputed(
    on(
      () => props.shortcutsBlocked,
      (blocked, _, origin?: HTMLElement) => {
        if (!blocked) {
          if (origin) restore(origin)
          return
        }
        const active = document.activeElement
        return active instanceof HTMLElement && view?.contains(active) ? active : origin
      },
      { defer: true },
    ),
  )

  onMount(() => {
    const search = (event: KeyboardEvent) => {
      if (!recent() || !input || props.shortcutsBlocked || event.defaultPrevented || event.isComposing) return
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest("input, textarea, select, [role=dialog], [role=menu]"))
      )
        return
      event.preventDefault()
      input.focus()
      input.select()
    }
    window.addEventListener("keydown", search)
    const refresh = () => setClock("now", Date.now())
    const interval = setInterval(refresh, 60_000)
    document.addEventListener("visibilitychange", refresh)
    onCleanup(() => {
      clearInterval(interval)
      window.removeEventListener("keydown", search)
      document.removeEventListener("visibilitychange", refresh)
    })
  })
  const clearSearch = () => {
    props.onQuery("")
    input?.focus()
  }

  const countLabel = () => {
    const total = props.totalProjects
    const noun = total === 1 ? "project" : "projects"
    if (props.query.trim()) return `${props.projects.length} of ${total} ${noun}`
    return `${total} ${noun}`
  }

  const activityLabel = (project: HomeProject) => {
    const relative =
      DateTime.fromMillis(project.updatedAt).toRelative({ base: DateTime.fromMillis(clock.now) }) ?? "recently"
    const label = (project.time.activity ?? 0) > project.time.created ? "Active" : "Created"
    return `${label} ${Math.abs(clock.now - project.updatedAt) < 60_000 ? "just now" : relative}`
  }

  return (
    <div ref={view} class="science-home__view">
      <AppHeader class="science-home__bar">
        <Wordmark size="sm" />
        <span class="science-home__spacer" />

        <div class="science-home__bar-actions">
          {props.accessory}
          <button
            class="science-home__server"
            type="button"
            aria-label={props.serverName}
            title={`Server · ${props.serverName}`}
            onClick={props.onServer}
          >
            <span class="science-home__server-dot" data-status={props.serverStatus} aria-hidden="true" />
            <span>{props.serverName}</span>
          </button>
          <span class="science-home__bar-divider" aria-hidden="true" />
          <button class="science-home__icon" type="button" aria-label="Settings" onClick={props.onSettings}>
            <IconSettings size={16} strokeWidth={1.5} />
          </button>
        </div>
      </AppHeader>

      {props.notice}

      <main class="atlas-scroll science-home__main">
        <div class="science-home__content">
          <header class="science-home__heading">
            <div class="science-home__heading-copy">
              <div class="science-home__title">
                <h1 id="science-home-projects-title">Projects</h1>
                <Show when={recent() && props.refreshing}>
                  <span class="science-home__refreshing" role="status">
                    Syncing…
                  </span>
                </Show>
              </div>
              <Show when={props.state === "loading"}>
                <p>
                  {props.serverStatus === "checking" ? "Connecting to" : "Connected to"} {props.serverName}
                </p>
              </Show>
            </div>
            <div class="science-home__heading-actions">
              <button
                class="science-home__button science-home__button--primary"
                type="button"
                aria-label="New project"
                onClick={props.onCreate}
              >
                <IconPlus size={16} strokeWidth={1.5} />
                New project
              </button>
            </div>
          </header>

          <Show when={recent()}>
            <div class="science-home__toolbar" aria-label="Project controls">
              <label class="science-home__search" for="science-home-project-search">
                <IconSearch size={16} strokeWidth={1.5} />
                <input
                  ref={input}
                  id="science-home-project-search"
                  type="search"
                  aria-label="Search projects"
                  aria-controls="science-home-project-list"
                  value={props.query}
                  placeholder="Search projects"
                  title="Search by name, folder, or ID"
                  aria-keyshortcuts="/"
                  onInput={(event) => props.onQuery(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
                    if (event.key === "Escape") clearSearch()
                    else if (event.key === "ArrowDown")
                      list?.querySelector<HTMLButtonElement>("[data-project]")?.focus()
                    else if (event.key === "Enter" && props.query.trim() && props.projects[0])
                      props.onOpen(props.projects[0])
                    else return
                    event.preventDefault()
                  }}
                />
                <Show when={props.query} fallback={<kbd aria-hidden="true">/</kbd>}>
                  <button type="button" aria-label="Clear search" onClick={clearSearch}>
                    <IconX size={12} strokeWidth={1.5} />
                  </button>
                </Show>
              </label>
              <span class="science-home__results-summary sr-only" role="status" aria-live="polite">
                {countLabel()}
              </span>
            </div>
          </Show>

          <Switch>
            <Match when={props.state === "loading"}>
              <section class="science-home__state science-home__state--loading" role="status" aria-live="polite">
                <AtomLoader size={144} caption="Loading projects" />
              </section>
            </Match>

            <Match when={props.state === "error"}>
              <section class="science-home__state science-home__state--error" role="alert">
                <div>
                  <strong>Can’t reach this server</strong>
                  <span>Check your connection or choose another server.</span>
                </div>
                <button class="science-home__button" type="button" onClick={props.onRetry}>
                  Try again
                </button>
              </section>
            </Match>

            <Match when={props.state === "empty"}>
              <section class="science-home__state science-home__state--empty">
                <div>
                  <strong>Create your first project</strong>
                  <span>Start blank or add existing folders.</span>
                </div>
                <button class="science-home__button" type="button" onClick={props.onCreate}>
                  New project
                </button>
              </section>
            </Match>

            <Match when={props.state === "recent"}>
              <Show
                when={props.projects.length > 0}
                fallback={
                  <Show
                    when={props.query.trim()}
                    fallback={
                      <section
                        id="science-home-project-list"
                        class="science-home__state science-home__state--empty"
                        aria-live="polite"
                      >
                        <div>
                          <strong>No active projects</strong>
                          <span>Restore a project below or create one.</span>
                        </div>
                      </section>
                    }
                  >
                    <section
                      id="science-home-project-list"
                      class="science-home__state science-home__state--empty"
                      aria-live="polite"
                    >
                      <div>
                        <strong>No matching projects</strong>
                        <span>Try another name, folder, or project ID.</span>
                      </div>
                      <button class="science-home__button" type="button" onClick={clearSearch}>
                        Clear search
                      </button>
                    </section>
                  </Show>
                }
              >
                <ul
                  ref={list}
                  id="science-home-project-list"
                  class="science-home__projects"
                  aria-labelledby="science-home-projects-title"
                >
                  <ProjectRows items={props.projects}>
                    {(project) => (
                      <li class="science-home__project-row" data-pinned={project().pinned ? "true" : undefined}>
                        <button
                          class="science-home__project"
                          type="button"
                          data-project={project().id}
                          title={`Open ${projectName(project())}`}
                          onKeyDown={(event) => {
                            if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
                              return
                            const row = event.currentTarget.parentElement
                            if (event.key === "Escape" || (event.key === "ArrowUp" && !row?.previousElementSibling))
                              input?.focus()
                            else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                              const next =
                                event.key === "ArrowUp" ? row?.previousElementSibling : row?.nextElementSibling
                              next?.querySelector<HTMLButtonElement>("[data-project]")?.focus()
                            } else return
                            event.preventDefault()
                          }}
                          onPointerEnter={preloadSession}
                          onFocus={preloadSession}
                          onClick={() => props.onOpen(project())}
                        >
                          <span
                            class="science-home__project-icon"
                            aria-hidden="true"
                            style={{ color: projectInk(projectColor(project())) }}
                          >
                            <IconFolder size={20} strokeWidth={1.5} />
                          </span>
                          <span class="science-home__project-copy">
                            <span class="science-home__project-name">
                              <strong>{projectName(project())}</strong>
                              <Show when={project().pinned}>
                                <span class="science-home__pinned" aria-label="Pinned" role="img">
                                  <IconPinFilled size={13} />
                                </span>
                              </Show>
                            </span>
                            <span class="science-home__project-meta">
                              <Show when={project().sessions !== undefined}>
                                <span class="science-home__sessions">
                                  {project().sessions} {project().sessions === 1 ? "session" : "sessions"}
                                </span>
                                <span class="science-home__meta-separator" aria-hidden="true">
                                  ·
                                </span>
                              </Show>
                              <Show
                                when={project().working}
                                fallback={
                                  <time
                                    datetime={DateTime.fromMillis(project().updatedAt).toISO() ?? undefined}
                                    title={DateTime.fromMillis(project().updatedAt).toLocaleString(
                                      DateTime.DATETIME_MED,
                                    )}
                                  >
                                    {activityLabel(project())}
                                  </time>
                                }
                              >
                                <span class="science-home__working">Working now</span>
                              </Show>
                            </span>
                          </span>
                        </button>
                        <div class="science-home__project-actions">
                          <ProjectActions project={project()} onPin={props.onPin} onArchive={props.onArchive} />
                        </div>
                      </li>
                    )}
                  </ProjectRows>
                </ul>
              </Show>
              <Show when={props.archivedProjects.length > 0}>
                <details class="science-home__archived">
                  <summary>
                    <IconArchive size={14} strokeWidth={1.5} />
                    <span>Archived</span>
                    <span class="science-home__archived-count">{props.archivedProjects.length}</span>
                    <IconChevronRight class="science-home__archived-chevron" size={12} strokeWidth={1.5} />
                  </summary>
                  <ul ref={archived} aria-label="Archived projects">
                    <ProjectRows items={props.archivedProjects}>
                      {(project) => (
                        <li>
                          <span>{projectName(project())}</span>
                          <button
                            type="button"
                            aria-label={`Restore ${projectName(project())}`}
                            onClick={async (event) => {
                              const button = event.currentTarget
                              await props.onRestore(project())
                              if (!button.isConnected) restore(button)
                            }}
                          >
                            Restore
                          </button>
                        </li>
                      )}
                    </ProjectRows>
                  </ul>
                </details>
              </Show>
            </Match>
          </Switch>
        </div>
      </main>
    </div>
  )
}
