import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onMount,
  Show,
  type Accessor,
  type JSX,
} from "solid-js"
import { useNavigate, useParams } from "@solidjs/router"
import { Icon } from "@synsci/ui/icon"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { IconAlertCircle, IconCheckCircle, IconChevronDown, IconChevronRight, IconClock } from "./shared/Icon"
import {
  elapsedLabel,
  isRunning,
  taskRows,
  taskTree,
  type TaskData,
  type TaskRow,
  type TaskSession,
} from "./background-tasks"
import { NewBackgroundTask } from "./NewBackgroundTask"
import "./BackgroundTasks.css"

/** The add-tab menu needs only the already-synced tree and current status. */
export function useBackgroundTaskCount(sessionID: Accessor<string | undefined>) {
  const sdk = useSDK()
  const sync = useSync()
  const tree = createMemo(() => taskTree(sync.data.session, sessionID(), sdk.projectID))
  return createMemo(() => tree().filter(({ session }) => isRunning(sync.data.session_status[session.id])).length)
}

type SessionAPI = ReturnType<typeof useSDK>["client"]["session"]
type Action = { key: string; phase: "confirm" | "sending" | "requested" | "failed" | "changed" }

export function BackgroundTasks(props: { active: boolean; sessionID?: string; onNavigate?: () => void }) {
  const sdk = useSDK()
  const sync = useSync()
  const navigate = useNavigate()
  const params = useParams()
  const [account, setAccount] = createSignal(0)
  const reset = () => setAccount((value) => value + 1)
  window.addEventListener("openscience:account-changed", reset)
  onCleanup(() => window.removeEventListener("openscience:account-changed", reset))
  // Remount before rendering a different chat. This drops pending confirmations,
  // elapsed timers and outstanding reads, even when two projects share a path.
  const scope = createMemo(() => ({
    account: account(),
    client: sdk.client,
    projectID: sdk.projectID,
    sessionID: props.sessionID,
    dir: params.dir,
  }))
  return (
    <Show when={scope()} keyed>
      {(current) => {
        const [history, setHistory] = createSignal<TaskSession[]>([])
        const [failed, setFailed] = createSignal(false)
        const removed = new Set<string>()
        const controller = new AbortController()
        const remove = (sessionID: string) => {
          removed.add(sessionID)
          setHistory((items) => items.filter((item) => item.id !== sessionID))
        }
        const deleted = sdk.event.on("session.deleted", (event) => remove(event.properties.info.id))
        const updated = sdk.event.on("session.updated", (event) => {
          const session = event.properties.info
          if (session.time.archived) remove(session.id)
        })
        onCleanup(() => {
          controller.abort()
          deleted()
          updated()
        })
        // Global sync prunes older grandchildren. Recover only the session
        // headers for this subtree, without fetching any extra transcripts.
        const load = async () => {
          if (!current.sessionID || current.sessionID === "new") return
          setFailed(false)
          try {
            const response = await current.client.session.list({}, { signal: controller.signal })
            if (controller.signal.aborted) return
            if (!response.data) throw new Error()
            const tree = taskTree(response.data, current.sessionID, current.projectID)
            setHistory(
              tree
                .filter(({ session }) => !removed.has(session.id))
                .map(({ session }) => ({
                  id: session.id,
                  parentID: session.parentID,
                  projectID: session.projectID,
                  directory: session.directory,
                  title: session.title,
                  time: session.time,
                })),
            )
          } catch {
            if (!controller.signal.aborted) setFailed(true)
          }
        }
        onMount(() => void load())
        return (
          <TaskPanel
            active={props.active}
            sessionID={current.sessionID}
            projectID={current.projectID}
            launcher={
              current.sessionID && current.sessionID !== "new" ? (
                <NewBackgroundTask sessionID={current.sessionID} />
              ) : undefined
            }
            api={current.client.session}
            data={sync.data}
            ready={sync.ready}
            history={history()}
            failed={failed()}
            retry={load}
            open={(id) => {
              if (scope() !== current || !current.dir) return
              props.onNavigate?.()
              navigate(`/${current.dir}/session/${encodeURIComponent(id)}`)
            }}
          />
        )
      }}
    </Show>
  )
}

export function TaskPanel(props: {
  sessionID?: string
  projectID?: string
  api: Pick<SessionAPI, "status" | "get" | "abort">
  data: TaskData
  ready: boolean
  active?: boolean
  launcher?: JSX.Element
  history?: readonly TaskSession[]
  failed?: boolean
  retry?: () => void
  open: (id: string) => void
}) {
  const [now, setNow] = createSignal(Date.now())
  const [expanded, setExpanded] = createSignal(false)
  const [action, setAction] = createSignal<Action>()
  const finishedID = createUniqueId()
  const tree = createMemo(() => {
    const sessions = new Map(props.history?.map((item) => [item.id, item]))
    for (const session of props.data.session) sessions.set(session.id, session)
    return taskTree([...sessions.values()], props.sessionID, props.projectID)
  })
  const rows = createMemo(() => taskRows(tree(), props.data))
  const byID = createMemo(() => new Map(rows().map((row) => [row.id, row])))
  const running = createMemo(() =>
    rows()
      .filter((row) => row.running)
      .map((row) => row.id),
  )
  const finished = createMemo(() =>
    rows()
      .filter((row) => !row.running)
      .sort((a, b) => b.start - a.start)
      .map((row) => row.id),
  )
  const ticking = createMemo(() => props.active !== false && running().length > 0)
  createEffect(() => {
    if (!ticking()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  })
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  createEffect(() => {
    const current = action()
    if (props.active === false && current?.phase === "confirm") return setAction(undefined)
    if (current && !rows().some((row) => row.running && row.key === current.key)) setAction(undefined)
  })
  createEffect(() => {
    const current = action()
    if (current?.phase !== "requested") return
    const timer = setTimeout(() => setAction({ ...current, phase: "failed" }), 15_000)
    onCleanup(() => clearTimeout(timer))
  })

  const stop = async (row: TaskRow) => {
    if (action()?.phase !== "confirm" || action()?.key !== row.key) return
    const pending: Action = { key: row.key, phase: "sending" }
    setAction(pending)
    const api = props.api
    const options = { signal: lifetime.signal }
    const current = () => {
      if (lifetime.signal.aborted || action() !== pending) return false
      const live = byID().get(row.id)
      return (
        live?.running &&
        live.key === row.key &&
        live.parentID === row.parentID &&
        live.projectID === row.projectID &&
        live.directory === row.directory
      )
    }
    try {
      // Recheck both parentage and activity at confirmation. Never fall back
      // to the chat ID when the child has already finished or disappeared.
      const [info, status] = await Promise.all([api.get({ sessionID: row.id }, options), api.status({}, options)])
      if (!current()) return
      const session = info.data
      if (
        !session ||
        session.id !== row.id ||
        session.parentID !== row.parentID ||
        session.time.archived ||
        session.projectID !== row.projectID ||
        session.directory !== row.directory ||
        !isRunning(status.data?.[row.id])
      ) {
        setAction({ key: row.key, phase: "changed" })
        return
      }
      const response = await api.abort({ sessionID: row.id }, options)
      if (response.data !== true) throw new Error()
      if (current()) setAction({ key: row.key, phase: "requested" })
    } catch {
      if (current()) setAction({ key: row.key, phase: "failed" })
    }
  }

  const list = (items: Accessor<string[]>) => (
    <ul class="background-tasks__list">
      <For each={items()}>
        {(id) => {
          const description = createUniqueId()
          const row = () => byID().get(id)!
          const phase = () => (action()?.key === row().key ? action()?.phase : undefined)
          const stopping = () => phase() === "sending" || phase() === "requested"
          const elapsed = () => (row().running ? now() - row().start : row().elapsed)
          let trigger: HTMLButtonElement | undefined
          const cancel = () => {
            setAction(undefined)
            trigger?.focus()
          }
          return (
            <li
              class="background-tasks__item"
              data-status={row().status}
              style={{ "--task-depth": Math.min(row().depth, 3) }}
            >
              <div class="background-tasks__line">
                <button
                  type="button"
                  class="background-tasks__open"
                  aria-label={`Open task ${row().title}`}
                  aria-describedby={description}
                  onClick={() => byID().has(id) && props.open(id)}
                >
                  <span class="background-tasks__indicator" aria-hidden="true">
                    <Show
                      when={row().running}
                      fallback={
                        row().status === "Completed" ? (
                          <IconCheckCircle />
                        ) : row().status === "Failed" ? (
                          <IconAlertCircle />
                        ) : (
                          <IconClock />
                        )
                      }
                    >
                      <span class="background-tasks__dot" />
                    </Show>
                  </span>
                  <span class="background-tasks__text">
                    <span class="background-tasks__title" title={row().title}>
                      {row().title}
                    </span>
                    <span id={description} class="background-tasks__status">
                      {stopping() ? "Stopping…" : row().status}
                      <Show when={row().depth}> · Subtask</Show>
                      <Show when={elapsed() !== undefined}> · {elapsedLabel(elapsed()!)}</Show>
                    </span>
                  </span>
                </button>
                <Show when={row().running}>
                  <button
                    type="button"
                    ref={trigger}
                    class="background-tasks__stop"
                    aria-label={`Stop task ${row().title}`}
                    title="Stop task"
                    aria-expanded={phase() === "confirm"}
                    disabled={action()?.phase === "sending" || action()?.phase === "requested"}
                    onClick={() => (phase() === "confirm" ? cancel() : setAction({ key: row().key, phase: "confirm" }))}
                  >
                    <Icon name="stop" size="small" />
                  </button>
                </Show>
              </div>
              <Show when={phase() === "confirm"}>
                <div
                  class="background-tasks__confirm"
                  role="group"
                  aria-label="Confirm stop"
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return
                    event.stopPropagation()
                    event.preventDefault()
                    cancel()
                  }}
                >
                  <p>Stop this task? Its subtasks may stop too.</p>
                  <button
                    type="button"
                    ref={(node) => queueMicrotask(() => node.isConnected && node.focus())}
                    onClick={cancel}
                  >
                    Keep running
                  </button>
                  <button type="button" onClick={() => void stop(row())}>
                    Stop task
                  </button>
                </div>
              </Show>
              <Show when={phase() === "failed"}>
                <p role="alert">Couldn’t confirm the stop. Check the task or try again.</p>
              </Show>
              <Show when={phase() === "changed"}>
                <p role="status">This task changed. No stop request was sent.</p>
              </Show>
            </li>
          )
        }}
      </For>
    </ul>
  )

  return (
    <section class="background-tasks" aria-label="Background tasks" hidden={props.active === false}>
      <div class="background-tasks__header">
        <h3>
          Running <span>{running().length}</span>
        </h3>
        {props.launcher}
      </div>
      <Show when={props.ready} fallback={<p role="status">Loading tasks…</p>}>
        <Show when={running().length} fallback={<p class="background-tasks__empty">No tasks running in this chat.</p>}>
          {list(running)}
        </Show>
        <Show when={finished().length}>
          <button
            type="button"
            class="background-tasks__finished"
            aria-controls={finishedID}
            aria-expanded={expanded()}
            onClick={() => setExpanded(!expanded())}
          >
            <Show when={expanded()} fallback={<IconChevronRight size={12} />}>
              <IconChevronDown size={12} />
            </Show>
            Finished <span>{finished().length}</span>
          </button>
          <div id={finishedID} hidden={!expanded()}>
            <Show when={expanded()}>{list(finished)}</Show>
          </div>
        </Show>
        <Show when={props.failed}>
          <p role="alert">
            Some older tasks couldn’t load.{" "}
            <button type="button" onClick={props.retry}>
              Retry
            </button>
          </p>
        </Show>
      </Show>
    </section>
  )
}
