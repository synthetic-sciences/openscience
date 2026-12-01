import { createResource, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { useDialog } from "@synsci/ui/context/dialog"
import { Dialog } from "@synsci/ui/dialog"
import { Button } from "@synsci/ui/button"
import { useSDK } from "@/context/sdk"
import "./share-result.css"

type Candidate = { messageID: string; partID: string; speaker: string; text: string }
type Review = {
  title: string
  version: number
  excerpts: { speaker: string; text: string }[]
  people: { id: string; name: string; role: "view" | "comment"; expires: number }[]
  comments: { id: string; author: string; text: string; version: number }[]
}
export function SessionReviewAction(props: { id: string; title: string }) {
  const dialog = useDialog()
  return (
    <DropdownMenu.Item
      onSelect={() => {
        const id = props.id,
          title = props.title
        dialog.show(() => <SessionReviewDialog id={id} title={title} />)
      }}
    >
      <DropdownMenu.ItemLabel>Review with others</DropdownMenu.ItemLabel>
    </DropdownMenu.Item>
  )
}

function SessionReviewDialog(props: { id: string; title: string }) {
  const sdk = useSDK()
  const scope = sdk.scope,
    origin = sdk.url,
    id = props.id,
    base = "/session/" + encodeURIComponent(id)
  const current = () => scope === sdk.scope && sdk.url === origin
  const [state, set] = createStore({
    title: props.title,
    selected: [] as string[],
    name: "",
    role: "view" as "view" | "comment",
    days: 7,
    busy: false,
    error: "",
    link: "",
    notice: "",
    revision: 0,
  })
  async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    if (!current()) throw new Error("The project changed. Reopen this session.")
    const res = await sdk.request(path, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    })
    const data = await res.json()
    if (!current()) throw new Error("The project changed. Reopen this session.")
    if (!res.ok) throw new Error(data.error ?? data.message ?? "The review request failed.")
    return data
  }
  const [room, { refetch }] = createResource(() =>
    request<Review | null>(base + "/review").then((r) => {
      if (r) {
        set("title", r.title)
        set("revision", r.version)
      }
      return r
    }),
  )
  const [choices] = createResource(async () => {
    const messages = await request<
      {
        info: { id: string; role: string }
        parts: { id: string; type: string; text?: string; synthetic?: boolean; ignored?: boolean }[]
      }[]
    >(base + "/message?limit=50")
    return messages.flatMap((m) =>
      m.parts.flatMap((p): Candidate[] =>
        p.type === "text" && !p.synthetic && !p.ignored && p.text?.trim()
          ? [{ messageID: m.info.id, partID: p.id, speaker: m.info.role, text: p.text }]
          : [],
      ),
    )
  })
  const candidates = () => (choices.error ? [] : (choices() ?? []))
  const owned = () => (room.error ? undefined : room())
  async function action(fn: () => Promise<void>) {
    if (state.busy) return
    set({ busy: true, error: "", notice: "" })
    try {
      await fn()
    } catch (e) {
      set("error", e instanceof Error ? e.message : String(e))
    } finally {
      set("busy", false)
    }
  }
  return (
    <Dialog title="Session review" size="large">
      <div class="result-share">
        <Show when={current()} fallback={<p role="alert">The project changed. Reopen this session.</p>}>
          <Show when={room.error || choices.error}>
            <p role="alert">The session review could not be loaded.</p>
          </Show>
          <Show when={state.error}>
            <p role="alert">{state.error}</p>
          </Show>
          <Show when={state.notice}>
            <p role="status">{state.notice}</p>
          </Show>
          <fieldset disabled={!current() || state.busy || room.loading || !!room.error}>
            <label>
              Review title
              <input value={state.title} maxlength={160} onInput={(e) => set("title", e.currentTarget.value)} />
            </label>
            <h3>Choose conversation excerpts</h3>
            <p>
              Participants can read the selected text and review comments. Saving a new selection replaces the excerpts
              for existing participants.
            </p>
            <Show when={candidates().length} fallback={<p>No visible conversation text is available.</p>}>
              <For each={candidates()}>
                {(p) => (
                  <label class="session-review__excerpt">
                    <input
                      type="checkbox"
                      checked={state.selected.includes(p.partID)}
                      onChange={(e) =>
                        set("selected", (s) =>
                          e.currentTarget.checked ? [...s, p.partID] : s.filter((id) => id !== p.partID),
                        )
                      }
                    />
                    <span>
                      <strong>{p.speaker === "user" ? "Researcher" : "OpenScience"}</strong>
                      <span>{p.text}</span>
                    </span>
                  </label>
                )}
              </For>
            </Show>
            <Button
              type="button"
              disabled={!state.title.trim() || !state.selected.length || !!choices.error}
              onClick={() =>
                void action(async () => {
                  await request(base + "/review", "PUT", {
                    title: state.title,
                    version: state.revision,
                    parts: candidates()
                      .filter((p) => state.selected.includes(p.partID))
                      .map(({ messageID, partID }) => ({ messageID, partID })),
                  })
                  await refetch()
                  set("selected", [])
                  set("notice", "Review selection saved.")
                })
              }
            >
              Save shared selection
            </Button>
          </fieldset>
          <Show when={owned()}>
            {(review) => (
              <>
                <details>
                  <summary>Published selection · revision {review().version}</summary>
                  <For each={review().excerpts}>{(e) => <p class="session-review__text">{e.text}</p>}</For>
                </details>
                <fieldset disabled={!current() || state.busy}>
                  <h3>Invite a participant</h3>
                  <label>
                    Participant name
                    <input value={state.name} maxlength={80} onInput={(e) => set("name", e.currentTarget.value)} />
                  </label>
                  <label>
                    Permission
                    <select
                      value={state.role}
                      onChange={(e) => set("role", e.currentTarget.value === "comment" ? "comment" : "view")}
                    >
                      <option value="view">View</option>
                      <option value="comment">View and comment</option>
                    </select>
                  </label>
                  <label>
                    Expires after (days)
                    <input
                      type="number"
                      min="1"
                      max="30"
                      value={state.days}
                      onInput={(e) => set("days", e.currentTarget.valueAsNumber)}
                    />
                  </label>
                  <Button
                    type="button"
                    disabled={!state.name.trim() || !Number.isInteger(state.days) || state.days < 1 || state.days > 30}
                    onClick={() =>
                      void action(async () => {
                        const p = await request<{ url: string }>(base + "/review/people", "POST", {
                          name: state.name,
                          role: state.role,
                          days: state.days,
                        })
                        set("link", p.url)
                        await refetch()
                      })
                    }
                  >
                    Create invitation
                  </Button>
                  <Show when={state.link}>
                    <label>
                      Invitation link
                      <input readonly value={state.link} onFocus={(e) => e.currentTarget.select()} />
                    </label>
                    <p>Anyone holding this link acts as the named participant. Share it privately.</p>
                  </Show>
                  <Show when={review().people.length}>
                    <h3>Active invitations</h3>
                    <For each={review().people}>
                      {(p) => (
                        <div class="result-share__row">
                          <span>
                            {p.name} · {p.role === "view" ? "View" : "View and comment"} ·{" "}
                            {new Date(p.expires).toLocaleDateString()}
                          </span>
                          <Button
                            type="button"
                            size="small"
                            variant="secondary"
                            onClick={() =>
                              void action(async () => {
                                await request(base + "/review/people/" + p.id, "DELETE")
                                set("link", "")
                                await refetch()
                                set("notice", "Invitation revoked.")
                              })
                            }
                          >
                            Revoke
                          </Button>
                        </div>
                      )}
                    </For>
                  </Show>
                </fieldset>
                <section>
                  <h3>Comments</h3>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    onClick={() =>
                      void action(async () => {
                        await refetch()
                      })
                    }
                  >
                    Refresh comments
                  </Button>
                  <For each={review().comments} fallback={<p>No comments yet.</p>}>
                    {(c) => (
                      <article>
                        <strong>{c.author}</strong> · revision {c.version}
                        <p class="session-review__text">{c.text}</p>
                      </article>
                    )}
                  </For>
                </section>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Dialog>
  )
}
