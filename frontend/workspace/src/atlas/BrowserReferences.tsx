import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import type { SessionBrowserReferencesResponse, SessionUpdateBrowserReferencesData } from "@synsci/sdk/v2/client"
import { publicReference } from "@synsci/util/public-reference"
import { Button } from "@synsci/ui/button"
import { useDialog } from "@synsci/ui/context/dialog"
import { TextField } from "@synsci/ui/text-field"
import { useSDK } from "@/context/sdk"
import { confirmDialog } from "./dialogs"
import "./BrowserReferences.css"

type Action = NonNullable<SessionUpdateBrowserReferencesData["body"]>["change"]

async function result(response: Response): Promise<SessionBrowserReferencesResponse> {
  if (response.ok) return response.json()
  const text = await response.text()
  const value = await new Response(text).json().catch(() => undefined)
  throw new Error(value?.data?.message || value?.message || text || `Request failed (${response.status})`)
}

export function BrowserReferences(props: { sessionID: string }) {
  const sdk = useSDK()
  const dialog = useDialog()
  const endpoint = `/session/${encodeURIComponent(props.sessionID)}/browser-references`
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const [load, { mutate, refetch }] = createResource(async () => {
    try {
      return { value: await result(await sdk.request(endpoint, { signal: lifetime.signal })) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Could not load references." }
    }
  })
  const state = () => load()?.value
  const [address, setAddress] = createSignal("")
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  let owner = ""
  createEffect(() => {
    const active = state()?.active
    const identity = active ? active.started + ":" + active.url : ""
    if (identity !== owner) setDraft("")
    owner = identity
  })
  const source = createMemo(() => publicReference(address().trim()))
  const submit = async (change: Action) => {
    const previous = state()
    if (!previous || busy()) return
    setBusy(true)
    setError("")
    try {
      const response = await sdk.request(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: lifetime.signal,
        body: JSON.stringify({ revision: previous.revision, change }),
      })
      if (response.status === 409) await refetch()
      const value = await result(response)
      if (lifetime.signal.aborted) return
      mutate({ value })
      if (change.action === "start") setAddress("")
      if (change.action === "start" || change.action === "save" || change.action === "discard") setDraft("")
    } catch (reason) {
      if (!lifetime.signal.aborted)
        setError(reason instanceof Error ? reason.message : "Could not update the reference.")
    } finally {
      if (!lifetime.signal.aborted) setBusy(false)
    }
  }
  const remove = async (id: string) => {
    if (
      await confirmDialog(dialog, {
        title: "Remove saved excerpt?",
        message: "This removes the excerpt and its source record from this conversation.",
        confirmLabel: "Remove excerpt",
        danger: true,
      })
    )
      await submit({ action: "remove", id })
  }
  const open = (url: string, label: string) => (
    <a href={url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">
      {label}
    </a>
  )
  return (
    <section class="browser-references" aria-label="Browser references">
      <header>
        <h2>Browser references</h2>
        <p>Review a public article in your browser and save a selected passage to this conversation.</p>
      </header>
      <Show when={load()?.error}>
        <div role="alert">
          {load()?.error}{" "}
          <Button size="small" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      </Show>
      <Show when={load.loading}>
        <p role="status">Loading references…</p>
      </Show>
      <Show when={state()}>
        {(current) => (
          <>
            <Show
              when={current().active}
              fallback={
                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    const value = source()
                    if (value) void submit({ action: "start", url: value.url })
                  }}
                >
                  <TextField
                    label="Public article URL"
                    type="url"
                    value={address()}
                    onChange={setAddress}
                    placeholder="https://arxiv.org/abs/…"
                  />
                  <p>
                    Choose an article from arXiv, PubMed, or PubMed Central. Saving an excerpt records the passage,
                    article address and capture time.
                  </p>
                  <Show when={address().trim()}>
                    <p class="browser-reference-url" role="status">
                      {source()?.url || "Enter a supported public article URL."}
                    </p>
                  </Show>
                  <Button type="submit" size="small" variant="primary" disabled={busy() || !source()}>
                    Start reference review
                  </Button>
                </form>
              }
            >
              {(active) => (
                <section class="browser-reference-active" aria-label="Current reference">
                  <div class="browser-reference-heading">
                    <strong>{active().publisher}</strong>
                    <span>{active().phase === "paused" ? "Paused for sign-in" : "Reading"}</span>
                  </div>
                  <div class="browser-reference-url">{active().url}</div>
                  <div class="browser-reference-actions">
                    {open(active().url, "Open article in browser")}
                    <Show
                      when={active().phase === "reading"}
                      fallback={
                        <Button
                          type="button"
                          size="small"
                          disabled={busy()}
                          onClick={() => void submit({ action: "resume" })}
                        >
                          Resume reading
                        </Button>
                      }
                    >
                      <Button
                        type="button"
                        size="small"
                        disabled={busy()}
                        onClick={() => void submit({ action: "pause" })}
                      >
                        Pause for sign-in
                      </Button>
                    </Show>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      disabled={busy()}
                      onClick={() => void submit({ action: "discard" })}
                    >
                      Discard review
                    </Button>
                  </div>
                  <Show
                    when={active().phase === "reading"}
                    fallback={
                      <p>
                        Sign in directly on the publisher’s site. Return here and choose Resume reading when you are
                        ready.
                      </p>
                    }
                  >
                    <form
                      onSubmit={(event) => {
                        event.preventDefault()
                        void submit({ action: "save", excerpt: draft().trim() })
                      }}
                    >
                      <label>
                        Selected passage
                        <textarea
                          rows={5}
                          maxLength={2000}
                          value={draft()}
                          onInput={(event) => setDraft(event.currentTarget.value)}
                          placeholder="Paste a short passage from the public article"
                        />
                      </label>
                      <p>
                        Review the exact text before saving. Keep credentials and personal information out of excerpts.
                      </p>
                      <Button type="submit" size="small" variant="primary" disabled={busy() || !draft().trim()}>
                        Save excerpt
                      </Button>
                    </form>
                  </Show>
                </section>
              )}
            </Show>
            <Show when={error()}>
              <p role="alert">{error()}</p>
            </Show>
            <section aria-label="Saved excerpts">
              <h3>Saved excerpts</h3>
              <Show when={current().evidence.length} fallback={<p>No excerpts saved in this conversation.</p>}>
                <ul>
                  <For each={current().evidence}>
                    {(item) => (
                      <li>
                        <div class="browser-reference-heading">
                          <strong>{item.publisher}</strong>
                          <time datetime={new Date(item.captured).toISOString()}>
                            {new Date(item.captured).toLocaleString()}
                          </time>
                        </div>
                        <blockquote>{item.excerpt}</blockquote>
                        <div class="browser-reference-url">{item.url}</div>
                        <div class="browser-reference-actions">
                          {open(item.url, "Revisit source")}
                          <Button variant="ghost" size="small" disabled={busy()} onClick={() => void remove(item.id)}>
                            Remove excerpt
                          </Button>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>
            <details>
              <summary>Action scope and retention</summary>
              <p>
                You open the article and handle sign-in in your browser. OpenScience receives only the article identity
                and the passage you choose to save. Pausing prevents capture. Discarding a review clears the current
                source. Saved excerpts remain until you remove them or delete the conversation.
              </p>
            </details>
          </>
        )}
      </Show>
    </section>
  )
}
