import { createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { DriveSource } from "@synsci/util/drive-source"
import type { ProjectRequest } from "@/utils/openscience-fetch"
import { DialogDriveSource, driveResponse } from "../dialog-drive-source"
import { Section } from "./_shared"

export function DriveSources(props: { request: ProjectRequest; projectID: string }) {
  const dialog = useDialog()
  const [ref, setRef] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [sources, { refetch }] = createResource(
    () => props.projectID,
    async () => DriveSource.array().parse(await (await driveResponse(props.request, "/project/current/drive")).json()),
  )
  const change = async (path: string, init: RequestInit) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await driveResponse(props.request, "/project/current/drive" + path, init)
      if (!path) setRef("")
      await refetch()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the Drive source.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section
      title="Google Drive"
      description="Select a shared file for this project. OpenScience checks Drive access each time it reads the file."
    >
      <form
        class="flex flex-wrap gap-2 items-end"
        onSubmit={(event) => {
          event.preventDefault()
          void change("", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref: ref().trim() }),
          })
        }}
      >
        <label class="flex flex-col gap-1 flex-1">
          <span>Drive file URL or ID</span>
          <input class="workspace-folder-input" required value={ref()} onInput={(e) => setRef(e.currentTarget.value)} />
        </label>
        <Button type="submit" disabled={busy() || !ref().trim()}>
          Connect file
        </Button>
      </form>
      <Show when={error() || sources.error}>
        <p role="alert">{error() || "Could not list the selected Drive files."}</p>
      </Show>
      <Show when={!sources.error}>
        <ul>
          <For each={sources()}>
            {(source) => (
              <li class="flex flex-wrap items-center justify-between gap-2 py-2">
                <div class="min-w-0">
                  <strong>{source.title}</strong>
                  <p>Drive version {source.version} · Read only in OpenScience</p>
                </div>
                <div class="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    onClick={() =>
                      dialog.show(
                        () => (
                          <DialogDriveSource
                            selection={source.selection}
                            version={source.version}
                            request={props.request}
                          />
                        ),
                        { stack: true },
                      )
                    }
                  >
                    Open
                  </Button>
                  <Button
                    type="button"
                    disabled={busy()}
                    onClick={() => void change("/" + source.selection + "/refresh", { method: "POST" })}
                  >
                    Refresh
                  </Button>
                  <Button
                    type="button"
                    disabled={busy()}
                    onClick={() => void change("/" + source.selection, { method: "DELETE" })}
                  >
                    Disconnect
                  </Button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Section>
  )
}
