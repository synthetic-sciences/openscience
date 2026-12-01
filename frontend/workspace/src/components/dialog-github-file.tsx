import { createResource, Show } from "solid-js"
import { Dialog } from "@synsci/ui/dialog"
import { GitHubFileContent } from "@synsci/util/github-source"
import type { ProjectRequest } from "@/utils/openscience-fetch"
export async function githubFileRequest(
  request: ProjectRequest,
  path: string,
  init?: RequestInit,
  query?: Record<string, string>,
) {
  const response = await request("/project/current/github-files" + path, init, query)
  const body = await response.json().catch(() => undefined)
  if (!response.ok) throw new Error(body?.message ?? "Could not access the selected GitHub file.")
  return body as unknown
}
export function DialogGitHubFile(props: { request: ProjectRequest; selection: string; commit: string }) {
  const [file] = createResource(
    () => [props.selection, props.commit] as const,
    async ([selection, commit]) =>
      GitHubFileContent.parse(
        await githubFileRequest(props.request, "/" + encodeURIComponent(selection) + "/content", undefined, { commit }),
      ),
  )
  return (
    <Dialog title="GitHub source file">
      <div class="flex flex-col gap-3 px-5 pb-5 text-14-regular text-text-base" style={{ "overflow-wrap": "anywhere" }}>
        <Show
          when={!file.error}
          fallback={
            <p role="alert">{file.error instanceof Error ? file.error.message : "This file is unavailable."}</p>
          }
        >
          <Show when={file()} fallback={<p role="status">Checking GitHub access…</p>}>
            {(entry) => (
              <>
                <h3 class="text-16-medium">{entry().source.path}</h3>
                <p>
                  {entry().source.repository} · {entry().source.visibility} ·{" "}
                  {entry().source.identity?.bot ?? "Public read access"}
                </p>
                <p>
                  Commit <code>{entry().source.commit}</code>
                  <br />
                  Blob <code>{entry().source.blob}</code>
                </p>
                <a class="underline" href={entry().source.url} target="_blank" rel="noopener noreferrer">
                  Open this revision on GitHub
                </a>
                <pre class="max-h-80 overflow-auto whitespace-pre-wrap rounded bg-surface-base p-3">
                  {entry().text.slice(0, 48000)}
                </pre>
                <Show when={entry().text.length > 48000}>
                  <p>Showing the first 48,000 characters. Open the pinned revision on GitHub to see the full file.</p>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
