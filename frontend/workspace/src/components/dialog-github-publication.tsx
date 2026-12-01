import { createResource, createSignal, For, Show } from "solid-js"
import { Button } from "@synsci/ui/button"
import { Dialog } from "@synsci/ui/dialog"
import type { GitHubPushReview } from "@synsci/sdk/v2/client"
import type { useSDK } from "@/context/sdk"

function reason(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message
  return "Could not complete this GitHub request."
}
export function DialogGitHubPublication(props: { sessionID: string; title: string; sdk: ReturnType<typeof useSDK> }) {
  const [review, setReview] = createSignal<GitHubPushReview>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const api = props.sdk.client.session.github
  const [history, { refetch }] = createResource(
    () => props.sessionID,
    async (sessionID) => (await api.history({ sessionID })).data,
  )
  const action = async (publish: boolean, accepted?: { id: string; commit: string }) => {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      const sessionID = props.sessionID
      const r = accepted ?? review()
      setReview(undefined)
      if (!publish) {
        const result = await api.review({ sessionID })
        if (!result.data) throw new Error("The working folder could not be reviewed.")
        setReview(result.data)
      } else if (r) {
        const result = await api.publish({ sessionID, id: r.id, commit: r.commit })
        if (!result.data) throw new Error("GitHub did not confirm this publication.")
        await refetch()
      }
    } catch (e) {
      setError(reason(e))
      await Promise.resolve(refetch()).catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Publish task commit">
      <div class="flex flex-col gap-4 px-5 pb-5 text-14-regular text-text-base" style={{ "overflow-wrap": "anywhere" }}>
        <p>
          Review the committed changes in the working folder for <strong>{props.title}</strong>.
        </p>
        <Show
          when={review()}
          fallback={
            <Button disabled={busy()} onClick={() => void action(false)}>
              Review commit
            </Button>
          }
        >
          {(r) => (
            <>
              <dl class="grid gap-1">
                <dt>Destination</dt>
                <dd class="text-text-strong">
                  {r().repository} · {r().branch}
                </dd>
                <dt>Current destination revision</dt>
                <dd>
                  <code>{r().before ?? "New branch"}</code>
                </dd>
                <dt>Revision to publish</dt>
                <dd>
                  <code>{r().commit}</code>
                </dd>
                <dt>Commit author</dt>
                <dd>{r().author}</dd>
                <dt>Publishing identity</dt>
                <dd>
                  {r().bot} · installation {r().installationID}
                </dd>
              </dl>
              <p>
                Publishing sends this commit and its reachable history to the destination and saves a link in this task.
              </p>
              <div class="flex flex-wrap gap-2">
                <Button variant="primary" disabled={busy()} onClick={() => void action(true)}>
                  Publish this revision
                </Button>
                <Button disabled={busy()} onClick={() => setReview(undefined)}>
                  Cancel review
                </Button>
              </div>
            </>
          )}
        </Show>
        <Show when={busy()}>
          <p role="status">Contacting GitHub…</p>
        </Show>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <section aria-label="Published commits">
          <Show when={!history.error && history.latest?.awaiting.length}>
            <h3 class="text-14-medium text-text-strong">Awaiting verification</h3>
            <ul>
              <For each={history()?.awaiting}>
                {(item) => (
                  <li>
                    {item.repository} · {item.branch} · <code>{item.commit.slice(0, 12)}</code>{" "}
                    <Button size="small" disabled={busy()} onClick={() => void action(true, item)}>
                      Verify destination
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <h3 class="text-14-medium text-text-strong">Published commits</h3>
          <Show
            when={!history.error}
            fallback={
              <p role="alert">
                Could not load published commits. <button onClick={() => void refetch()}>Retry</button>
              </p>
            }
          >
            <Show when={!history.loading} fallback={<p role="status">Loading published commits…</p>}>
              <ul>
                <For
                  each={history()?.receipts.slice().reverse()}
                  fallback={<li>No published commits for this task.</li>}
                >
                  {(item) => (
                    <li class="py-1">
                      <a class="underline" href={item.url} target="_blank" rel="noopener noreferrer">
                        {item.repository} · {item.commit.slice(0, 12)}
                      </a>
                      <div>
                        {item.branch} · {item.bot} ·{" "}
                        <time datetime={new Date(item.published).toISOString()}>
                          {new Date(item.published).toLocaleString()}
                        </time>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </section>
      </div>
    </Dialog>
  )
}
