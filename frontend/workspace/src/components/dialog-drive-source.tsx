import { createResource, createSignal, Show } from "solid-js"
import { Dialog } from "@synsci/ui/dialog"
import { Button } from "@synsci/ui/button"
import { DriveSource } from "@synsci/util/drive-source"
import type { ProjectRequest } from "@/utils/openscience-fetch"

export async function driveResponse(
  request: ProjectRequest,
  path: string,
  init?: RequestInit,
  query?: Record<string, string>,
) {
  const response = await request(path, init, query)
  if (response.ok) return response
  const error = await response.json().catch(() => undefined)
  throw new Error(
    typeof error?.message === "string" ? error.message : "Drive source could not be opened (" + response.status + ").",
  )
}
export function DialogDriveSource(props: { selection: string; version: string; request: ProjectRequest }) {
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const content = () =>
    driveResponse(
      props.request,
      "/project/current/drive/" + encodeURIComponent(props.selection) + "/content",
      undefined,
      { version: props.version },
    )
  const [result] = createResource(async () => {
    try {
      const items = DriveSource.array().parse(
        await (await driveResponse(props.request, "/project/current/drive")).json(),
      )
      const source = items.find((item) => item.selection === props.selection)
      if (!source) return { error: "This Drive item is disconnected from the project." }
      const response = await content()
      const mime = response.headers.get("X-Drive-Mime") ?? source.mime
      const blob = await response.blob()
      return {
        source,
        mime,
        sha256: response.headers.get("X-Drive-SHA256"),
        size: blob.size,
        text: /^(?:text\/|application\/(?:json|xml|yaml)\b)/.test(mime) ? await blob.slice(0, 24000).text() : undefined,
      }
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : "Drive file unavailable." }
    }
  })
  const download = async () => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      const response = await content()
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement("a")
      link.href = url
      const file = result()?.source
      const suffix: Record<string, string> = {
        "text/plain": ".txt",
        "text/csv": ".csv",
        "application/pdf": ".pdf",
        "image/png": ".png",
      }
      link.download =
        (file?.title ?? "Drive file") +
        (file?.mime.startsWith("application/vnd.google-apps.") ? (suffix[result()?.mime ?? ""] ?? "") : "")
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Download failed.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Drive source" size="large">
      <div class="flex flex-col gap-3 px-5 pb-5 text-14-regular text-text-base" style={{ "overflow-wrap": "anywhere" }}>
        <Show when={!result.loading} fallback={<p role="status">Checking Drive access…</p>}>
          <Show when={result()?.source} fallback={<p role="alert">{result()?.error}</p>}>
            {(source) => (
              <>
                <h3>{source().title}</h3>
                <p>
                  Drive version {props.version} · Upstream access: {source().upstreamAccess} · OpenScience access: read
                  only
                </p>
                <Show when={result()?.text !== undefined}>
                  <pre class="whitespace-pre-wrap">{result()?.text}</pre>
                  <Show when={(result()?.size ?? 0) > 24000}>
                    <p>Showing the first 24,000 bytes.</p>
                  </Show>
                </Show>
                <Show when={result()?.sha256}>
                  {(digest) => (
                    <p>
                      SHA-256 <code>{digest()}</code>
                    </p>
                  )}
                </Show>
                <div class="flex items-center gap-3">
                  <Button disabled={busy()} onClick={() => void download()}>
                    Download verified file
                  </Button>
                  <a href={source().url} class="underline" target="_blank" rel="noopener noreferrer">
                    Open in Google Drive
                  </a>
                </div>
              </>
            )}
          </Show>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
      </div>
    </Dialog>
  )
}
