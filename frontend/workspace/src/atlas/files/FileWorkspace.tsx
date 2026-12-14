import { For, Show, createEffect, createMemo, createUniqueId, on, onCleanup, onMount, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { FileIcon } from "@synsci/ui/file-icon"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { usePlatform } from "@/context/platform"
import { normalizeLocalPath } from "@/utils/local-path"
import { IconChevronDown, IconChevronRight, IconFolder, IconSearch, IconX } from "../shared/Icon"
import { FileTree } from "../file-chrome"
import type { ContextFile } from "../store/ui"
import { openProjectFile } from "./open-project-file"
import "./FileWorkspace.css"

function parent(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")))
}

export function FileWorkspace(props: ParentProps<{ file?: ContextFile; session?: string; writing: boolean }>) {
  const sdk = useSDK()
  const id = createUniqueId()
  const [state, set] = createStore({
    compact: true,
    collapsed: false,
    overlay: false,
    reveal: undefined as { folder: string } | undefined,
  })
  const path = createMemo(() => {
    const file = props.file
    if (
      !file ||
      props.writing ||
      file.external ||
      file.scope ||
      normalizeLocalPath(file.directory) !== normalizeLocalPath(sdk.directory)
    )
      return
    return file.path
  })
  const open = () => !!path() && (state.compact ? state.overlay : !state.collapsed)
  let frame!: HTMLDivElement
  onMount(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return
      const compact = entry.contentRect.width < 600
      if (compact !== state.compact) set({ compact, overlay: false, reveal: undefined })
    })
    observer.observe(frame)
    onCleanup(() => observer.disconnect())
  })
  createEffect(on(path, () => set({ overlay: false, reveal: undefined })))
  const toggle = () => {
    const showing = open()
    if (state.compact) set("overlay", !showing)
    else set("collapsed", showing)
    set("reveal", undefined)
    if (showing)
      queueMicrotask(() =>
        Array.from(frame.querySelectorAll<HTMLButtonElement>(".atlas-tree-toggle"))
          .find((button) => button.getClientRects().length)
          ?.focus(),
      )
  }
  const reveal = (folder: string) =>
    set({ reveal: { folder }, ...(state.compact ? { overlay: true } : { collapsed: false }) })
  return (
    <div ref={frame} class="file-workspace" hidden={!props.file} data-overlay={(state.compact && open()) || undefined}>
      <div class="file-workspace-document" inert={state.compact && open()}>
        <FileTree.Provider value={{ id, path, open, toggle, reveal }}>{props.children}</FileTree.Provider>
      </div>
      <Show when={open()}>
        <Show when={state.compact}>
          <div class="file-workspace-shade" onClick={toggle} />
        </Show>
        <ProjectTree
          id={id}
          path={path()!}
          reveal={state.reveal}
          session={props.session}
          compact={state.compact}
          close={toggle}
        />
      </Show>
    </div>
  )
}

function ProjectTree(props: {
  id: string
  path: string
  reveal?: { folder: string }
  session?: string
  compact: boolean
  close: () => void
}) {
  const sdk = useSDK()
  const platform = usePlatform()
  const tree = useFile().tree
  const [state, set] = createStore({
    filter: "",
    active: "",
    error: "",
    results: [] as string[],
    searching: false,
    scroll: "",
  })
  const filter = () => state.filter.trim()
  let search!: HTMLInputElement
  const buttons = new Map<string, HTMLButtonElement>()
  const focus = (path?: string) => {
    if (!path) return
    set("active", path)
    buttons.get(path)?.focus()
  }

  // Expanding a document reveals its ancestors only. Never walk the whole workspace.
  createEffect(
    on([() => props.path, () => props.reveal], ([path, reveal]) => {
      const target = reveal?.folder ?? parent(path)
      tree.expand("")
      let dir = ""
      for (const segment of target.split("/").filter(Boolean)) {
        dir = dir ? dir + "/" + segment : segment
        tree.expand(dir)
      }
      set({ filter: "", active: reveal?.folder || path, error: "", scroll: reveal?.folder || path })
    }),
  )
  onMount(() => {
    if (props.compact && !props.reveal) search.focus()
  })
  createEffect(() => {
    const query = filter()
    if (!query) {
      set({ searching: false, results: [], error: "" })
      return
    }
    // Keep this search independent from the composer's @file lookup.
    const controller = new AbortController()
    set({ searching: true, results: [], error: "" })
    const timer = setTimeout(() => {
      void sdk.client.find
        .files({ query, dirs: "false", limit: 80 }, { signal: controller.signal })
        .then((response) => {
          if (controller.signal.aborted) return
          const results = (response.data ?? [])
            .map(normalizeLocalPath)
            .filter((path) => path && !/^(?:\/|[a-z]:)/i.test(path) && !path.split("/").includes(".."))
          set({ results, searching: false })
        })
        .catch(() => {
          if (!controller.signal.aborted) set({ error: "Could not search project files.", searching: false })
        })
    }, 140)
    onCleanup(() => {
      clearTimeout(timer)
      controller.abort()
    })
  })
  const folders = createMemo(() => {
    const rows = new Map<string, boolean>()
    const walk = (path: string) => {
      for (const node of tree.children(path)) {
        if (!node.path || parent(node.path) !== path || rows.has(node.path)) continue
        const folder = node.type === "directory"
        rows.set(node.path, folder)
        if (folder && tree.state(node.path)?.expanded) walk(node.path)
      }
    }
    walk("")
    return rows
  })
  const rows = createMemo(() => (filter() ? state.results : Array.from(folders().keys())))
  const active = createMemo(() => (rows().includes(state.active) ? state.active : rows()[0]))
  createEffect(() => {
    const target = state.scroll
    if (!target || filter() || !rows().includes(target)) return
    set("scroll", "")
    const reveal = props.reveal
    queueMicrotask(() => {
      const button = buttons.get(target)
      button?.scrollIntoView({ block: "center" })
      if (reveal && button && state.active === target) button.focus({ preventScroll: true })
    })
  })
  const select = (path: string) => {
    set("active", path)
    if (!filter() && folders().get(path)) {
      if (tree.state(path)?.error) tree.expand(path)
      else tree.toggle(path)
      return
    }
    set("error", "")
    if (path === props.path) {
      if (props.compact) props.close()
      else set({ filter: "", scroll: path })
      return
    }
    openProjectFile(sdk.directory, path, props.session, platform.visual, (message) => set("error", message))
  }
  const navigate = (event: KeyboardEvent, path: string) => {
    const list = rows()
    const index = list.indexOf(path)
    const folder = !filter() && folders().get(path)
    if (event.key === "ArrowDown") focus(list[index + 1])
    else if (event.key === "ArrowUp") index === 0 ? search.focus() : focus(list[index - 1])
    else if (event.key === "Home") focus(list[0])
    else if (event.key === "End") focus(list.at(-1))
    else if (event.key === "ArrowLeft" && !filter()) {
      if (folder && tree.state(path)?.expanded) tree.collapse(path)
      else focus(parent(path))
    } else if (event.key === "ArrowRight" && folder) {
      if (!tree.state(path)?.expanded) tree.expand(path)
      else if (list[index + 1]?.startsWith(path + "/")) focus(list[index + 1])
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  const failure = () => state.error || (!filter() && tree.state("")?.error)
  return (
    <aside
      id={props.id}
      class="project-tree"
      aria-label="Project tree"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (state.filter) {
          set({ filter: "", active: props.path, error: "" })
          search.focus()
        } else props.close()
      }}
    >
      <div class="project-tree-head" data-focus-frame>
        <IconSearch size={14} />
        <input
          ref={search}
          aria-label="Filter project files"
          placeholder="Filter files"
          value={state.filter}
          spellcheck={false}
          onInput={(event) => set({ filter: event.currentTarget.value, active: props.path, error: "" })}
          onKeyDown={(event) => {
            if (event.isComposing) return
            if (event.key === "ArrowDown") focus(rows()[0])
            else if (event.key === "Enter" && filter() && rows().length) select(rows()[0])
            else return
            event.preventDefault()
            event.stopPropagation()
          }}
        />
        <Show when={state.filter || props.compact}>
          <button
            type="button"
            aria-label={state.filter ? "Clear filter" : "Hide project tree"}
            onClick={() => {
              if (!state.filter) return props.close()
              set({ filter: "", active: props.path, error: "" })
              search.focus()
            }}
          >
            <IconX size={14} />
          </button>
        </Show>
      </div>
      <Show when={failure()}>
        <div role="alert">
          {failure()}{" "}
          <Show when={!state.error}>
            <button type="button" onClick={() => tree.refresh("")}>
              Retry
            </button>
          </Show>
        </div>
      </Show>
      <div role="tree" aria-label="Project files" class="project-tree-list">
        <For
          each={rows()}
          fallback={
            <Show when={!failure()}>
              <p role="status">
                {filter()
                  ? state.searching
                    ? "Searching…"
                    : "No matching files"
                  : tree.state("")?.loading
                    ? "Loading…"
                    : "No files"}
              </p>
            </Show>
          }
        >
          {(path) => {
            const folder = () => !filter() && folders().get(path)
            const expanded = () => (folder() ? !!tree.state(path)?.expanded : undefined)
            const level = () => (filter() ? 1 : path.split("/").length)
            const name = path.split("/").at(-1)
            onCleanup(() => buttons.delete(path))
            return (
              <>
                <button
                  type="button"
                  role="treeitem"
                  ref={(el) => {
                    buttons.set(path, el)
                  }}
                  title={path}
                  aria-label={filter() ? path : name}
                  aria-level={level()}
                  aria-selected={path === props.path}
                  aria-expanded={expanded()}
                  tabIndex={active() === path ? 0 : -1}
                  style={{ "padding-left": 6 + Math.min(6, level() - 1) * 12 + "px" }}
                  onFocus={() => set("active", path)}
                  onClick={() => select(path)}
                  onKeyDown={(event) => navigate(event, path)}
                >
                  <Show when={folder()} fallback={<FileIcon node={{ type: "file", path }} class="project-tree-file" />}>
                    <Show when={expanded()} fallback={<IconChevronRight size={12} />}>
                      <IconChevronDown size={12} />
                    </Show>
                    <IconFolder size={15} />
                  </Show>
                  <span>
                    {name}
                    <Show when={filter() && parent(path)}>
                      <small>{parent(path)}</small>
                    </Show>
                  </span>
                </button>
                <Show when={expanded() && tree.state(path)?.error}>
                  <p role="alert">Could not load folder. Select to retry.</p>
                </Show>
              </>
            )
          }}
        </For>
      </div>
    </aside>
  )
}
