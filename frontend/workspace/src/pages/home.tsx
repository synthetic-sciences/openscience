import { createMemo, createSignal, Show, type JSX } from "solid-js"
import { useNavigate } from "@solidjs/router"
import { useDialog } from "@synsci/ui/context/dialog"
import { showToast } from "@synsci/ui/toast"
import { CommandPalette } from "@/atlas/CommandPalette"
import { DisconnectedPanel } from "@/atlas/DisconnectedPanel"
import { FdaBanner } from "@/atlas/FdaBanner"
import { HelpOverlay } from "@/atlas/HelpOverlay"
import { confirmDialog } from "@/atlas/dialogs"
import { uiStore } from "@/atlas/store/ui"
import { projectPrefs } from "@/atlas/store/projectPrefs"
import { ToastContainer } from "@/atlas/Toast"
import { useGlobalKeys } from "@/atlas/useGlobalKeys"
import { DialogSelectServer } from "@/components/dialog-select-server"
import { importFlagUrl } from "@/components/project-import"
import { useCreateProjectDialog } from "@/components/create-project-dialog"
import { DialogSettings } from "@/components/dialog-settings"
import { settingsApi } from "@/components/settings/api"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { useCommand } from "@/context/command"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { ProjectsWorkbench, type HomeProject } from "./home-workbench"
import {
  filterProjects,
  launcherState,
  prepareArchivedProjects,
  prepareProjects,
  projectName,
  type ProjectRecord,
} from "./home-projects"
import { projectHref } from "@/utils/project-route"

export default function Home(): JSX.Element {
  const sync = useGlobalSync()
  const layout = useLayout()
  const platform = usePlatform()
  const dialog = useDialog()
  const sdk = useGlobalSDK()
  const navigate = useNavigate()
  const server = useServer()
  const commands = useCommand()
  const [query, setQuery] = createSignal("")
  const projects = createMemo(() =>
    prepareProjects(sync.data.project, projectPrefs.hidden(), projectPrefs.favorites()).map((project): HomeProject => {
      const child = sync.child(project.worktree, { bootstrap: false, projectID: project.id })[0]
      return {
        ...project,
        sessions: child.status === "complete" ? child.sessionTotal : undefined,
        working: Object.values(child.session_status).some((status) => status.type !== "idle"),
      }
    }),
  )
  const archivedProjects = createMemo(() => prepareArchivedProjects(sync.data.project))
  const filtered = createMemo(() => filterProjects(projects(), query()))
  const state = createMemo(() =>
    launcherState({
      ready: sync.ready,
      healthy: server.healthy(),
      error: sync.error,
      projectCount: projects().length + archivedProjects().length,
    }),
  )
  const status = createMemo(() => {
    if (server.healthy() === true) return "healthy"
    if (server.healthy() === false) return "error"
    return "checking"
  })

  function openProject(project: ProjectRecord, importConversations = false) {
    projectPrefs.unhide(project.id, project.worktree)
    layout.projects.open(project.worktree)
    server.projects.touch(project.id)
    const href = projectHref(project)
    navigate(importConversations ? importFlagUrl(href) : href)
  }

  function pinProject(project: ProjectRecord) {
    projectPrefs.toggleFavorite(project.id, project.worktree)
  }

  async function archiveProject(project: ProjectRecord) {
    const name = projectName(project)
    const ok = await confirmDialog(dialog, {
      title: `Archive ${name}?`,
      message: "This hides the project from Home until you restore it. Its files and sessions stay on disk.",
      confirmLabel: "Archive",
    })
    if (!ok) return
    try {
      await settingsApi<ProjectRecord>(sdk.url, platform.fetch ?? fetch, `/project/${encodeURIComponent(project.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: true }),
      })
      projectPrefs.hide(project.id, project.worktree)
      layout.projects.close(project.worktree)
      showToast({ variant: "success", title: "Project archived" })
    } catch (error) {
      showToast({
        variant: "error",
        title: "Could not archive project",
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function restoreProject(project: ProjectRecord) {
    try {
      await settingsApi<ProjectRecord>(sdk.url, platform.fetch ?? fetch, `/project/${encodeURIComponent(project.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: false }),
      })
      projectPrefs.unhide(project.id, project.worktree)
      showToast({ variant: "success", title: `${projectName(project)} restored` })
    } catch (error) {
      showToast({
        variant: "error",
        title: "Could not restore project",
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const showCreateProject = useCreateProjectDialog((project, imported, example) => {
    if (example) {
      uiStore.activateScope(project.id, "new")
      uiStore.openFile(project.worktree, "README.md", { scope: "project" })
    }
    openProject(project, imported)
  })

  commands.register(() => [
    {
      id: "project.create",
      title: "Create project",
      description: "Start blank or add existing folders",
      category: "Projects",
      onSelect: showCreateProject,
    },
    {
      id: "settings.open",
      title: "Open settings",
      description: "Configure models, capabilities, runtime, and the app",
      category: "Application",
      onSelect: () => dialog.show(() => <DialogSettings />),
    },
    {
      id: "server.switch",
      title: "Switch server",
      description: "Choose or add an OpenScience server",
      category: "Application",
      onSelect: () => dialog.show(() => <DialogSelectServer />),
    },
  ])

  useGlobalKeys({ onNew: showCreateProject })

  return (
    <div class="atlas-root science-home">
      <ToastContainer />
      <HelpOverlay open={uiStore.helpOpen()} onClose={() => uiStore.setHelpOpen(false)} />
      <CommandPalette open={uiStore.paletteOpen()} onClose={() => uiStore.setPaletteOpen(false)} />

      <ProjectsWorkbench
        state={state()}
        projects={filtered()}
        archivedProjects={archivedProjects()}
        totalProjects={projects().length}
        query={query()}
        refreshing={!sync.ready}
        shortcutsBlocked={!!dialog.active || uiStore.helpOpen() || uiStore.paletteOpen()}
        accessory={<FdaBanner />}
        notice={
          <Show when={state() === "recent"}>
            <DisconnectedPanel />
          </Show>
        }
        serverName={server.name || "Local server"}
        serverStatus={status()}
        onQuery={setQuery}
        onOpen={openProject}
        onPin={pinProject}
        onArchive={(project) => void archiveProject(project)}
        onRestore={(project) => void restoreProject(project)}
        onCreate={showCreateProject}
        onRetry={() => void server.refresh()}
        onSettings={() => dialog.show(() => <DialogSettings />)}
        onServer={() => dialog.show(() => <DialogSelectServer />)}
      />
    </div>
  )
}
