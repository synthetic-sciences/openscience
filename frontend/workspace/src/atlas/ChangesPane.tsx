import { createMemo, createSignal, ErrorBoundary, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { Dynamic } from "solid-js/web"
import type { FileDiff } from "@synsci/sdk/v2/client"
import { useDiffComponent } from "@synsci/ui/context/diff"
import { FileIcon } from "@synsci/ui/file-icon"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { uiStore } from "./store/ui"
import { IconChevronRight, IconFile, IconRefresh, IconSearch } from "./shared/Icon"
import { changePath, changeSummary, previewIssue } from "./changes"
import "./ChangesPane.css"

type Source = {
  read: (signal: AbortSignal) => Promise<FileDiff[]>
  listen: (receive: (diffs: FileDiff[]) => void) => () => void
  path: (file: string) => string | undefined
  open: (path: string) => void
}

export function ChangesPane(props: { sessionID: string | undefined }) {
  const sdk = useSDK()
  const sync = useSync()
  const source = createMemo<Source | undefined>(() => {
    const sessionID = props.sessionID
    if (!sessionID || sessionID === "new") return
    const client = sdk.client
    const directory = sdk.directory
    return {
      async read(signal) {
        const result = await client.session.diff({ sessionID }, { signal })
        if (!result.data) throw new Error("Missing session diff")
        return result.data
      },
      listen: (receive) =>
        sdk.event.on("session.diff", (event) => {
          if (event.properties.sessionID === sessionID) receive(event.properties.diff)
        }),
      path: (file) => changePath(directory, sync.data.path.worktree || sync.project?.worktree || directory, file),
      open: (path) => uiStore.openFile(directory, path, { scope: "project", sessionID }),
    }
  })
  return <ConversationChanges source={source()} />
}

export function ConversationChanges(props: { source?: Source }) {
  return (
    <section class="changes-pane" aria-label="Conversation changes">
      <Show when={props.source} keyed fallback={<Empty message="Open a conversation to see file changes." />}>
        {(source) => <Changes source={source} />}
      </Show>
    </section>
  )
}

function Empty(props: { message: string }) {
  return (
    <div class="changes-empty" role="status">
      <IconFile size={20} />
      {props.message}
    </div>
  )
}

function Counts(props: { additions: number; deletions: number }) {
  return (
    <span class="changes-counts" aria-label={`${props.additions} additions, ${props.deletions} deletions`}>
      <span>+{props.additions}</span>
      <span>−{props.deletions}</span>
    </span>
  )
}

function Changes(props: { source: Source }) {
  const [files, setFiles] = createSignal<FileDiff[]>()
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal(false)
  const [expanded, setExpanded] = createSignal<string>()
  const [query, setQuery] = createSignal("")
  const [limit, setLimit] = createSignal(50)
  const summary = createMemo(() => changeSummary(files() ?? []))
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase()
    const all = files() ?? []
    return needle ? all.filter((item) => item.file.toLowerCase().includes(needle)) : all
  })

  let pending: AbortController | undefined
  const receive = (next: FileDiff[]) => {
    // A streamed diff supersedes any earlier snapshot still in flight.
    pending?.abort()
    pending = undefined
    setLoading(false)
    setError(false)
    setFiles(next)
    if (!next.some((item) => item.file === expanded())) setExpanded(undefined)
  }
  const refresh = async () => {
    pending?.abort()
    const request = new AbortController()
    pending = request
    setLoading(true)
    setError(false)
    try {
      const next = await props.source.read(request.signal)
      if (!request.signal.aborted) receive(next)
    } catch {
      if (request.signal.aborted) return
      setLoading(false)
      setError(true)
    }
  }
  onMount(() => {
    onCleanup(props.source.listen(receive))
    onCleanup(() => pending?.abort())
    void refresh()
  })

  return (
    <>
      <div class="changes-toolbar">
        <Show when={files()?.length} fallback={<strong>File changes</strong>}>
          <strong>{summary().files === 1 ? "1 file" : `${summary().files} files`}</strong>
          <Counts {...summary()} />
        </Show>
        <button
          type="button"
          aria-label="Refresh changes"
          title="Refresh changes"
          disabled={loading()}
          onClick={refresh}
        >
          <IconRefresh />
        </button>
      </div>
      <Show when={error()}>
        <div class="changes-error" role="alert">
          {files() ? "Couldn’t refresh changes." : "Couldn’t load changes."}
          <button type="button" onClick={refresh}>
            Try again
          </button>
        </div>
      </Show>
      <Switch>
        <Match when={loading() && !files()}>
          <div class="changes-empty" role="status">
            Loading changes…
          </div>
        </Match>
        <Match when={files()?.length === 0}>
          <Empty message="No file changes recorded in this conversation." />
        </Match>
        <Match when={files()?.length}>
          <Show when={summary().files > 8 || query()}>
            <div class="changes-filter">
              <IconSearch />
              <input
                type="search"
                placeholder="Filter files"
                aria-label="Filter changed files"
                value={query()}
                onInput={(event) => {
                  setLimit(50)
                  setQuery(event.currentTarget.value)
                }}
              />
            </div>
          </Show>
          <div class="changes-list">
            <For each={filtered().slice(0, limit())} fallback={<Empty message="No matching files." />}>
              {(diff) => {
                const split = diff.file.lastIndexOf("/") + 1
                const active = () => expanded() === diff.file
                const path = () => (diff.before && !diff.after ? undefined : props.source.path(diff.file))
                return (
                  <div class="changes-item">
                    <button
                      type="button"
                      class="changes-row"
                      aria-label={`Review changes to ${diff.file}`}
                      aria-description={`${diff.additions} additions, ${diff.deletions} deletions`}
                      title={diff.file}
                      aria-expanded={active()}
                      onClick={() => setExpanded(active() ? undefined : diff.file)}
                    >
                      <IconChevronRight size={12} />
                      <FileIcon node={{ path: diff.file, type: "file" }} aria-hidden="true" />
                      <span class="changes-name">
                        <bdi>{diff.file.slice(split)}</bdi>
                        <Show when={split}>
                          <bdi>{diff.file.slice(0, split - 1)}</bdi>
                        </Show>
                      </span>
                      <Counts additions={diff.additions} deletions={diff.deletions} />
                    </button>
                    <Show when={active()}>
                      <div class="changes-preview">
                        <div class="changes-path">
                          <bdi>{diff.file}</bdi>
                          <Show when={path()}>
                            {(target) => (
                              <button
                                type="button"
                                aria-label={`Open ${diff.file}`}
                                onClick={() => props.source.open(target())}
                              >
                                Open file
                              </button>
                            )}
                          </Show>
                        </div>
                        <ErrorBoundary fallback={<p>Couldn’t preview this file.</p>}>
                          <Show when={previewIssue(diff)} fallback={<Preview diff={diff} />}>
                            {(issue) => <p>{issue()}</p>}
                          </Show>
                        </ErrorBoundary>
                      </div>
                    </Show>
                  </div>
                )
              }}
            </For>
            <Show when={filtered().length > limit()}>
              <button type="button" class="changes-more" onClick={() => setLimit(limit() + 50)}>
                Show more files
              </button>
            </Show>
          </div>
        </Match>
      </Switch>
    </>
  )
}

function Preview(props: { diff: FileDiff }) {
  const renderer = useDiffComponent()
  return (
    <Dynamic
      component={renderer}
      diffStyle="unified"
      before={{ name: props.diff.file, contents: props.diff.before }}
      after={{ name: props.diff.file, contents: props.diff.after }}
    />
  )
}
