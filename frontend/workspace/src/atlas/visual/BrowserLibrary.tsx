import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js"
import { IconFolder, IconVisual, IconX } from "@/atlas/shared/Icon"
import type { VisualState, WebAction, WebTab } from "./bridge"

type Web = VisualState["web"]

function eligible(web: Web) {
  return [...new Set(web.tabs.filter((tab) => tab.saveable).map((tab) => tab.url))]
}

export function hasLibrary(web?: Web) {
  if (!web) return false
  const lib = web.library
  return Boolean(
    web.saved?.length ||
    (lib &&
      (lib.bookmarks.length ||
        lib.recent ||
        lib.tabs.length ||
        lib.projectLocked ||
        lib.tabsLocked ||
        eligible(web).length)),
  )
}

function Address(props: { url: string }) {
  return (
    <bdi title={props.url}>
      <strong>{props.url.slice(8).split("/")[0]}</strong>
      {props.url.slice(8).replace(/^[^/]+/, "")}
    </bdi>
  )
}

export function BrowserLibrary(props: {
  web: Web
  current?: WebTab
  locked: boolean
  browse: (action: WebAction, args: Record<string, unknown>) => void
}) {
  const library = () => props.web.library
  const projectID = () => library()?.projectID
  const bookmarks = () => library()?.bookmarks ?? []
  const snapshot = () => library()?.tabs ?? []
  const chat = () => props.web.saved ?? []
  const urls = createMemo(() => eligible(props.web))
  const same = () => urls().length === snapshot().length && urls().every((url, i) => url === snapshot()[i])
  const [section, choose] = createSignal(
    chat().length ? "Chat" : library()?.recent || snapshot().length || !projectID() ? "Tabs" : "Project",
  )
  const groups = createMemo(() => [...new Set(bookmarks().map((item) => item.group))].sort())
  const list = createUniqueId()

  function Link(propsLink: { url: string; project?: boolean }) {
    const args = () => (propsLink.project ? { projectID: projectID(), url: propsLink.url } : { url: propsLink.url })
    return (
      <div class="visual-pane__saved-row">
        <button
          type="button"
          title={propsLink.url}
          aria-label={`Reopen ${propsLink.url}`}
          disabled={props.locked}
          onClick={() => props.browse(propsLink.project ? "reopen_bookmark" : "reopen_page", args())}
        >
          <IconVisual size={16} />
          <Address url={propsLink.url} />
        </button>
        <button
          type="button"
          class="visual-pane__icon-button"
          aria-label={`Remove ${propsLink.url} from ${propsLink.project ? "project bookmarks" : "saved pages"}`}
          disabled={props.locked}
          onClick={() => props.browse(propsLink.project ? "remove_bookmark" : "remove_page", args())}
        >
          <IconX size={12} strokeWidth={1.5} />
        </button>
      </div>
    )
  }

  return (
    <section class="visual-pane__saved" aria-label="Saved pages">
      <Show when={library()}>
        <div class="visual-pane__library-options" role="group" aria-label="Saved page views">
          <For each={projectID() ? ["Chat", "Project", "Tabs"] : ["Chat", "Tabs"]}>
            {(name) => (
              <button
                type="button"
                class="visual-pane__button"
                aria-pressed={section() === name}
                onClick={() => choose(name)}
              >
                {name}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={section() === "Chat" || !library()}>
        <Show when={chat().length} fallback={<p>Use the star in the address bar to save a page in this chat.</p>}>
          <For each={chat()}>{(url) => <Link url={url} />}</For>
        </Show>
      </Show>
      <Show when={section() === "Project" && projectID()}>
        <Show
          when={!library()?.projectLocked}
          fallback={<p role="status">Check your system keyring to unlock this project’s bookmarks.</p>}
        >
          <Show
            when={
              props.current?.saveable && !bookmarks().some((item) => item.url === props.current?.url) && props.current
            }
          >
            {(current) => (
              <form
                class="visual-pane__library-actions"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (props.locked) return
                  const page = current()
                  props.browse("save_bookmark", {
                    projectID: projectID(),
                    tab: page.id,
                    url: page.url,
                    group: new FormData(event.currentTarget).get("group"),
                  })
                }}
              >
                <input
                  name="group"
                  aria-label="Collection name"
                  placeholder="Collection (optional)"
                  maxLength={36}
                  autocomplete="off"
                  list={list}
                  disabled={props.locked}
                />
                <datalist id={list}>
                  <For each={groups().filter(Boolean)}>{(name) => <option value={name} />}</For>
                </datalist>
                <button type="submit" class="visual-pane__button" disabled={props.locked}>
                  Save to project
                </button>
              </form>
            )}
          </Show>
          <Show when={!bookmarks().length}>
            <p>Save a regular HTTPS page to use it in other chats in this project.</p>
          </Show>
          <For each={groups()}>
            {(name) => (
              <>
                <Show when={name}>
                  <p class="visual-pane__collection">
                    <IconFolder size={14} /> <bdi>{name}</bdi>
                  </p>
                </Show>
                <For each={bookmarks().filter((item) => item.group === name)}>
                  {(item) => (
                    <>
                      <Link url={item.url} project />
                      <Show when={item.excerpt}>
                        {(text) => (
                          <blockquote dir="auto" class="visual-pane__excerpt">
                            {text()}
                          </blockquote>
                        )}
                      </Show>
                    </>
                  )}
                </For>
              </>
            )}
          </For>
        </Show>
      </Show>
      <Show when={section() === "Tabs" && library()}>
        <Show when={library()?.recent}>
          {(url) => (
            <div class="visual-pane__saved-row">
              <button
                type="button"
                disabled={props.locked}
                title={url()}
                aria-label={`Reopen closed tab ${url()}`}
                onClick={() => props.browse("reopen_closed", { url: url() })}
              >
                Reopen closed tab <Address url={url()} />
              </button>
            </div>
          )}
        </Show>
        <Show
          when={!library()?.tabsLocked}
          fallback={<p role="status">Check your system keyring to unlock saved tabs.</p>}
        >
          <Show when={snapshot().length}>
            <div class="visual-pane__library-actions">
              <button
                type="button"
                class="visual-pane__button"
                disabled={props.locked}
                onClick={() => props.browse("restore_tabs", { urls: [...snapshot()] })}
              >
                Restore {snapshot().length} {snapshot().length === 1 ? "tab" : "tabs"}
              </button>
              <button
                type="button"
                class="visual-pane__button"
                disabled={props.locked}
                onClick={() => props.browse("clear_tabs", { urls: [...snapshot()] })}
              >
                Clear saved tabs
              </button>
            </div>
            <For each={snapshot()}>
              {(url) => (
                <p class="visual-pane__collection">
                  <Address url={url} />
                </p>
              )}
            </For>
          </Show>
          <Show when={urls().length && !same()}>
            <details>
              <summary>
                Review {urls().length} open {urls().length === 1 ? "page" : "pages"} to save
              </summary>
              <For each={urls()}>
                {(url) => (
                  <p class="visual-pane__collection">
                    <Address url={url} />
                  </p>
                )}
              </For>
              <button
                type="button"
                class="visual-pane__button"
                disabled={props.locked}
                onClick={() => props.browse("save_tabs", { urls: urls(), previous: [...snapshot()] })}
              >
                {snapshot().length ? "Replace saved tabs" : "Save tabs"}
              </button>
            </details>
          </Show>
          <Show when={!snapshot().length && !urls().length && !library()?.recent}>
            <p>Open regular HTTPS pages to save them together.</p>
          </Show>
        </Show>
      </Show>
      <p>{props.web.savedPersistent ? "Saved on this device" : "Saved until the app closes"}</p>
    </section>
  )
}
