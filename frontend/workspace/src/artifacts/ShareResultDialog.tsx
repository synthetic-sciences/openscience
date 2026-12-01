import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { Dialog } from "@synsci/ui/dialog"
import { Button } from "@synsci/ui/button"
import { loadStoredArtifactPreview, storedArtifactPreviewKind } from "./bytes"
import { normalizeStoredArtifacts, type StoredArtifactDetail } from "./store"
import type { ArtifactsRequest } from "./resource"
import "./share-result.css"

type Publication = { id: string; versionID: string; createdAt: number }
type Props = { request: ArtifactsRequest; record: StoredArtifactDetail; initialAnswer: string; current: () => boolean }

export function ShareResultDialog(props: Props) {
  const path = "/file/artifact-store/" + encodeURIComponent(props.record.id) + "/shares"
  const [version, setVersion] = createSignal(props.record.current.id)
  const [title, setTitle] = createSignal(props.record.title)
  const drafts = new Map<string, string>()
  const [answer, setAnswer] = createSignal(props.initialAnswer)
  const [methods, setMethods] = createSignal("")
  const [sources, setSources] = createSignal("")
  const [figures, setFigures] = createSignal<{ artifactID: string; versionID: string; caption: string }[]>([])
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [link, setLink] = createSignal<{ url: string; id: string }>()
  const [review, setReview] = createSignal<{ key: string; html: string; fingerprint: string }>()
  const [notice, setNotice] = createSignal("")
  const active = () => props.record.versions.find((v) => v.id === version())!
  const payload = createMemo(() =>
    JSON.stringify({
      title: title(),
      answer: answer(),
      versionID: version(),
      methods: methods(),
      citations: sources()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      figures: figures(),
    }),
  )
  const preview = () => (review()?.key === payload() ? review() : undefined)

  async function response(target: string, init?: RequestInit) {
    if (!props.current()) throw new Error("This project changed. Reopen the Result to manage its links.")
    const res = await props.request(target, init)
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Request failed (" + res.status + ")")
    return res
  }
  const [assets] = createResource(async () =>
    normalizeStoredArtifacts(await (await response("/file/artifact-store?state=active")).json()).filter(
      (item) => item.current.mimeType === "image/png" && item.current.size <= 4 * 1024 * 1024,
    ),
  )
  const [links, { refetch }] = createResource(async (): Promise<Publication[]> => (await response(path)).json())
  const availableFigures = () => (assets.error ? [] : (assets() ?? []))
  const publications = () => (links.error ? [] : (links() ?? []))
  async function action(fn: () => Promise<void>) {
    if (busy()) return
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const post = (body: string) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body })
  const prepare = () =>
    action(async () => {
      const key = payload()
      const result = await (await response(path + "/preview", post(key))).json()
      setReview({ key, fingerprint: result.fingerprint, html: result.html })
    })
  const publish = () =>
    action(async () => {
      const checked = preview()
      if (!checked) return
      const result = await (
        await response(path, post(JSON.stringify({ ...JSON.parse(checked.key), fingerprint: checked.fingerprint })))
      ).json()
      setLink({ url: result.url, id: result.id })
      setReview()
      void refetch()
    })
  const revoke = (id: string) =>
    action(async () => {
      await response(path + "/" + encodeURIComponent(id), { method: "DELETE" })
      if (link()?.id === id) setLink()
      setNotice("Link revoked.")
      void refetch()
    })
  return (
    <Dialog title="Share Result" size="large">
      <div class="result-share">
        <p>Choose the version and content anyone with the link can read.</p>
        <fieldset disabled={busy() || !props.current()}>
          <label>
            Saved version
            <select
              value={version()}
              onChange={(e) => {
                drafts.set(version(), answer())
                setVersion(e.currentTarget.value)
                setAnswer(drafts.get(version()) ?? "")
                setReview()
              }}
            >
              <For each={props.record.versions}>
                {(v) => (
                  <option value={v.id}>
                    Version {v.version} · {v.filename}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label>
            Public title
            <input value={title()} maxLength={160} onInput={(e) => setTitle(e.currentTarget.value)} />
          </label>
          <label>
            Answer
            <textarea rows={5} value={answer()} maxLength={64000} onInput={(e) => setAnswer(e.currentTarget.value)} />
          </label>
          <Show when={!answer() && storedArtifactPreviewKind(active()) === "text" && active().size <= 64000}>
            <Button
              size="small"
              type="button"
              onClick={() =>
                void action(async () => {
                  const value = await loadStoredArtifactPreview(
                    props.request,
                    props.record.id,
                    active(),
                    new AbortController().signal,
                  )
                  if (value?.kind === "text") setAnswer(value.data)
                })
              }
            >
              Use saved version text
            </Button>
          </Show>
          <label>
            Methods (optional)
            <textarea rows={2} value={methods()} maxLength={12000} onInput={(e) => setMethods(e.currentTarget.value)} />
          </label>
          <label>
            Sources (one per line, optional)
            <textarea rows={2} value={sources()} onInput={(e) => setSources(e.currentTarget.value)} />
          </label>
          <Show when={assets.error}>
            <span role="status">Saved figures could not be loaded.</span>
          </Show>
          <Show when={availableFigures().length}>
            <section aria-label="Figures">
              <h3>Figures</h3>
              <For each={availableFigures()}>
                {(item) => {
                  const checked = () => figures().some((f) => f.versionID === item.current.id)
                  return (
                    <div class="result-share__figure">
                      <label>
                        <input
                          type="checkbox"
                          checked={checked()}
                          onChange={(e) =>
                            setFigures((list) =>
                              e.currentTarget.checked
                                ? [...list, { artifactID: item.id, versionID: item.current.id, caption: item.title }]
                                : list.filter((f) => f.versionID !== item.current.id),
                            )
                          }
                        />
                        {item.title} · v{item.current.version}
                      </label>
                      <Show when={checked()}>
                        <label>
                          Figure caption
                          <input
                            value={figures().find((f) => f.versionID === item.current.id)?.caption ?? ""}
                            maxLength={300}
                            onInput={(e) => {
                              const caption = e.currentTarget.value
                              setFigures((list) =>
                                list.map((f) => (f.versionID === item.current.id ? { ...f, caption } : f)),
                              )
                            }}
                          />
                        </label>
                      </Show>
                    </div>
                  )
                }}
              </For>
            </section>
          </Show>
        </fieldset>
        <Show when={!props.current()}>
          <p role="status">This project changed. Reopen the Result to continue.</p>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <Show when={notice()}>
          <p role="status">{notice()}</p>
        </Show>
        <Button
          type="button"
          variant="secondary"
          disabled={busy() || !props.current() || !title().trim() || !answer().trim()}
          onClick={() => void prepare()}
        >
          Preview shared Result
        </Button>
        <Show when={preview()}>
          {(p) => (
            <section class="result-share__preview">
              <h3>Recipient preview</h3>
              <iframe sandbox="" title="Recipient preview" srcdoc={p().html} />
              <Button type="button" disabled={busy() || !props.current()} onClick={() => void publish()}>
                Create share link
              </Button>
            </section>
          )}
        </Show>
        <Show when={link()}>
          {(l) => (
            <section class="result-share__link">
              <label>
                Share link
                <input readonly value={l().url} onFocus={(e) => e.currentTarget.select()} />
              </label>
              <Button
                type="button"
                size="small"
                variant="secondary"
                onClick={() =>
                  void action(async () => {
                    await navigator.clipboard.writeText(l().url)
                    setNotice("Link copied.")
                  })
                }
              >
                Copy link
              </Button>
              <Show when={["localhost", "127.0.0.1", "[::1]"].includes(new URL(l().url).hostname)}>
                <p>
                  This link opens on this device. An administrator can configure a reachable share origin for external
                  recipients.
                </p>
              </Show>
            </section>
          )}
        </Show>
        <Show when={links.error}>
          <p role="alert">
            Existing links could not be loaded.{" "}
            <button type="button" onClick={() => void refetch()}>
              Retry
            </button>
          </p>
        </Show>
        <Show when={publications().length}>
          <section>
            <h3>Active links</h3>
            <For each={publications()}>
              {(item) => (
                <div class="result-share__row">
                  <span>
                    Version {props.record.versions.find((v) => v.id === item.versionID)?.version} ·{" "}
                    {new Date(item.createdAt).toLocaleString()}
                  </span>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    disabled={busy() || !props.current()}
                    onClick={() => void revoke(item.id)}
                  >
                    Revoke
                  </Button>
                </div>
              )}
            </For>
          </section>
        </Show>
      </div>
    </Dialog>
  )
}
