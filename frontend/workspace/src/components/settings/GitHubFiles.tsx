import { createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { GitHubFile } from "@synsci/util/github-source"
import type { ProjectRequest } from "@/utils/openscience-fetch"
import { DialogGitHubFile, githubFileRequest } from "../dialog-github-file"
import { Section } from "./_shared"
export function GitHubFiles(props: { projectID: string; request: ProjectRequest }) {
  const dialog = useDialog()
  let form: HTMLDetailsElement | undefined
  const [repository, setRepository] = createSignal(""),
    [ref, setRef] = createSignal("main"),
    [path, setPath] = createSignal(""),
    [access, setAccess] = createSignal("public"),
    [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("")
  const [files, { refetch }] = createResource(
    () => props.projectID,
    async () => GitHubFile.array().parse(await githubFileRequest(props.request, "")),
  )
  const mutate = async (endpoint: string, init: RequestInit) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await githubFileRequest(props.request, endpoint, init)
      if (!endpoint) {
        setPath("")
        if (form) form.open = false
      }
      await refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : "The source could not be updated.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section
      title="GitHub code files"
      description="Connect an individual source file and track the branch or commit you choose."
    >
      <details ref={form}>
        <summary class="cursor-pointer py-1 text-text-strong">Add a GitHub file</summary>
        <form
          class="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void mutate("", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ repository: repository(), ref: ref(), path: path(), access: access() }),
            })
          }}
        >
          <div class="flex flex-wrap gap-2">
            <label class="flex min-w-0 flex-1 flex-col">
              Repository
              <input
                class="workspace-folder-input"
                placeholder="owner/repository"
                required
                value={repository()}
                onInput={(e) => setRepository(e.currentTarget.value)}
              />
            </label>
            <label class="flex min-w-0 flex-1 flex-col">
              Branch or commit
              <input
                class="workspace-folder-input"
                required
                value={ref()}
                onInput={(e) => setRef(e.currentTarget.value)}
              />
            </label>
          </div>
          <label class="flex flex-col">
            File path
            <input
              class="workspace-folder-input"
              placeholder="src/analysis.py"
              required
              value={path()}
              onInput={(e) => setPath(e.currentTarget.value)}
            />
          </label>
          <div class="flex flex-wrap items-end gap-2">
            <label class="flex flex-col">
              GitHub access
              <select value={access()} onChange={(e) => setAccess(e.currentTarget.value)}>
                <option value="public">Public access</option>
                <option value="installation">Configured GitHub App · read only</option>
              </select>
            </label>
            <Button type="submit" disabled={busy() || !repository().trim() || !ref().trim() || !path().trim()}>
              Connect GitHub file
            </Button>
          </div>
        </form>
      </details>
      <Show when={error() || files.error}>
        <p role="alert">{error() || "Could not load the selected GitHub files."}</p>
      </Show>
      <Show when={!files.error}>
        <ul>
          <For each={files()}>
            {(item) => (
              <li class="flex flex-wrap items-center justify-between gap-2 py-2">
                <div class="min-w-0">
                  <strong>{item.path}</strong>
                  <p>
                    {item.repository} · {item.ref} · {item.commit.slice(0, 12)}
                  </p>
                  <p>
                    {item.visibility} · {item.identity?.bot ?? "Public access"} · Read only
                  </p>
                </div>
                <div class="flex flex-wrap gap-2">
                  <Button
                    onClick={() =>
                      dialog.show(
                        () => (
                          <DialogGitHubFile selection={item.selection} commit={item.commit} request={props.request} />
                        ),
                        { stack: true },
                      )
                    }
                  >
                    Open file
                  </Button>
                  <Button
                    disabled={busy()}
                    onClick={() => void mutate("/" + item.selection + "/refresh", { method: "POST" })}
                  >
                    Refresh file
                  </Button>
                  <Button disabled={busy()} onClick={() => void mutate("/" + item.selection, { method: "DELETE" })}>
                    Disconnect file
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
