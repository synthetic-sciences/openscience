import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js"
import { uiStore, type ContextTab, type WorkTab } from "@/atlas/store/ui"
import { closedTabs } from "./store/closed-tabs"
import { SideChat } from "./SideChat"
import { ChangesPane } from "./ChangesPane"
import { BackgroundTasks } from "./BackgroundTasks"
import { WorkMenu } from "./WorkMenu"
import { focusWorkTab, requestWorkFocus, workFocus } from "./work-focus"
import { ComputeSurface } from "@/atlas/ComputeSurface"
import { BrowserReferences } from "@/atlas/BrowserReferences"
import { AutoresearchPane } from "@/atlas/AutoresearchPane"
import { ExternalFileAccess } from "@/atlas/FileExplorer"
import { FileWorkspace } from "./files/FileWorkspace"
import { FilesPane } from "@/atlas/FilesPane"
import { WritingMode } from "./file-chrome"
import { FileView } from "@/atlas/FilePreview"
import { TerminalSurface } from "@/atlas/TerminalSurface"
import { VisualPane } from "@/atlas/visual/VisualPane"
import { browserTabTitle } from "./browser-tab-title"
import { browserLinkSites } from "@/atlas/visual/LinkBar"
import { updateBrowserSettings } from "@/atlas/visual/browser-settings"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { useDialog } from "@synsci/ui/context/dialog"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { useSDK } from "@/context/sdk"
import { usePrompt } from "@/context/prompt"
import { SelectionTools } from "@/components/SelectionTools"
import { useSync } from "@/context/sync"
import { useLocal } from "@/context/local"
import { sendFromComposer } from "@/components/composer-send"
import { FileIcon } from "@synsci/ui/file-icon"
import { StoredArtifactView } from "@/artifacts/StoredArtifactView"
import { confirmDialog } from "@/atlas/dialogs"
import { discardFileDraft } from "@/atlas/file-drafts"
import { AtomLoader } from "@synsci/ui/atom-loader"
import { PaneResizer } from "@/atlas/PaneResizer"
import {
  IconArchive,
  IconClock,
  IconMessageSquare,
  IconEdit,
  IconBookOpen,
  IconArtifact,
  IconChevronLeft,
  IconCollapse,
  IconCpu,
  IconExpand,
  IconFolder,
  IconSplit,
  IconTerminal,
  IconX,
  IconActivity,
  IconVisual,
} from "@/atlas/shared/Icon"
import {
  DEFAULT_PANE_WIDTH,
  MIN_PANE_WIDTH,
  INLINE_PANE_BREAKPOINT,
  equalPaneWidth,
  legacyPaneWidthKey,
  maxPaneWidthForWorkspace,
  paneWidthForWorkspace,
  paneWidthKey,
  presetPaneWidth,
  readPaneWidth,
  savePaneWidth,
} from "@/atlas/right-pane-layout"
import "./right-pane-tabs.css"

const labels: Record<ContextTab, string> = {
  changes: "Changes",
  sidechat: "Side chat",
  tasks: "Background tasks",
  artifact: "Files",
  files: "Files",
  terminal: "Terminal",
  canvas: "Synthetic Sciences",
  kernels: "Compute",
  autoresearch: "Autoresearch",
  references: "Browser references",
  trace: "Trace",
  // The tab id stays "visual" so saved layouts keep restoring it.
  visual: "Browser",
}

export function RightPaneGate(props: { children: JSX.Element }): JSX.Element {
  const [terminal, setTerminal] = createSignal(uiStore.rightPaneOpen() && uiStore.context() === "terminal")
  createEffect(() => {
    if (!uiStore.rightPaneOpen() || uiStore.context() !== "terminal") return
    setTerminal(true)
  })
  const retained = () =>
    terminal() ||
    uiStore.workTabs().some((tab) => tab.kind === "file" || (tab.kind === "view" && tab.context === "tasks"))
  return (
    <Show when={uiStore.rightPaneOpen() || retained()}>
      <div class="right-pane-gate" data-open={uiStore.rightPaneOpen() ? "true" : "false"}>
        {props.children}
      </div>
    </Show>
  )
}

const focusable =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

export function RightPaneFrame(props: {
  id?: string
  modal: boolean
  mobile: boolean
  stacked: boolean
  expanded?: boolean
  writing?: boolean
  width: number
  onClose: () => void
  onPane?: (element: HTMLElement) => void
  children: JSX.Element
}): JSX.Element {
  const refs: {
    pane?: HTMLElement
    prior?: HTMLElement
    modal: boolean
  } = { modal: false }

  createEffect(() => {
    if (!props.modal) {
      const prior = refs.modal ? refs.prior : undefined
      refs.modal = false
      refs.prior = undefined
      if (prior?.isConnected) queueMicrotask(() => prior.focus())
      return
    }
    if (refs.modal) return
    refs.modal = true
    const active = document.activeElement
    refs.prior = active instanceof HTMLElement ? active : undefined
    queueMicrotask(() => {
      if (!refs.modal || !refs.pane) return
      const initial =
        refs.pane.querySelector<HTMLElement>("[data-modal-initial-focus]") ??
        refs.pane.querySelector<HTMLElement>(focusable)
      ;(initial ?? refs.pane).focus()
    })
  })

  onCleanup(() => {
    const prior = refs.modal ? refs.prior : undefined
    refs.modal = false
    if (!prior?.isConnected) return
    prior.focus()
  })

  const onKeyDown = (event: KeyboardEvent) => {
    // Portaled menus bubble through the Solid tree but own their keyboard interaction.
    if (!props.modal || event.defaultPrevented || event.isComposing || !(event.target instanceof Element)) return
    if (!refs.pane?.contains(event.target)) return
    if (event.key === "Escape") {
      if (event.target.closest('[aria-haspopup][aria-expanded="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      props.onClose()
      return
    }
    if (event.key !== "Tab") return
    const items = Array.from(refs.pane.querySelectorAll<HTMLElement>(focusable)).filter(
      (item) => !item.closest('[hidden], [aria-hidden="true"], [inert]'),
    )
    if (!items.length) {
      event.preventDefault()
      refs.pane.focus()
      return
    }
    const active = document.activeElement
    const first = items[0]
    const last = items[items.length - 1]
    if (event.shiftKey && (active === first || !refs.pane.contains(active))) {
      event.preventDefault()
      last.focus()
      return
    }
    if (event.shiftKey || (active !== last && refs.pane.contains(active))) return
    event.preventDefault()
    first.focus()
  }

  return (
    <>
      <Show when={props.modal}>
        <button
          type="button"
          class="session-right-pane-backdrop"
          aria-label="Close inspector overlay"
          aria-hidden="true"
          tabindex={-1}
          onClick={props.onClose}
          style={{
            position: "fixed",
            inset: 0,
            "z-index": 69,
            cursor: "default",
          }}
        />
      </Show>
      <aside
        id={props.id}
        ref={(element) => {
          refs.pane = element
          props.onPane?.(element)
        }}
        class="session-right-pane"
        aria-label="Research inspector"
        role={props.modal ? "dialog" : undefined}
        aria-modal={props.modal ? "true" : undefined}
        tabindex={props.modal ? -1 : undefined}
        data-overlay={props.modal ? "true" : "false"}
        data-mobile={props.mobile ? "true" : "false"}
        data-stacked={props.stacked ? "true" : "false"}
        data-expanded={props.expanded ? "true" : "false"}
        data-writing={props.writing ? "true" : undefined}
        onKeyDown={onKeyDown}
        style={{
          flex: props.modal || props.stacked ? "none" : `0 0 ${props.width}px`,
          // The fixed containing block excludes the root's reserved scrollbar gutter.
          width:
            props.expanded || props.mobile || props.stacked
              ? "100%"
              : props.modal
                ? "min(520px, calc(100% - 48px))"
                : `${props.width}px`,
          height: props.expanded ? "100dvh" : props.stacked ? "100%" : undefined,
          "min-width":
            props.expanded || props.mobile || props.stacked ? "0" : props.modal ? "360px" : `${MIN_PANE_WIDTH}px`,
          position: props.modal ? "fixed" : "relative",
          inset: props.expanded ? "0" : undefined,
          top: props.modal && !props.expanded ? "0" : undefined,
          right: props.modal && !props.expanded ? "0" : undefined,
          bottom: props.modal && !props.expanded ? "0" : undefined,
          "z-index": props.expanded ? 90 : props.modal ? 70 : undefined,
        }}
      >
        {props.children}
      </aside>
    </>
  )
}

export function RightPane(
  props: {
    project?: string
    session?: string
    route?: string
  } = {},
): JSX.Element {
  const sdk = useSDK()
  const prompt = usePrompt()
  const local = useLocal()
  const sync = useSync()
  const language = useLanguage()
  const paneID = createUniqueId()
  const context = uiStore.context
  const project = () => props.project ?? props.route ?? window.location.pathname
  const session = () => props.session ?? "new"
  const fileOwner = createMemo(() => ({ server: sdk.url, project: project(), session: session() }))
  let live = true
  onCleanup(() => (live = false))
  const key = createMemo(() => paneWidthKey(project()))
  const legacy = createMemo(() => [
    legacyPaneWidthKey(project(), session()),
    ...(props.project && props.session ? [legacyPaneWidthKey(`${props.project}/${props.session}`)] : []),
  ])
  const initial = () => {
    try {
      const saved = readPaneWidth(key(), localStorage, legacy())
      return localStorage.getItem(key()) === null ? undefined : saved
    } catch {
      return undefined
    }
  }
  const [preferred, setWidth] = createSignal(initial())
  const width = () => preferred() ?? (context() === "files" ? 720 : DEFAULT_PANE_WIDTH)
  const [expanded, setExpanded] = createSignal(false)
  const [writingID, setWritingID] = createSignal<string>()
  const writing = () => !!writingID() && writingID() === uiStore.activeWorkTab() && uiStore.rightPaneOpen()
  const fullScreen = () => expanded() || writing()
  createEffect(() => {
    if (!writing()) setWritingID(undefined)
  })
  const [dirtyFiles, setDirtyFiles] = createSignal<string[]>([])
  const dialog = useDialog()
  const [workspace, setWorkspace] = createSignal(typeof window === "undefined" ? 1200 : window.innerWidth)
  const [persistentSidebar, setPersistentSidebar] = createSignal(0)
  const [narrow, setNarrow] = createSignal(typeof window !== "undefined" && window.innerWidth < INLINE_PANE_BREAKPOINT)
  const [seen, setSeen] = createSignal(context() === "files")
  const limit = createMemo(() => maxPaneWidthForWorkspace(workspace(), persistentSidebar()))
  const paneWidth = createMemo(() => paneWidthForWorkspace(width(), workspace(), persistentSidebar()))
  const frame: {
    observer?: ResizeObserver
    mutation?: MutationObserver
    pane?: HTMLElement
    sidebar?: HTMLElement
  } = {}
  const browser = () => context() === "files" && !uiStore.file() && !uiStore.saved()
  const fileTabs = createMemo(() =>
    uiStore.workTabs().filter((tab): tab is Extract<WorkTab, { kind: "file" }> => tab.kind === "file"),
  )
  const terminal = () => uiStore.workTabs().some((tab) => tab.kind === "view" && tab.context === "terminal")
  const [terminalSeen, setTerminalSeen] = createSignal(terminal())
  createEffect(() => {
    if (terminal()) setTerminalSeen(true)
  })
  const terminalVisible = () => uiStore.rightPaneOpen() && terminal() && context() === "terminal"
  // The Browser pane: the desktop shell draws the conversation's page over it.
  const visual = usePlatform().visual
  const visualSession = () => (session() === "new" ? undefined : session())
  const [visualSeen, setVisualSeen] = createSignal(context() === "visual")
  const [visualMounted, setVisualMounted] = createSignal(false)
  createEffect(() => {
    if (context() === "visual") setVisualSeen(true)
  })
  const visualVisible = () => uiStore.rightPaneOpen() && context() === "visual"
  // A title is transient chrome. Never put website text into the persisted work tabs.
  const [page, setPage] = createSignal<{ owner: ReturnType<typeof fileOwner>; title: string }>()
  const pageTitle = createMemo(() => {
    const current = page()
    return visualVisible() && current?.owner === fileOwner() ? current.title : undefined
  })
  if (visual) {
    // Whatever the pane shows, the shell learns which conversation this window has on
    // screen, so the agent's next visual there can bring the Browser tab forward.
    createEffect(() => {
      if (visualMounted()) return
      const sessionID = visualSession()
      visual.report({ ...(sessionID ? { sessionID, projectID: sdk.projectID } : {}), visible: false, occluded: false })
    })
    const stop = visual.onState((state) => {
      if (state.sessionID !== visualSession()) return
      const title = browserTabTitle(state, sdk.projectID)
      setPage(title ? { owner: fileOwner(), title } : undefined)
      if (!state.reveal) return
      // A closed pane in a narrow window would open as a modal over the conversation.
      if (narrow() && !uiStore.rightPaneOpen()) return
      uiStore.openContext("visual")
    })
    onCleanup(() => {
      stop()
      visual.report({ visible: false, occluded: false })
    })
  }
  const selectedFile = (tab: Extract<WorkTab, { kind: "file" }>) => {
    const current = uiStore.file()
    return (
      current?.directory === tab.file.directory &&
      current.path === tab.file.path &&
      current.scope === tab.file.scope &&
      current.sessionID === tab.file.sessionID
    )
  }
  const visibleFile = (tab: Extract<WorkTab, { kind: "file" }>) =>
    context() === "files" && uiStore.activeWorkTab() === tab.id
  const markDirty = (id: string, dirty: boolean) =>
    setDirtyFiles((items) => (dirty ? [...new Set([...items, id])] : items.filter((item) => item !== id)))
  const openDirty = () => dirtyFiles().filter((id) => fileTabs().some((tab) => tab.id === id))
  const closeWorkTab = async (id?: string) => {
    const owner = fileOwner()
    const target = uiStore.workTabs().find((tab) => tab.id === (id ?? uiStore.activeWorkTab()))
    if (target?.kind === "file" && openDirty().includes(target.id)) {
      const confirmed = await confirmDialog(dialog, {
        title: "Discard unsaved changes?",
        message: `${target.file.name} has changes that have not been saved.`,
        confirmLabel: "Discard and close",
        danger: true,
      })
      if (!confirmed || !live || fileOwner() !== owner) return
      markDirty(target.id, false)
    }
    if (target?.kind === "file")
      discardFileDraft(target.file.directory, target.file.path, target.file.scope, target.file.sessionID, owner.server)
    if (target) closedTabs.remember(sdk, { ...target, index: uiStore.workTabs().indexOf(target) })
    uiStore.closeWorkTab(target?.id ?? id)
  }
  const revealConversation = () => {
    setWritingID(undefined)
    if (narrow()) uiStore.closeContext()
    else setExpanded(false)
  }
  const quote = (text: string) => {
    if (!prompt.quote(props.session, text)) return false
    revealConversation()
    return true
  }
  const closePane = async () => {
    const owner = fileOwner()
    const pending = openDirty()
    if (pending.length > 0) {
      const confirmed = await confirmDialog(dialog, {
        title: "Close with unsaved changes?",
        message: `${pending.length} ${pending.length === 1 ? "file has" : "files have"} changes that have not been saved.`,
        confirmLabel: "Discard and close",
        danger: true,
      })
      if (!confirmed || !live || fileOwner() !== owner) return
      // Edits made while confirmation is open still need their own discard decision.
      setDirtyFiles((items) => items.filter((item) => !pending.includes(item)))
    }
    for (const id of pending) {
      const tab = fileTabs().find((item) => item.id === id)
      if (tab) discardFileDraft(tab.file.directory, tab.file.path, tab.file.scope, tab.file.sessionID, owner.server)
      uiStore.closeWorkTab(id)
    }
    uiStore.closeContext()
  }

  createEffect(
    on(key, () => {
      setWidth(initial())
      setExpanded(false)
    }),
  )
  createEffect(() => {
    if (!uiStore.rightPaneOpen()) setExpanded(false)
  })
  createEffect(() => {
    if (context() === "files") setSeen(true)
  })

  createEffect(() => {
    const request = workFocus()
    if (!request || request.project !== project() || request.session !== session()) return
    if (!uiStore.rightPaneOpen() || context() !== request.context) {
      requestWorkFocus(undefined)
      return
    }
    const origin = document.activeElement
    const id = requestAnimationFrame(() => {
      if (request !== workFocus()) return
      requestWorkFocus(undefined)
      // A click or keyboard navigation can beat this frame, especially while a
      // terminal starts. Keep the newer focus unless the overlay set it itself.
      const focus = document.activeElement
      if (focus && focus !== origin && focus !== document.body && !focus.hasAttribute("data-modal-initial-focus"))
        return
      if (frame.pane?.isConnected) focusWorkTab(frame.pane, request.context)
    })
    onCleanup(() => cancelAnimationFrame(id))
  })

  onMount(() => {
    const resize = () => {
      setNarrow(window.innerWidth < INLINE_PANE_BREAKPOINT)
      if (!frame.pane?.parentElement) setWorkspace(window.innerWidth)
    }
    window.addEventListener("resize", resize)
    onCleanup(() => {
      window.removeEventListener("resize", resize)
      frame.observer?.disconnect()
      frame.mutation?.disconnect()
    })
  })

  const observePane = (element: HTMLElement, retry = true) => {
    frame.observer?.disconnect()
    frame.mutation?.disconnect()
    frame.pane = element
    frame.sidebar = undefined
    const boundary = element.closest<HTMLElement>(".project-workspace-frame")
    if (!boundary) {
      if (retry && !element.isConnected) queueMicrotask(() => frame.pane === element && observePane(element, false))
      return
    }
    // Clamp against the complete project frame, but reserve the persistent
    // navigation rail before assigning space to conversation and inspector.
    // Observing the rail keeps the 420px conversation floor intact throughout
    // both collapse/expand transitions and manual sidebar resizing.
    const measure = () => {
      setWorkspace(boundary.clientWidth || window.innerWidth)
      setPersistentSidebar(frame.sidebar?.getBoundingClientRect().width || frame.sidebar?.clientWidth || 0)
    }
    const attachSidebar = () => {
      const next = boundary.querySelector<HTMLElement>(".project-workspace-frame__route .session-sidebar")
      if (frame.sidebar === next) {
        measure()
        return
      }
      if (frame.sidebar) frame.observer?.unobserve(frame.sidebar)
      frame.sidebar = next ?? undefined
      if (frame.sidebar) frame.observer?.observe(frame.sidebar)
      measure()
    }
    if (typeof ResizeObserver !== "undefined") {
      frame.observer = new ResizeObserver(measure)
      frame.observer.observe(boundary)
    }
    if (typeof MutationObserver !== "undefined") {
      frame.mutation = new MutationObserver(attachSidebar)
      frame.mutation.observe(boundary, { childList: true, subtree: true })
    }
    attachSidebar()
  }

  const resize = (next: number) => {
    setWidth(next)
    savePaneWidth(key(), next)
  }
  const splitEvenly = () => resize(equalPaneWidth(workspace(), persistentSidebar()))
  const preset = (value: Parameters<typeof presetPaneWidth>[0]) =>
    resize(presetPaneWidth(value, workspace(), persistentSidebar()))

  return (
    <RightPaneGate>
      <RightPaneFrame
        id={paneID}
        modal={uiStore.rightPaneOpen() && (narrow() || fullScreen())}
        mobile={uiStore.rightPaneOpen() && narrow()}
        stacked={false}
        expanded={fullScreen()}
        writing={writing()}
        width={paneWidth()}
        onClose={() => (writing() ? setWritingID(undefined) : expanded() ? setExpanded(false) : void closePane())}
        onPane={observePane}
      >
        <>
          <SelectionTools
            area=".session-right-pane"
            owner={JSON.stringify([project(), session(), uiStore.activeWorkTab()])}
            ask={quote}
          />
          <PaneResizer
            owner={key()}
            controls={paneID}
            disabled={narrow() || fullScreen() || !uiStore.rightPaneOpen()}
            width={paneWidth()}
            preferredWidth={width()}
            max={limit()}
            onResize={setWidth}
            onCommit={(next) => savePaneWidth(key(), next)}
            onReset={splitEvenly}
          />
          <div class="research-inspector__header" hidden={writing()} inert={writing()}>
            <Show
              when={uiStore.workTabs().length > 0}
              fallback={
                <div class="research-inspector__context">
                  <strong>{labels[context()]}</strong>
                </div>
              }
            >
              <WorkTabStrip
                tabs={uiStore.workTabs()}
                active={uiStore.activeWorkTab()}
                browserTitle={pageTitle()}
                onSelect={(id, focus) => {
                  uiStore.activateWorkTab(id)
                  if (focus && (context() === "visual" || context() === "sidechat")) {
                    requestWorkFocus({ project: project(), session: session(), context: context() })
                  }
                }}
                onClose={(id) => void closeWorkTab(id)}
                onReorder={uiStore.moveWorkTab}
              />
            </Show>
            <WorkMenu sessionID={visualSession()} />
            <div class="research-inspector__controls">
              <Show when={!narrow() && !expanded()}>
                <DropdownMenu placement="bottom-end">
                  <DropdownMenu.Trigger
                    class="research-inspector__control"
                    title="Workspace layout"
                    aria-label="Workspace layout"
                  >
                    <IconSplit size={16} strokeWidth={1.5} />
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content class="research-inspector__layout-menu">
                      <DropdownMenu.Item onSelect={splitEvenly}>
                        <DropdownMenu.ItemLabel>Equal split</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => preset("conversation")}>
                        <DropdownMenu.ItemLabel>Wider conversation</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => preset("inspector")}>
                        <DropdownMenu.ItemLabel>Wider inspector</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item onSelect={() => preset("default")}>
                        <DropdownMenu.ItemLabel>Reset width</DropdownMenu.ItemLabel>
                      </DropdownMenu.Item>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item onSelect={() => uiStore.closeContext()}>
                        <DropdownMenu.ItemLabel>Focus conversation</DropdownMenu.ItemLabel>
                        <DropdownMenu.ItemDescription>Keep files and tabs open</DropdownMenu.ItemDescription>
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu>
              </Show>
              <Show when={!narrow()}>
                <button
                  type="button"
                  class="research-inspector__control"
                  onClick={() => setExpanded((value) => !value)}
                  title={expanded() ? "Restore inspector" : "Open inspector full screen"}
                  aria-label={expanded() ? "Restore inspector" : "Open inspector full screen"}
                  aria-pressed={expanded()}
                >
                  <Show when={expanded()} fallback={<IconExpand size={16} strokeWidth={1.5} />}>
                    <IconCollapse size={16} strokeWidth={1.5} />
                  </Show>
                </button>
              </Show>
              <button
                type="button"
                class="research-inspector__control"
                onClick={() => (narrow() ? void closePane() : void closeWorkTab())}
                title={narrow() ? "Back to conversation" : "Close context"}
                aria-label={narrow() ? "Back to conversation" : "Close context"}
                data-modal-initial-focus={writing() ? undefined : true}
              >
                <Show when={narrow()} fallback={<IconX size={16} strokeWidth={1.5} />}>
                  <IconChevronLeft size={16} strokeWidth={1.5} />
                </Show>
              </button>
            </div>
          </div>
          <Suspense fallback={<InspectorLoading label={labels[context()]} />}>
            <FileWorkspace
              file={context() === "files" && uiStore.rightPaneOpen() ? uiStore.file() : undefined}
              writing={writing()}
              session={session() === "new" ? undefined : session()}
            >
              <For each={fileTabs()}>
                {(tab) => (
                  <div
                    aria-hidden={visibleFile(tab) ? undefined : "true"}
                    hidden={!visibleFile(tab)}
                    style={{
                      flex: 1,
                      "min-height": 0,
                      "min-width": 0,
                      display: visibleFile(tab) ? "flex" : "none",
                      "flex-direction": "column",
                    }}
                  >
                    <WritingMode.Provider
                      value={{
                        active: () => writing() && writingID() === tab.id,
                        toggle: () => setWritingID(writing() ? undefined : tab.id),
                      }}
                    >
                      <Show
                        when={!tab.file.external}
                        fallback={
                          <ExternalFileAccess
                            file={tab.file}
                            active={selectedFile(tab) && (context() === "files" || context() === "artifact")}
                            onClose={() => void closeWorkTab(tab.id)}
                          />
                        }
                      >
                        <FileView
                          directory={tab.file.directory}
                          path={tab.file.path}
                          scope={tab.file.scope ?? "project"}
                          sessionID={tab.file.sessionID ?? (session() === "new" ? undefined : session())}
                          subtitle={
                            tab.file.scope === "auto"
                              ? undefined
                              : tab.file.scope === "session" || tab.file.external
                                ? "Session files"
                                : "Project files"
                          }
                          active={selectedFile(tab) && (context() === "files" || context() === "artifact")}
                          onDirtyChange={(dirty) => markDirty(tab.id, dirty)}
                        />
                      </Show>
                    </WritingMode.Provider>
                  </div>
                )}
              </For>
            </FileWorkspace>
            <Show when={seen()}>
              <div
                data-component="files-context"
                aria-hidden={browser() ? undefined : "true"}
                style={{
                  flex: 1,
                  "min-height": 0,
                  "min-width": 0,
                  display: browser() ? "flex" : "none",
                  "flex-direction": "column",
                }}
              >
                <FilesPane />
              </div>
            </Show>
            <Show when={terminalSeen()}>
              <div
                data-component="terminal-context"
                aria-hidden={terminalVisible() ? undefined : "true"}
                hidden={!terminalVisible()}
                style={{
                  flex: 1,
                  "min-height": 0,
                  "min-width": 0,
                  display: terminalVisible() ? "flex" : "none",
                  "flex-direction": "column",
                }}
              >
                <TerminalSurface active={terminalVisible()} />
              </div>
            </Show>
            <Show when={visual && visualSeen() && visualSession()} keyed>
              {(sessionID) => {
                setVisualMounted(true)
                onCleanup(() => setVisualMounted(false))
                return (
                  <div
                    data-component="visual-context"
                    aria-hidden={visualVisible() ? undefined : "true"}
                    hidden={!visualVisible()}
                    style={{
                      flex: 1,
                      "min-height": 0,
                      "min-width": 0,
                      display: visualVisible() ? "flex" : "none",
                      "flex-direction": "column",
                    }}
                  >
                    <VisualPane
                      projectID={sdk.projectID}
                      bridge={visual!}
                      quote={quote}
                      sessionID={sessionID}
                      directory={sdk.directory}
                      sites={browserLinkSites(() => sdk.client.settings.browser)}
                      active={visualVisible()}
                      webBrowsing={async () => (await sdk.client.settings.browser.get()).data?.state.web !== false}
                      notice={{
                        dismissed: async () =>
                          (await sdk.client.settings.browser.get()).data?.state.noticeDismissed === true,
                        dismiss: async () => {
                          await updateBrowserSettings(
                            () => sdk.client.settings.browser,
                            (state) => (state.noticeDismissed ? undefined : { ...state, noticeDismissed: true }),
                          )
                        },
                      }}
                      openSettings={() =>
                        void import("@/components/dialog-settings").then(({ DialogSettings }) =>
                          dialog.show(() => <DialogSettings initial="browser" />),
                        )
                      }
                      t={language.t}
                      working={(sync.data.session_status?.[sessionID]?.type ?? "idle") !== "idle"}
                      send={local.model.current() ? (text) => sendFromComposer(sessionID, text) : undefined}
                    />
                  </div>
                )
              }}
            </Show>
            <Show
              when={
                context() === "tasks" ||
                uiStore.workTabs().some((tab) => tab.kind === "view" && tab.context === "tasks")
              }
            >
              <Show
                when={visualSession()}
                keyed
                fallback={
                  <Show when={context() === "tasks"}>
                    <p class="work-tab-empty">Start a chat to run background tasks.</p>
                  </Show>
                }
              >
                {(id) => (
                  <BackgroundTasks
                    active={context() === "tasks" && uiStore.rightPaneOpen()}
                    sessionID={id}
                    onNavigate={revealConversation}
                  />
                )}
              </Show>
            </Show>
            <Switch>
              <Match when={context() === "files" && uiStore.saved()}>
                {(current) => <StoredArtifactView artifact={current()} />}
              </Match>
              <Match when={context() === "changes"}>
                <ChangesPane sessionID={visualSession()} />
              </Match>
              <Match when={context() === "sidechat"}>
                <Show
                  when={visualSession()}
                  keyed
                  fallback={<p class="work-tab-empty">Start a chat to open a side conversation.</p>}
                >
                  {(id) => <SideChat sessionID={id} onNavigate={revealConversation} />}
                </Show>
              </Match>
              <Match when={context() === "kernels"}>
                <ComputeSurface />
              </Match>
              <Match when={context() === "references"}>
                <Show
                  keyed
                  when={session() !== "new" && session()}
                  fallback={
                    <div class="browser-references">
                      <h2>Browser references</h2>
                      <p>Start a conversation to review and save sources here.</p>
                    </div>
                  }
                >
                  {(id) => <BrowserReferences sessionID={id} />}
                </Show>
              </Match>
              <Match when={context() === "autoresearch"}>
                <AutoresearchPane />
              </Match>
            </Switch>
          </Suspense>
        </>
      </RightPaneFrame>
    </RightPaneGate>
  )
}

const WORK_TAB_DRAG = "text/openscience-work-tab"

/** The tab's label; with the workspace's translator, the Browser tab in the person's language. */
export const workTabLabel = (tab: WorkTab) => workTabText(tab)
export function workTabText(tab: WorkTab, t?: (key: "session.context.browser") => string) {
  if (tab.kind === "file") return tab.file.name
  if (tab.kind === "saved") return tab.artifact.title
  if (tab.context === "visual" && t) return t("session.context.browser")
  return labels[tab.context]
}

function workTabIcon(tab: WorkTab): JSX.Element {
  if (tab.kind === "saved") return <IconArchive size={16} strokeWidth={1.5} />
  if (tab.kind === "file")
    return <FileIcon node={{ path: tab.file.name, type: "file" }} class="right-pane-file-icon" aria-hidden="true" />
  if (tab.context === "tasks") return <IconClock size={16} />
  if (tab.context === "sidechat") return <IconMessageSquare size={16} />
  if (tab.context === "changes") return <IconEdit size={16} />
  if (tab.context === "files") return <IconFolder size={16} strokeWidth={1.5} />
  if (tab.context === "terminal") return <IconTerminal size={16} strokeWidth={1.5} />
  if (tab.context === "kernels") return <IconCpu size={16} strokeWidth={1.5} />
  if (tab.context === "references") return <IconBookOpen size={16} strokeWidth={1.5} />
  if (tab.context === "autoresearch") return <IconActivity size={16} strokeWidth={1.5} />
  if (tab.context === "visual") return <IconVisual size={16} strokeWidth={1.5} />
  return <IconArtifact size={16} strokeWidth={1.5} />
}

function WorkTabStrip(props: {
  tabs: WorkTab[]
  browserTitle?: string
  active: string | undefined
  onSelect: (id: string, focus?: boolean) => void
  onClose: (id: string) => void
  onReorder: (id: string, to: number) => void
}): JSX.Element {
  const language = useLanguage()
  const workTabLabel = (tab: WorkTab) => workTabText(tab, language.t)
  const website = (tab: WorkTab) =>
    tab.kind === "view" && tab.context === "visual" && props.active === tab.id ? props.browserTitle : undefined
  const tooltip = (tab: WorkTab) => {
    if (tab.kind === "file") return tab.file.path
    if (tab.kind === "saved") return tab.artifact.title
    const title = website(tab)
    return title ? workTabLabel(tab) + " · " + title : workTabLabel(tab)
  }
  let strip: HTMLElement | undefined

  const reveal = () => {
    strip?.querySelector<HTMLElement>('.inspector-tab-pair[data-active="true"]')?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    })
  }
  createEffect(
    on([() => props.active, () => props.browserTitle], ([active]) => {
      if (active) queueMicrotask(reveal)
    }),
  )
  onMount(() => {
    if (!strip) return
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    onCleanup(() => observer.disconnect())
  })

  return (
    <nav
      ref={strip}
      class="inspector-tabs"
      aria-label="Contextual work tabs"
      role="tablist"
      aria-orientation="horizontal"
    >
      <For each={props.tabs}>
        {(tab, index) => (
          <div
            class="inspector-tab-pair"
            title={tooltip(tab)}
            data-active={props.active === tab.id ? "true" : undefined}
            data-kind={tab.kind}
            role="presentation"
          >
            <button
              type="button"
              class="inspector-tab"
              role="tab"
              data-work-tab={tab.id}
              aria-label={workTabLabel(tab)}
              tabindex={props.active === tab.id ? 0 : -1}
              aria-selected={props.active === tab.id}
              data-active={props.active === tab.id ? "true" : undefined}
              draggable="true"
              onDragStart={(event) => {
                event.dataTransfer?.setData(WORK_TAB_DRAG, tab.id)
                if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
              }}
              onDragOver={(event) => {
                if (event.dataTransfer?.types.includes(WORK_TAB_DRAG)) event.preventDefault()
              }}
              onDrop={(event) => {
                const dragged = event.dataTransfer?.getData(WORK_TAB_DRAG)
                if (!dragged || dragged === tab.id) return
                event.preventDefault()
                props.onReorder(dragged, index())
              }}
              onClick={() => props.onSelect(tab.id, true)}
              onKeyDown={(event) => {
                if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                  event.preventDefault()
                  const target = event.currentTarget
                  props.onReorder(tab.id, index() + (event.key === "ArrowRight" ? 1 : -1))
                  // Moving a focused node in the DOM can return focus to the body.
                  if (document.activeElement === document.body) target.focus()
                  return
                }
                const target =
                  event.key === "Home"
                    ? props.tabs[0]
                    : event.key === "End"
                      ? props.tabs.at(-1)
                      : event.key === "ArrowLeft"
                        ? props.tabs[(index() - 1 + props.tabs.length) % props.tabs.length]
                        : event.key === "ArrowRight"
                          ? props.tabs[(index() + 1) % props.tabs.length]
                          : undefined
                if (!target) return
                event.preventDefault()
                const owner = event.currentTarget.closest(".inspector-tabs")
                props.onSelect(target.id)
                queueMicrotask(() =>
                  Array.from(owner?.querySelectorAll<HTMLElement>("[data-work-tab]") ?? [])
                    .find((item) => item.dataset.workTab === target.id)
                    ?.focus(),
                )
              }}
            >
              <span class="inspector-tab__icon" aria-hidden="true">
                {workTabIcon(tab)}
              </span>
              <span class="inspector-tab__name" dir="auto">
                {website(tab) ?? workTabLabel(tab)}
              </span>
            </button>
            <button
              type="button"
              class="inspector-tab__close"
              aria-label={`Close ${workTabLabel(tab)}`}
              onClick={() => props.onClose(tab.id)}
            >
              <IconX size={12} strokeWidth={1.5} />
            </button>
          </div>
        )}
      </For>
    </nav>
  )
}

function InspectorLoading(props: { label: string }): JSX.Element {
  return (
    <div
      data-component="inspector-loading"
      role="status"
      aria-live="polite"
      style={{ flex: 1, "min-height": 0, display: "grid", "place-items": "center" }}
    >
      <AtomLoader size={144} caption={`Loading ${props.label.toLowerCase()}`} />
    </div>
  )
}
