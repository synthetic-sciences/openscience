import { createSignal } from "solid-js"
import { useDialog } from "@synsci/ui/context/dialog"
import { showToast } from "@synsci/ui/toast"
import { FolderPicker } from "@/atlas/FolderPicker"
import { useGlobalSDK } from "@/context/global-sdk"
import { useGlobalSync } from "@/context/global-sync"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { localPathPlatform } from "@/utils/local-path"
import { NativeDirectoryPickerUnavailable } from "@/utils/native-picker"
import type { Project } from "@synsci/sdk/v2/client"
import { DialogCreateProject, type ProjectCreateInput } from "./dialog-create-project"
import { projectCreateBody } from "./project-import"

export function useCreateProjectDialog(
  created: (project: Project, importConversations: boolean, example: boolean) => void,
  options?: { inSettings: boolean },
) {
  const sdk = useGlobalSDK()
  const sync = useGlobalSync()
  const platform = usePlatform()
  const server = useServer()
  const dialog = useDialog()
  const [draft, setDraft] = createSignal({ name: "", sources: [] as string[] })
  async function createProject(input: ProjectCreateInput) {
    const { data: project } = await sdk.client.global.project.create(projectCreateBody(input))
    if (!project) throw new Error("The server did not return the created project.")
    sync.project.remember(project)
    setDraft({ name: "", sources: [] })
    created(project, input.importConversations === true, !!input.example)
  }

  const mergeSources = (result: string | string[] | null) => {
    const paths = Array.isArray(result) ? result : result ? [result] : []
    if (paths.length === 0) return
    setDraft((current) => ({
      ...current,
      sources: [...new Set([...current.sources, ...paths])].slice(0, 10),
    }))
  }

  async function chooseProjectSources() {
    if (platform.openDirectoryPickerDialog && server.isLocal()) {
      const result = await platform
        .openDirectoryPickerDialog({ title: "Add source folders", multiple: true, serverUrl: sdk.url })
        .catch((error) => {
          if (!(error instanceof NativeDirectoryPickerUnavailable)) {
            showToast({
              title: "The system folder picker could not open",
              description: error instanceof Error ? error.message : String(error),
            })
          }
          return undefined
        })
      if (result !== undefined) {
        mergeSources(result)
        return
      }
    }

    dialog.show(() => <FolderPicker multiple title="Add source folder" onSelect={mergeSources} />, { stack: true })
  }

  function createDialog() {
    return (
      <DialogCreateProject
        allowExample={server.isLocal() && !options?.inSettings}
        allowConversationImport={!options?.inSettings}
        name={draft().name}
        sources={draft().sources}
        // The system folder dialog opens on the server's machine, so only a local server has one to name.
        os={platform.openDirectoryPickerDialog && server.isLocal() ? localPathPlatform(sync.data.path.home) : undefined}
        onDraft={(name) => setDraft((current) => ({ ...current, name }))}
        onChooseSources={() => void chooseProjectSources()}
        onRemoveSource={(path) =>
          setDraft((current) => ({ ...current, sources: current.sources.filter((source) => source !== path) }))
        }
        onCreate={createProject}
      />
    )
  }

  return () => {
    setDraft({ name: "", sources: [] })
    dialog.show(createDialog, { stack: options?.inSettings })
  }
}
