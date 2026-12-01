import { createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { ZoteroPreview, ZoteroSource } from "@synsci/util/zotero"
import type { z } from "zod"
import type { ProjectRequest } from "@/utils/openscience-fetch"
import { confirmDialog } from "@/atlas/dialogs"
import { DialogPaperCitation } from "../dialog-paper-citation"
import { Section } from "./_shared"

export function ZoteroSources(props: { request: ProjectRequest; projectID: string }) {
  const dialog = useDialog()
  const [path, setPath] = createSignal("")
  const [preview, setPreview] = createSignal<z.infer<typeof ZoteroPreview>>()
  const [key, setKey] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const request = async (route: string, method = "GET", body?: unknown) => {
    const response = await props.request("/project/current/zotero" + route, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    })
    if (!response.ok) {
      const raw = await response.text()
      const reason = (() => {
        try {
          const parsed = JSON.parse(raw)
          return parsed?.data?.message ?? parsed?.message
        } catch {
          return raw
        }
      })()
      throw new Error(
        typeof reason === "string" && reason.length < 400 ? reason : "The reference export could not be opened.",
      )
    }
    return response.json()
  }
  const [sources, { refetch }] = createResource(
    () => props.projectID,
    async () => ZoteroSource.array().parse(await request("")),
  )
  const change = async (action: () => Promise<void>) => {
    if (busy()) return
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await action()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update the selected reference.")
    } finally {
      setBusy(false)
    }
  }
  const open = async () => {
    setPreview(undefined)
    setKey("")
    const found = ZoteroPreview.parse(await request("/preview", "POST", { path: path().trim() }))
    setPreview(found)
  }
  const add = async () => {
    const found = preview()
    if (!found || !key()) return
    await request("", "POST", { path: found.path, key: key(), revision: found.revision })
    setNotice("Reference saved.")
    setKey("")
    await refetch()
  }
  const refresh = async (source: ZoteroSource) => {
    const next = ZoteroSource.parse(await request("/" + source.selection + "/refresh", "POST"))
    setNotice(
      next.state === "unavailable"
        ? "The file or record is unavailable. Its archived citation is preserved."
        : next.recordHash === source.recordHash
          ? "The selected record matches its saved edition."
          : "Saved the updated record. Previous citations keep their original excerpts.",
    )
    await refetch()
  }
  const remove = async (source: ZoteroSource) => {
    if (
      !(await confirmDialog(dialog, {
        title: "Disconnect this reference?",
        message:
          "This removes it from the project’s selected references. Existing citations keep their archived passages.",
        confirmLabel: "Disconnect reference",
        danger: true,
      }))
    )
      return
    await request("/" + source.selection, "DELETE")
    await refetch()
    setNotice("Reference disconnected.")
  }
  return (
    <Section
      title="Zotero references"
      description="Choose a CSL JSON export in this project, then save the individual records you want to use."
    >
      <form
        class="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void change(open)
        }}
      >
        <label class="flex flex-col gap-1 flex-1">
          <span>Project export path</span>
          <input
            class="workspace-folder-input"
            placeholder="references/library.json"
            value={path()}
            disabled={busy()}
            onInput={(e) => {
              setPath(e.currentTarget.value)
              setPreview(undefined)
              setKey("")
              setError("")
              setNotice("")
            }}
          />
        </label>
        <Button type="submit" size="small" variant="secondary" disabled={busy() || !path().trim()}>
          Preview export
        </Button>
      </form>
      <Show when={preview()?.skipped}>
        <p role="status">{preview()?.skipped} incomplete or unsupported records omitted.</p>
      </Show>
      <Show when={preview()}>
        {(found) => (
          <Show
            when={found().items.length}
            fallback={<p role="status">No CSL records with a type, ID and title were found.</p>}
          >
            <label class="flex flex-col gap-1">
              <span>Reference to save</span>
              <select
                class="workspace-folder-input"
                disabled={busy()}
                value={key()}
                onChange={(e) => setKey(e.currentTarget.value)}
              >
                <option value="">Choose a reference</option>
                <For each={found().items}>
                  {(item) => (
                    <option value={item.key}>
                      {item.title}
                      {item.year ? " (" + item.year + ")" : ""}
                      {item.doi ? " · " + item.doi : ""}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <Button type="button" size="small" disabled={busy() || !key()} onClick={() => void change(add)}>
              Save selected reference
            </Button>
          </Show>
        )}
      </Show>
      <Show when={error() || sources.error}>
        <p role="alert">{error() || "Could not list project references."}</p>
      </Show>
      <p role="status" aria-live="polite">
        {notice()}
      </p>
      <ul>
        <For each={sources()}>
          {(source) => (
            <li
              class="flex flex-col items-start gap-2 border-t border-border-weak-base py-2"
              style={{ "overflow-wrap": "anywhere" }}
            >
              <strong>{source.title}</strong>
              <span>
                {source.path} ·{" "}
                {source.state === "unavailable"
                  ? "File or record unavailable"
                  : source.citation
                    ? "Exported abstract"
                    : "Bibliographic metadata"}
              </span>
              <details>
                <summary>Source and edition</summary>
                <p>
                  {source.authors.join(", ")} {source.year}
                </p>
                <Show when={source.doi}>
                  <p>DOI {source.doi}</p>
                </Show>
                <p>
                  Export SHA-256 <code>{source.revision}</code>
                </p>
                <p>
                  Record SHA-256 <code>{source.recordHash}</code>
                </p>
                <p>Last checked {new Date(source.checkedAt).toLocaleString()}</p>
              </details>
              <div class="flex flex-wrap gap-2">
                <Show when={source.citation}>
                  {(id) => (
                    <Button
                      size="small"
                      variant="secondary"
                      onClick={() =>
                        dialog.show(() => <DialogPaperCitation id={id()} request={props.request} />, { stack: true })
                      }
                    >
                      Open archived abstract
                    </Button>
                  )}
                </Show>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={busy()}
                  onClick={() => void change(() => refresh(source))}
                >
                  Refresh record
                </Button>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => void change(() => remove(source))}
                >
                  Disconnect
                </Button>
              </div>
            </li>
          )}
        </For>
      </ul>
    </Section>
  )
}
