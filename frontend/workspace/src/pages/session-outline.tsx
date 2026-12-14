import { Popover } from "@kobalte/core/popover"
import { useParams } from "@solidjs/router"
import { Icon } from "@synsci/ui/icon"
import { checksum } from "@synsci/util/encode"
import { IconButton } from "@synsci/ui/icon-button"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { createEffect, createMemo, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { useDialog } from "@synsci/ui/context/dialog"
import { useCommand } from "@/context/command"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { Persist, persisted } from "@/utils/persist"
import { markKey, preview, readingEntries, type Entry } from "./session-reading"
import "./session-outline.css"

export function createBookmarks() {
  const params = useParams()
  const sdk = useSDK()
  const marks = createMemo(() => {
    const key = Persist.session(sdk.scope, params.id ?? "new", "bookmarks.v1." + checksum(sdk.url))
    return untrack(() => persisted(key, createStore<{ ids: string[] }>({ ids: [] })))
  })
  const ids = createMemo(() => {
    const values = marks()[0].ids
    return new Set(Array.isArray(values) ? values.filter((id) => typeof id === "string") : [])
  })
  return {
    ready: () => marks()[3](),
    has: (key: string) => ids().has(key),
    toggle(key: string) {
      const next = new Set(ids())
      if (!next.delete(key)) next.add(key)
      marks()[1]("ids", Array.from(next))
    },
  }
}

type Bookmarks = ReturnType<typeof createBookmarks>

export function Bookmark(props: { marks: Bookmarks; id: string; role: Entry["role"]; menu?: boolean }) {
  const saved = () => props.marks.has(markKey(props))
  const label = () => (saved() ? "Remove " + props.role + " bookmark" : "Bookmark " + props.role)
  const toggle = () => props.marks.toggle(markKey(props))
  if (props.menu)
    return (
      <DropdownMenu.Item disabled={!props.marks.ready()} onSelect={toggle}>
        <Icon name={saved() ? "star-filled" : "star"} size="small" />
        <DropdownMenu.ItemLabel>{label()}</DropdownMenu.ItemLabel>
      </DropdownMenu.Item>
    )
  return (
    <Show when={saved()}>
      <IconButton
        variant="ghost"
        type="button"
        icon="star-filled"
        title={label()}
        aria-label={label()}
        aria-pressed={saved()}
        disabled={!props.marks.ready()}
        onClick={toggle}
      />
    </Show>
  )
}

export function SessionOutline(props: {
  marks: Bookmarks
  id: string
  reverted?: string
  onJump: (entry: Entry, query: string) => void
  onMore: () => Promise<void>
}) {
  const sync = useSync()
  const dialog = useDialog()
  const commands = useCommand()
  const [state, setState] = createStore({
    open: false,
    saved: false,
    query: "",
  })
  let input: HTMLInputElement | undefined
  let list: HTMLDivElement | undefined
  const open = (value: boolean) => {
    setState({ open: value, saved: false, query: "" })
    if (value) requestAnimationFrame(() => input?.focus())
  }
  createEffect(
    on(
      () => props.id,
      () => open(false),
      { defer: true },
    ),
  )
  commands.register(() => [
    {
      id: "session.find",
      title: "Find in conversation",
      description: "Browse messages, bookmarks and the conversation outline",
      category: "Session",
      onSelect: () => open(true),
    },
  ])
  onMount(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || dialog.active) return
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return
      const target = event.target
      if (
        target instanceof Element &&
        target !== document.body &&
        !target.closest(".session-main, .conversation-outline")
      )
        return
      event.preventDefault()
      if (state.open) return input?.select()
      open(true)
    }
    window.addEventListener("keydown", shortcut)
    onCleanup(() => window.removeEventListener("keydown", shortcut))
  })
  const entries = createMemo(() =>
    state.open ? readingEntries(sync.data.message[props.id] ?? [], sync.data.part, props.reverted) : [],
  )
  const visible = createMemo(
    () =>
      entries().flatMap((entry) => {
        if (state.saved && !props.marks.has(markKey(entry))) return []
        const excerpt = preview(entry.text, state.query)
        return excerpt ? [{ entry, excerpt }] : []
      }),
    undefined,
    // Keep keyboard focus while the active reply streams past its visible excerpt.
    {
      equals: (a, b) =>
        a?.length === b.length &&
        a.every(
          (row, i) =>
            markKey(row.entry) === markKey(b[i].entry) &&
            row.excerpt.before === b[i].excerpt.before &&
            row.excerpt.match === b[i].excerpt.match &&
            row.excerpt.after === b[i].excerpt.after,
        ),
    },
  )

  function move(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
    const items = list?.querySelectorAll<HTMLButtonElement>("button")
    if (!items?.length) return
    if (event.target === input && event.key === "Enter") {
      event.preventDefault()
      items[0].click()
      return
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()
    const index = [...items].findIndex((button) => event.target === button)
    if (index < 0) return items[event.key === "ArrowDown" ? 0 : items.length - 1].focus()
    const next = index + (event.key === "ArrowDown" ? 1 : -1)
    ;(items[next] ?? input)?.focus()
  }

  return (
    <Popover placement="bottom-end" gutter={6} open={state.open} onOpenChange={open} modal={false}>
      <Popover.Trigger
        class="session-outline-trigger"
        aria-label="Conversation outline"
        aria-keyshortcuts="Control+f Meta+f"
        title="Conversation outline and bookmarks"
      >
        <Icon name="bullet-list" size="small" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content class="conversation-outline" aria-label="Conversation outline" onKeyDown={move}>
          <div class="conversation-outline__bar" data-focus-frame>
            <Icon name="magnifying-glass" size="small" />
            <input
              ref={input}
              type="search"
              value={state.query}
              onInput={(event) => setState("query", event.currentTarget.value)}
              placeholder="Find in conversation"
              aria-label="Find in conversation"
            />
            <IconButton
              type="button"
              variant="ghost"
              icon={state.saved ? "star-filled" : "star"}
              title="Bookmarks only"
              aria-label="Bookmarks only"
              aria-pressed={state.saved}
              onClick={() => setState("saved", (saved) => !saved)}
            />
          </div>
          <div class="conversation-outline__results atlas-scroll" ref={list}>
            <For
              each={visible()}
              fallback={<p role="status">{state.query.trim() ? "No matching messages" : "No bookmarks yet"}</p>}
            >
              {({ entry, excerpt }) => (
                <button
                  type="button"
                  onClick={() => {
                    props.onJump(entry, state.query.trim())
                    open(false)
                  }}
                >
                  <span>
                    {entry.role === "prompt" ? "You" : "Answer"}
                    <Show when={props.marks.has(markKey(entry))}>
                      <Icon name="star-filled" size="small" />
                    </Show>
                  </span>
                  <span>
                    {excerpt.before}
                    <Show when={excerpt.match}>
                      <mark>{excerpt.match}</mark>
                    </Show>
                    {excerpt.after}
                  </span>
                </button>
              )}
            </For>
          </div>
          <Show when={sync.session.history.more(props.id)}>
            <button
              type="button"
              class="conversation-outline__earlier"
              disabled={sync.session.history.loading(props.id)}
              onClick={() => void props.onMore()}
            >
              {sync.session.history.loading(props.id) ? "Loading…" : "Include earlier messages"}
            </button>
          </Show>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}
