import { createResource, createSignal, onCleanup, Show } from "solid-js"
import { Dialog } from "@synsci/ui/dialog"
import type { TableView } from "@synsci/util/table-view"
import type { useSDK } from "@/context/sdk"
import { readFile } from "@/atlas/file-viewer"
import { projectContains } from "@/utils/project-file"
import { TABLE_PREVIEW_LIMIT } from "./table"
import { DataTableView } from "./DataTableView"

export function TableViewDialog(props: {
  view: TableView
  session: () => string | undefined
  sdk: ReturnType<typeof useSDK>
}) {
  const [reload, setReload] = createSignal(0)
  const refresh = () => setReload((n) => n + 1)
  const result = createResource(
    () => ({ session: props.session(), project: props.sdk.scope, reload: reload() }),
    async ({ session, project }) => {
      if (project !== props.view.project) return { error: "This attachment belongs to a different project." }
      if (props.view.previewLimit !== TABLE_PREVIEW_LIMIT)
        return { error: "This client uses a different table preview limit." }
      if (!session || session === "new") return { error: "Open this attachment from its task." }
      if (props.view.access !== "session" && !projectContains(props.sdk.directory, props.view.file)) {
        return { error: "The source file is outside this project." }
      }
      const result = await readFile(async () => {
        const response = await props.sdk.client.file.read({
          path: props.view.file,
          sessionID: props.view.access === "project" ? undefined : session,
          ...(props.view.access === "projectPreview" ? { projectPreview: "true" as const } : {}),
        })
        return response.data ?? {}
      })
      if (result.denied) return { error: "This task no longer has permission to read the source file." }
      if (!result.data) return { error: result.error?.message ?? "The source file could not be read." }
      if (result.data.revision !== props.view.revision) {
        return {
          error: `The source file changed. This view requires revision ${props.view.revision.slice(0, 12)}. The current revision is ${result.data.revision?.slice(0, 12) ?? "unavailable"}.`,
        }
      }
      if (result.data.truncated || result.data.encoding === "base64")
        return { error: "The complete table is unavailable." }
      return { text: result.data.content ?? "" }
    },
  )[0]
  onCleanup(
    props.sdk.event.on("session.filesystem.changed", (event) => {
      if (event.properties.grant.scope === "project" || event.properties.sessionID === props.session()) refresh()
    }),
  )
  onCleanup(
    props.sdk.event.on("file.watcher.updated", (event) => {
      if (event.properties.file === props.view.file) refresh()
    }),
  )
  return (
    <Dialog title="Attached table view" size="large" description={props.view.file}>
      <div class="data-table-attachment">
        <Show when={!result.loading} fallback={<p role="status">Opening table…</p>}>
          <Show when={result()?.text !== undefined} fallback={<p role="alert">{result()?.error}</p>}>
            <DataTableView
              text={result()?.text ?? ""}
              format={props.view.format}
              name={props.view.file}
              initial={props.view}
            />
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
