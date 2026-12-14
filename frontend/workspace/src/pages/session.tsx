import { SessionReviewAction } from "@/artifacts/SessionReviewDialog"
import { delegatedAssignment } from "./session-delegation"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  useContext,
  type JSX,
} from "solid-js"
import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { SessionTurn } from "@synsci/ui/session-turn"
import { IconButton } from "@synsci/ui/icon-button"
import { Bookmark, createBookmarks, SessionOutline } from "./session-outline"
import { promptText, type Entry } from "./session-reading"
import { isContinuationCarrier } from "@synsci/ui/session-turn-carrier"
import { createAutoScroll } from "@synsci/ui/hooks"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { useLayout } from "@/context/layout"
import { usePrompt } from "@/context/prompt"
import { useServer } from "@/context/server"
import { usePlatform } from "@/context/platform"
import { useTerminal } from "@/context/terminal"
import { PromptInput } from "@/components/prompt-input"
import { AsciiSpinner } from "@/atlas/shared/AsciiSpinner"
import { AtomLoader } from "@synsci/ui/atom-loader"
import { PaneResizer } from "@/atlas/PaneResizer"
import { AppHeader } from "@/atlas/AppHeader"
import { FONT_SANS } from "@/styles/tokens"
import { uiStore } from "@/atlas/store/ui"
import { requestWorkFocus } from "@/atlas/work-focus"
import { WorkMenu } from "@/atlas/WorkMenu"
import { useGlobalKeys } from "@/atlas/useGlobalKeys"
import { useDialog } from "@synsci/ui/context/dialog"
import { DropdownMenu } from "@synsci/ui/dropdown-menu"
import { useCommand, type CommandOption } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { confirmDialog } from "@/atlas/dialogs"
import { DialogGitHubPublication } from "@/components/dialog-github-publication"
import { DialogSettings } from "@/components/dialog-settings"
import { DialogImportSession, type ImportResult } from "@/components/dialog-import-session"
import { describeCounts, takeImportFlag } from "@/components/project-import"
import {
  contextNeedsSession,
  SessionSidebarActions,
  SidebarAction,
  type SessionContext,
} from "@/pages/session-sidebar-action"
import { DisconnectedPanel } from "@/atlas/DisconnectedPanel"
import { CommandPalette } from "@/atlas/CommandPalette"
import { HelpOverlay } from "@/atlas/HelpOverlay"
import { ToastContainer } from "@/atlas/Toast"
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconHome,
  IconPlus,
  IconDownload,
  IconSearch,
  IconSettings,
  IconMessageSquare,
  IconMoreH,
  IconPin,
  IconPinFilled,
  IconArchive,
  IconShield,
  IconSplit,
  IconRefresh,
  IconX,
} from "@/atlas/shared/Icon"
import { StatusDot } from "@/atlas/shared/StatusDot"
import { IconTrash } from "@/atlas/shared/Icon"
import { toast } from "@/atlas/Toast"
import { closedTabs } from "@/atlas/store/closed-tabs"
import { createSessionTabs, SessionTabsContext } from "@/atlas/store/sessionTabs"
import { sideChatTitle } from "@/atlas/side-chat"
import { terminalEndpointAvailable } from "@/atlas/terminal-endpoint"
import { productPreferences, type ProductPreferences } from "@/context/product-preferences"
import { projectColor, projectInk, type ProjectColor } from "@/atlas/project-color"
import { SIDEBAR_WIDTH, clampSidebarWidth, readSidebar, saveSidebar } from "@/pages/session-sidebar-size"
import { URLS } from "@/config/urls"
import { workspacePath } from "@/config/base-path"
import { SessionTabStrip, sessionTabID, type SessionTabItem } from "@/pages/session-tabs"
import { sessionUnavailable } from "@/pages/session-availability"
import { publicContextAvailable, sanitizePublicContexts } from "@/pages/public-contexts"
import { useExecutionAuthority } from "@/atlas/use-execution-authority"
import { sessionEntryTarget } from "@/pages/session-entry"
import { shouldConfirmUndo, undoPreview, undoSummary, type UndoPreview } from "@/pages/session-undo"
import { SessionContextUsage } from "@/components/session-context-usage"
import { createTraceExpansion } from "@/pages/session-trace"
import { estimate, latestContext, type ContextEstimate, type ContextSample } from "@/pages/session-context"
import "./session-header.css"
import "./session-undo.css"
import "./session-empty.css"
import "../components/chat-surface.css"

type SyncSession = ReturnType<typeof useSync>["data"]["session"][number]
type RevertInfo = NonNullable<SyncSession["revert"]> & { turns?: number; files?: string[] }

function requestError(error: unknown) {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: { message?: string } }).data
    if (data?.message) return data.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Session page — new visual identity (Synthetic Sciences wordmark + sessions
 * sidebar + conversation workspace + contextual files and research pane) wrapping
 * the unchanged openscience backend chat (SessionTurn rendering, PromptInput,
 * real SSE streaming, sub-task delegation, tool calls, TODOs, diff cards).
 */
export default function Page(): JSX.Element {
  const params = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const layout = useLayout()
  const prompt = usePrompt()
  const terminal = useTerminal()
  const server = useServer()
  const platform = usePlatform()
  const settings = useSettings()
  const dialog = useDialog()
  const [creating, setCreating] = createSignal(false)
  const pending: { value?: Promise<string | undefined>; context?: SessionContext } = {}
  const [mobileSessionsOpen, setMobileSessionsOpen] = createSignal(false)
  const [undoOperation, setUndoOperation] = createSignal<
    { type: "confirm" | "undo"; messageID: string } | { type: "restore" } | undefined
  >()
  const [rail, setRail] = createStore(readSidebar(sdk.scope))
  createEffect(
    on(
      () => sdk.scope,
      (scope) => setRail(readSidebar(scope)),
      { defer: true },
    ),
  )
  const [sessionListReady, setSessionListReady] = createSignal<string>()
  const sessionTabs = useContext(SessionTabsContext) ?? createSessionTabs()
  const hydration = new Map<string, Promise<void>>()
  const prewarmed = new Set<string>()
  // A transcript that failed to load must say so instead of posing as a new,
  // empty conversation.
  const [loadFailure, setLoadFailure] = createSignal<{ id: string; message: string }>()
  // The transcript of the session being entered is still on its way. Until it
  // lands the conversation shows the loader instead of posing as a new, empty one.
  const [opening, setOpening] = createSignal<string>()

  const hydrateSession = (id: string) => {
    const pending = hydration.get(id)
    if (pending) return pending
    // The global event stream cannot replay parts emitted while this route was
    // inactive. Reconcile the active transcript once on every route entry;
    // ordinary/background sync calls retain their cache fast path.
    const request = sync.session.sync(id, { refresh: true }).finally(() => hydration.delete(id))
    hydration.set(id, request)
    return request
  }

  const discardUnavailableSession = (id: string, error: unknown) => {
    if (!sessionUnavailable(error)) return false
    prewarmed.delete(id)
    const target = sessionTabs.close(id)
    if (params.id === id) {
      toast.error("Session is no longer available")
      navigate(target ? `/${params.dir}/session/${target}` : `/${params.dir}/session/new`, { replace: true })
    }
    return true
  }

  createEffect(
    on(
      () => server.url,
      (url) => {
        productPreferences.sync({ show_trace: false, atlas_enabled: false, show_local_models: true })
        if (!url) return
        const endpoint = `${url.replace(/\/$/, "")}/settings/preferences`
        void (platform.fetch ?? fetch)(endpoint)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error("Preferences unavailable"))))
          .then((preferences: ProductPreferences) => productPreferences.sync(preferences))
          .catch(() => productPreferences.sync({ show_trace: false, atlas_enabled: false, show_local_models: true }))
      },
    ),
  )

  createEffect(on(uiStore.scope, () => sanitizePublicContexts(uiStore)))

  function newSession() {
    if (params.id === "new") {
      prompt.reset()
      return
    }
    navigate(`/${params.dir}/session/new`)
  }

  async function ensureSession() {
    if (!params.id) return
    if (params.id !== "new") return params.id
    const context = uiStore.context()
    if (contextNeedsSession(context as SessionContext)) {
      pending.context = context as SessionContext
    }
    if (pending.value) return pending.value
    setCreating(true)
    const task = sdk.client.session
      .create()
      .then((res) => {
        const data = res.data
        const id = data?.id
        if (!id) return
        const context = pending.context
        if (context) {
          uiStore.activateScope(sdk.scope, id)
          uiStore.openContext(context)
        }
        navigate(`/${params.dir}/session/${id}`)
        return id
      })
      .catch(() => undefined)
      .finally(() => {
        pending.value = undefined
        pending.context = undefined
        setCreating(false)
      })
    pending.value = task
    return task
  }

  const openContext = (context: SessionContext) => {
    if (!publicContextAvailable(context)) return
    uiStore.openContext(context)
    if (contextNeedsSession(context) && params.id === "new") {
      void ensureSession().then((id) => {
        if (id && uiStore.context() === context) requestWorkFocus({ project: sdk.scope, session: id, context })
      })
      return
    }
    requestWorkFocus({ project: sdk.scope, session: params.id ?? "new", context })
  }

  async function deleteSession(sessionID: string) {
    const ok = await confirmDialog(dialog, {
      title: "Delete this session?",
      message: "This removes the conversation and its session workspace. Saved Results stay available.",
      confirmLabel: "Delete session",
      danger: true,
    })
    if (!ok) return
    // Capture the next-active id BEFORE the optimistic splice so we
    // know where to navigate.
    const active = params.id === sessionID
    const next = sessions().find((s) => s.id !== sessionID)?.id
    try {
      await sync.session.delete(sessionID)
      // Its visual page and the folders that page could read go with it.
      void platform.visual?.control(sessionID, "forget").catch(() => undefined)
      const open = sessionTabs.close(sessionID)
      toast.info("Session deleted")
      if (active) {
        const target = open ?? next
        navigate(target ? `/${params.dir}/session/${target}` : `/${params.dir}/session/new`)
      }
    } catch (error: unknown) {
      console.error("session.delete failed", error)
      toast.error("Could not delete session", error instanceof Error ? error.message : String(error))
    }
  }

  async function renameSession(sessionID: string, title: string): Promise<boolean> {
    const trimmed = title.trim()
    if (!trimmed) return false
    try {
      await sync.session.rename(sessionID, trimmed)
      return true
    } catch (error: unknown) {
      console.error("session.rename failed", error)
      toast.error("Could not rename session", error instanceof Error ? error.message : String(error))
      return false
    }
  }

  async function pinSession(sessionID: string, pinned: boolean) {
    await sync.session.pin(sessionID, pinned).catch((error: unknown) => {
      toast.error("Could not update pin", error instanceof Error ? error.message : String(error))
    })
  }

  async function archiveSession(sessionID: string) {
    const active = params.id === sessionID
    const next = sessions().find((session) => session.id !== sessionID)?.id
    try {
      await sync.session.archive(sessionID)
      await sync.session.fetch(50)
      const open = sessionTabs.close(sessionID)
      toast.success("Session archived", "Archived sessions remain available from project search.")
      if (!active) return
      const target = open ?? next
      navigate(target ? `/${params.dir}/session/${target}` : `/${params.dir}/session/new`)
    } catch (error: unknown) {
      console.error("session.archive failed", error)
      toast.error("Could not archive session", error instanceof Error ? error.message : String(error))
    }
  }

  async function restoreSession(sessionID: string) {
    try {
      await sdk.client.session.update({ sessionID, time: { archived: 0 } })
      await sync.session.fetch(50)
      toast.success("Session restored")
    } catch (error: unknown) {
      console.error("session.restore failed", error)
      toast.error("Could not restore session", error instanceof Error ? error.message : String(error))
    }
  }

  // A project just created with "Import Claude Code and Codex conversations" ticked.
  createEffect(() => {
    const projectID = params.dir
    if (!projectID || !takeImportFlag(projectID, location.search)) return
    navigate(workspacePath(location.pathname) + location.hash, { replace: true })
    void sdk.client.session
      .importProject({}, { throwOnError: true })
      .then(async (response) => {
        await sync.session.fetch(50)
        toast.success("Imported Claude Code and Codex conversations", describeCounts(response.data.counts))
      })
      .catch((error: unknown) => toast.error("Could not import conversations", requestError(error)))
  })

  async function openImported(result: ImportResult) {
    try {
      await sync.session.fetch(1)
      sessionTabs.open(result.sessionID)
      navigate(`/${params.dir}/session/${result.sessionID}`)
      if (result.folderMissing)
        toast.success("Conversation imported", "Its original folder is not available, so it uses the normal workspace.")
    } catch (error: unknown) {
      console.error("session.import open failed", error)
      toast.error("Could not open the imported session", error instanceof Error ? error.message : String(error))
    }
  }

  const bookmarks = createBookmarks()
  const [fork, setFork] = createStore<{ draft?: { scope: string; id: string; text: string }; busy: boolean }>({
    busy: false,
  })
  createEffect(() => {
    const draft = fork.draft
    if (!draft || draft.scope !== sdk.scope || draft.id !== params.id || !prompt.ready()) return
    setFork("draft", undefined)
    if (prompt.dirty()) return
    prompt.set([{ type: "text", content: draft.text, start: 0, end: draft.text.length }], draft.text.length)
    requestAnimationFrame(() => {
      if (draft.scope !== sdk.scope || draft.id !== params.id) return
      conversationPanelElement?.querySelector<HTMLElement>('[data-component="prompt-input"]')?.focus()
    })
  })

  async function forkSession(messageID?: string, edit?: string) {
    const sessionID = params.id
    const scope = sdk.scope
    if (!sessionID || sessionID === "new" || fork.busy) return
    setFork("busy", true)
    try {
      const forked = await sdk.client.session.fork({ sessionID, messageID }).then((response) => response.data)
      if (!forked?.id) throw new Error("The new session was not returned by the server.")
      if (sdk.scope !== scope) return
      await sync.session.fetch(1)
      if (sdk.scope !== scope || sessionID !== params.id) return
      if (edit) setFork("draft", { id: forked.id, scope, text: edit })
      sessionTabs.open(forked.id)
      navigate(`/${params.dir}/session/${forked.id}`)
      toast.success(
        "Session forked",
        edit
          ? "Edit your message before sending. Reattach any files you need."
          : "Continue independently from the selected turn.",
      )
    } catch (error: unknown) {
      console.error("session.fork failed", error)
      toast.error("Could not fork session", error instanceof Error ? error.message : String(error))
    } finally {
      setFork("busy", false)
    }
  }

  function toggleSessions() {
    setRail("collapsed", !rail.collapsed)
    saveSidebar(sdk.scope, rail)
  }

  // Force-load the session list into the sync store every time we land
  // on a project. sync.session.fetch() calls session.list AND reconciles
  // the result into the per-directory store; the raw SDK call alone
  // doesn't.
  createEffect(
    on(
      () => params.dir,
      () => {
        const scope = sdk.scope
        setSessionListReady(undefined)
        ;(async () => {
          try {
            await sync.session.fetch(50)
            if (sdk.scope === scope) setSessionListReady(scope)
          } catch {}
        })()
      },
    ),
  )

  // A bare /<project>/session route means "resume this project", not "start
  // new research". Wait for the project session list before resolving so a
  // cold load cannot briefly manufacture and activate a blank session.
  createEffect(() => {
    if (params.id !== undefined) return
    const scope = sdk.scope
    if (sessionListReady() !== scope) return
    const target = sessionEntryTarget(sync.data.session, sessionTabs.active())
    navigate(`/${params.dir}/session/${target}${location.search}${location.hash}`, { replace: true })
  })

  // When the active session id changes, hydrate that session's messages
  // (and parts) into the store. Without this the chat panel shows blank
  // when you click an existing session — sync.session.sync() pulls the
  // backend's stored messages in.
  createEffect(
    on(
      () => params.id,
      (id) => {
        if (!id || id === "new") return
        setLoadFailure(undefined)
        setOpening(id)
        ;(async () => {
          try {
            await hydrateSession(id)
          } catch (error) {
            if (discardUnavailableSession(id, error)) return
            setLoadFailure({ id, message: error instanceof Error ? error.message : String(error) })
          } finally {
            setOpening((current) => (current === id ? undefined : current))
          }
        })()
      },
    ),
  )

  // Hydrate child (sub-agent) sessions of the active session regardless of
  // which right-pane tab is open, so the inline turn status and back-to-parent
  // navigation populate immediately and survive a reload.
  const hydratedChildren = new Set<string>()
  createEffect(() => {
    const id = params.id
    if (!id || id === "new") return
    for (const child of sync.data.session) {
      if (child.parentID !== id || hydratedChildren.has(child.id)) continue
      hydratedChildren.add(child.id)
      void sync.session.sync(child.id).catch(() => {})
    }
  })

  const project = createMemo(() => sync.project)
  const projectName = () => {
    const configured = project()?.name?.trim()
    if (configured) return configured
    const p = projectPath()
    const segs = p.split("/").filter(Boolean)
    return segs[segs.length - 1] ?? p
  }
  const projectPath = () => sdk.directory
  const named = (session: SyncSession) => {
    const title = sideChatTitle(session, sync.session.get)
    return title === session.title ? session : { ...session, title }
  }
  const sessions = createMemo<SyncSession[]>(() =>
    [...sync.data.session]
      .filter((s) => !s.parentID && !s.time?.archived)
      .sort(
        (a, b) =>
          Number(Boolean(b.time?.pinned)) - Number(Boolean(a.time?.pinned)) ||
          (b.time?.pinned ?? 0) - (a.time?.pinned ?? 0) ||
          (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
      )
      .map(named),
  )
  const archivedSessions = createMemo<SyncSession[]>(() =>
    [...sync.data.session]
      .filter((session) => !session.parentID && Boolean(session.time?.archived))
      .toSorted((a, b) => (b.time?.archived ?? 0) - (a.time?.archived ?? 0))
      .map(named),
  )

  createEffect(
    on(
      () => [sdk.scope, params.id] as const,
      ([scope, id]) => {
        sessionTabs.activateProject(scope)
        if (!id || id === "new") return
        sessionTabs.open(id)
      },
    ),
  )

  createEffect(() => {
    const id = params.id
    if (!id || id === "new") return
    sessionTabs.setDraft(id, prompt.dirty())
  })

  createEffect(() => {
    const id = params.id
    if (!id || id === "new") return
    const updated = sessions().find((session) => session.id === id)?.time?.updated ?? 0
    if (!updated) return
    sessionTabs.markRead(id, updated)
  })

  const openSessions = createMemo<SessionTabItem[]>(() => {
    const tabs = sessionTabs.tabs().map((id) => {
      const session = sessions().find((item) => item.id === id)
      const updated = session?.time?.updated ?? 0
      return {
        id,
        title: session?.title?.trim() || "Session",
        working: Boolean(sync.data.session_status?.[id] && sync.data.session_status[id].type !== "idle"),
        dirty: sessionTabs.dirty(id),
        unread: sessionTabs.unread(id, updated),
        editable: true,
        closable: true,
        reorderable: true,
      }
    })
    if (params.id === undefined || params.id !== "new") return tabs
    return [
      ...tabs,
      {
        id: "new",
        title: "New session",
        working: false,
        dirty: prompt.dirty(),
        unread: false,
        editable: false,
        closable: tabs.length > 0,
        reorderable: false,
      },
    ]
  })

  const closed = createMemo(() =>
    closedTabs.next(sdk, (tab) => {
      if (tab.kind === "session") {
        if (tab.id === "new") return params.id !== "new"
        const session = sync.session.get(tab.id)
        return !!session && !session.time.archived && !sessionTabs.tabs().includes(tab.id)
      }
      if (tab.kind === "view" && !publicContextAvailable(tab.context)) return false
      return !uiStore.workTabs().some((open) => open.id === tab.id)
    }),
  )

  const reopen = () => {
    const tab = closed()
    if (!tab) return
    closedTabs.forget(tab)
    if (tab.kind === "session") {
      if (tab.id !== "new") {
        sessionTabs.open(tab.id)
        sessionTabs.move(tab.id, tab.index)
      }
      navigate(`/${params.dir}/session/${tab.id}`)
      return
    }
    if (tab.kind === "file") uiStore.openFile(tab.file.directory, tab.file.path, tab.file)
    if (tab.kind === "saved") uiStore.openSaved(tab.artifact)
    if (tab.kind === "view") openContext(tab.context)
    uiStore.moveWorkTab(tab.id, tab.index)
  }

  const closeSessionTab = (id: string) => {
    closedTabs.remember(sdk, { kind: "session", id, index: openSessions().findIndex((tab) => tab.id === id) })
    if (id === "new") {
      const target = sessionTabs.active() ?? sessionTabs.tabs().at(-1)
      if (target) navigate(`/${params.dir}/session/${target}`)
      return target ?? "new"
    }
    const target = sessionTabs.close(id)
    if (params.id !== id) return params.id ?? sessionTabs.active() ?? "new"
    navigate(target ? `/${params.dir}/session/${target}` : `/${params.dir}/session/new`)
    return target ?? "new"
  }

  const messages = createMemo(() => (params.id ? (sync.data.message[params.id] ?? []) : []))
  // Runtime continuations (a background worker's completion, a harness nudge)
  // are user messages nobody typed; they extend the turn before them rather
  // than opening one, so they never get a turn card of their own.
  const opensTurn = (message: (typeof sync.data.message)[string][number]) =>
    message.role === "user" && !isContinuationCarrier(message, sync.data.part[message.id])
  const lastUserMessage = createMemo(() => {
    const ms = messages()
    for (let i = ms.length - 1; i >= 0; i--) if (opensTurn(ms[i])) return ms[i]
  })
  // A SessionTurn renders nothing for an assistant message — it only renders
  // when handed a user message, gathering that turn's assistant replies itself.
  // So render exactly one turn per user message; iterating every message made
  // each of the (often hundreds of) assistant messages paint an empty turn plus
  // a divider, which stacked up as faint horizontal lines down the chat and
  // bloated the DOM (slowing the reflow when the right pane opens).
  // When the session is in a reverted state, turns at or past the revert point
  // stay hidden until the user restores them or sends a new message (which
  // makes the revert permanent server-side).
  const activeSession = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  createEffect(() => {
    const parent = activeSession()?.parentID
    if (parent) void sync.session.sync(parent).catch(() => {})
  })
  const assignment = createMemo(() => {
    const session = activeSession()
    return delegatedAssignment(session, sync.data.message[session?.parentID ?? ""] ?? [], sync.data.part)
  })
  const childSessions = createMemo(() => {
    const parent = activeSession()?.parentID
    if (!parent) return []
    return sync.data.session
      .filter((session) => session.parentID === parent)
      .toSorted((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0) || a.id.localeCompare(b.id))
  })
  const childIndex = createMemo(() => childSessions().findIndex((session) => session.id === params.id))
  const previousChild = createMemo(() => {
    const index = childIndex()
    if (index <= 0) return
    return childSessions()[index - 1]
  })
  const nextChild = createMemo(() => {
    const index = childIndex()
    if (index < 0 || index >= childSessions().length - 1) return
    return childSessions()[index + 1]
  })
  const revertInfo = createMemo(() => activeSession()?.revert as RevertInfo | undefined)
  onMount(() => {
    const onOpenContext = (event: Event) => {
      const context = (event as CustomEvent).detail?.context
      if (
        !(
          [
            "files",
            "terminal",
            "kernels",
            "autoresearch",
            "references",
            "visual",
            "changes",
            "sidechat",
            "tasks",
          ] as SessionContext[]
        ).includes(context)
      )
        return
      openContext(context)
    }
    document.addEventListener("openscience:open-context", onOpenContext)
    onCleanup(() => {
      document.removeEventListener("openscience:open-context", onOpenContext)
    })
  })
  const turnMessages = createMemo(() => {
    const revertID = revertInfo()?.messageID
    return messages().filter((m) => opensTurn(m) && (!revertID || m.id < revertID))
  })
  const sessionStatus = createMemo(() =>
    params.id ? (sync.data.session_status?.[params.id] as { type?: string } | undefined)?.type : undefined,
  )
  const sessionBusy = () => {
    const status = sessionStatus()
    return Boolean(status && status !== "idle")
  }
  // Live pre-call context estimate per session from `session.context`, so the header
  // count moves during the first-token wait instead of only after the turn completes.
  // Each one is anchored to the newest stored message, so a later turn or compaction
  // summary supersedes it by id rather than by comparing the client's clock to the server's.
  const [estimates, setEstimates] = createSignal<Record<string, ContextEstimate>>({})
  const contextSubscription = sdk.event.on("session.context", (event) => {
    const id = event.properties.sessionID
    const stored = sync.data.message[id] ?? []
    // The headline counts the whole request the provider caches, not only the
    // message log: budget.total adds the tool-definition schemas and prompt
    // overhead sent every turn, so the estimate matches the cache-read the
    // finished turn reports instead of jumping when it settles. The difference
    // is shown as its own "Tool definitions" bucket so the breakdown reconciles.
    const composed = event.properties.total
    const assembled = event.properties.budget?.total ?? composed
    const definitions = event.properties.tokens.definitions ?? Math.max(0, assembled - composed)
    setEstimates((current) => ({
      ...current,
      [id]: estimate(stored, assembled, {
        total: assembled,
        tokens: { ...event.properties.tokens, definitions },
      }),
    }))
  })
  onCleanup(contextSubscription)
  const contextSample = createMemo(() => {
    const id = params.id
    if (!id || id === "new") return undefined
    return latestContext(messages(), estimates()[id])
  })
  // A message is a compaction boundary when it carries a `compaction` part.
  const compactionPart = (id: string) => (sync.data.part[id] ?? []).find((part) => part.type === "compaction")
  const hasCompactionPart = (id: string) => Boolean(compactionPart(id))
  const compactionSummary = (id: string) => {
    const assistant = messages().find((message) => message.role === "assistant" && message.parentID === id)
    if (!assistant) return undefined
    return (sync.data.part[assistant.id] ?? []).find((part) => part.type === "text")?.text
  }
  // While compacting, an inline loader replaces the divider on the compaction
  // message currently being summarized (the most recent one). Once compaction
  // finishes the status leaves "compacting" and it becomes the "context
  // compacted" divider; older boundaries always render as dividers.
  const compactingMessageId = createMemo(() => {
    if (sessionStatus() !== "compacting") return undefined
    const msgs = turnMessages()
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (hasCompactionPart(msgs[i].id)) return msgs[i].id
    }
    return undefined
  })
  const revertedCount = createMemo(() => {
    const revertID = revertInfo()?.messageID
    if (!revertID) return 0
    return messages().filter((m) => opensTurn(m) && m.id >= revertID).length
  })
  const revertedPreview = createMemo<UndoPreview>(() => ({
    turns: revertInfo()?.turns ?? revertedCount(),
    files: revertInfo()?.files ?? [],
  }))
  const undoing = (messageID: string) => {
    const operation = undoOperation()
    return operation?.type === "undo" && operation.messageID === messageID
  }

  const nextTurnID = (messageID: string) => {
    const turns = turnMessages()
    const index = turns.findIndex((message) => message.id === messageID)
    return index >= 0 ? turns[index + 1]?.id : undefined
  }

  const revertTo = async (messageID: string) => {
    const id = params.id
    if (!id || undoOperation()) return
    if (sessionBusy()) {
      toast.info("Undo available when this response finishes")
      return
    }
    const preview = undoPreview(messages(), sync.data.part, messageID, projectPath())
    setUndoOperation({ type: "confirm", messageID })
    try {
      if (shouldConfirmUndo(preview)) {
        const ok = await confirmDialog(dialog, {
          title: "Undo from here?",
          message: (
            <div class="session-undo-preview">
              <p>
                <strong>{undoSummary(preview)}</strong> will be hidden and its file changes rolled back. You can restore
                everything until you send another message.
              </p>
              <Show when={preview.files.length > 0}>
                <ul class="session-undo-preview__files" aria-label="Files that will be rolled back">
                  <For each={preview.files.slice(0, 6)}>{(file) => <li title={file}>{file}</li>}</For>
                  <Show when={preview.files.length > 6}>
                    <li class="session-undo-preview__more">+{preview.files.length - 6} more</li>
                  </Show>
                </ul>
              </Show>
            </div>
          ),
          confirmLabel: "Undo",
        })
        if (!ok) return
      }
      setUndoOperation({ type: "undo", messageID })
      const result = await sync.session.revert(id, messageID)
      const applied = {
        turns: result?.turns ?? preview.turns,
        files: result?.files ?? preview.files,
      }
      toast.success("Undone", `${undoSummary(applied)} rolled back. Restore remains available below the conversation.`)
    } catch (error: unknown) {
      toast.error("Undo failed", requestError(error))
    } finally {
      setUndoOperation(undefined)
    }
  }

  const restoreRevert = async () => {
    const id = params.id
    if (!id || undoOperation()) return
    if (sessionBusy()) {
      toast.info("Restore available when this response finishes")
      return
    }
    setUndoOperation({ type: "restore" })
    try {
      await sync.session.unrevert(id)
      toast.success("Undo restored", `${undoSummary(revertedPreview())} restored.`)
    } catch (error: unknown) {
      toast.error("Restore failed", requestError(error))
    } finally {
      setUndoOperation(undefined)
    }
  }

  // Undo/redo were orphaned when the chat surface was reskinned — revertTo()
  // had no trigger. Re-expose them as first-class commands (palette + /undo,
  // /redo slash) so undo works again. Undo reverts the last turn; redo restores
  // a pending revert until the next message makes it permanent.
  const commands = useCommand()
  const language = useLanguage()
  const showTerminal = () => {
    if (uiStore.context() === "terminal" && uiStore.open()) return
    openContext("terminal")
  }
  // Native session commands (/compact, /status, ...) reuse the last turn's effort and
  // delegation so the palette and the slash menu behave alike.
  const sessionCommand = (sessionID: string, name: string) => {
    const last = lastUserMessage()
    const request = {
      sessionID,
      command: name,
      arguments: "",
      effort: last?.role === "user" ? (last.effort ?? "normal") : "normal",
      delegation: last?.role === "user" ? (last.delegation ?? true) : true,
    } satisfies Parameters<typeof sdk.client.session.command>[0] & {
      effort: "normal" | "ultra"
      delegation: boolean
    }
    void sdk.client.session.command(request).catch((error: unknown) => {
      console.error(`${name} failed`, error)
      toast.error(`Could not run /${name}`, requestError(error))
    })
  }
  commands.register(() => {
    const id = params.id
    const list: CommandOption[] = []
    list.push(
      {
        id: "workspace.reopen",
        title: "Reopen closed tab",
        description: "Restore the last closed conversation or side tab in this project",
        category: "Navigation",
        disabled: !closed(),
        onSelect: reopen,
      },
      {
        id: "session.new",
        title: "New session",
        description: "Start a chat in this project",
        category: "Session",
        onSelect: newSession,
      },
      {
        id: "project.files",
        title: "Open project files",
        description: "Browse, preview, and edit files in this project",
        category: "Project",
        onSelect: () => openContext("files"),
      },
      {
        id: "project.compute",
        title: "Open project compute",
        description: "View local executions, live runtimes, and remote jobs",
        category: "Project",
        onSelect: () => openContext("kernels"),
      },
      {
        id: "session.changes",
        title: "Open changes",
        description: "Review files changed in this conversation",
        category: "Session",
        onSelect: () => openContext("changes"),
      },
      {
        id: "session.sidechat",
        title: "Open side chat",
        description: "Ask a separate question beside this conversation",
        category: "Session",
        onSelect: () => openContext("sidechat"),
      },
      {
        id: "session.tasks",
        title: "Open background tasks",
        description: "Inspect running and finished agents",
        category: "Session",
        onSelect: () => openContext("tasks"),
      },
      ...(publicContextAvailable("visual")
        ? [
            {
              id: "session.browser",
              title: language.t("session.context.browser.open"),
              description: language.t("session.context.browser.detail"),
              category: "Session",
              onSelect: () => openContext("visual"),
            },
          ]
        : []),
      // Desktop app only, like the sidebar's entry.
      ...(publicContextAvailable("references")
        ? [
            {
              id: "session.browser-references",
              title: "Open browser references",
              description: "Review a public article and save a passage to this conversation",
              category: "Session",
              onSelect: () => openContext("references"),
            },
          ]
        : []),
      {
        id: "project.autoresearch",
        title: "Open project autoresearch",
        description: "Studies that hill-climb a metric, with their runs and charts",
        category: "Project",
        onSelect: () => openContext("autoresearch"),
      },
      {
        id: "settings.open",
        title: "Open settings",
        description: "Configure models, capabilities, runtime, and the app",
        category: "Application",
        onSelect: () => dialog.show(() => <DialogSettings />),
      },
      {
        id: "project.home",
        title: "Back to projects",
        description: "Return to the projects home",
        category: "Navigation",
        onSelect: () => navigate("/"),
      },
      {
        id: "documentation.open",
        title: "Open documentation",
        description: "Read the OpenScience documentation",
        category: "Help",
        onSelect: () => platform.openLink(URLS.docs),
      },
      {
        id: "terminal.toggle",
        title: language.t("command.terminal.toggle"),
        description: "Open or close the project terminal",
        category: language.t("command.category.terminal"),
        onSelect: () => openContext("terminal"),
      },
      {
        id: "terminal.new",
        title: language.t("command.terminal.new"),
        description: language.t("command.terminal.new.description"),
        category: language.t("command.category.terminal"),
        disabled: !terminalEndpointAvailable(sdk.url) || !id || id === "new",
        onSelect: () => {
          showTerminal()
          void terminal.new().catch((cause: unknown) => {
            toast.error("Could not start terminal", cause instanceof Error ? cause.message : String(cause))
          })
        },
      },
    )
    if (!id || id === "new") return list
    const last = lastUserMessage()
    if (last && !revertInfo()) {
      list.push({
        id: "session.undo",
        title: language.t("command.session.undo"),
        description: language.t("command.session.undo.description"),
        category: language.t("command.category.session"),
        disabled: sessionBusy(),
        onSelect: () => void revertTo(last.id),
      })
    }
    if (revertInfo()) {
      list.push({
        id: "session.redo",
        title: language.t("command.session.redo"),
        description: language.t("command.session.redo.description"),
        category: language.t("command.category.session"),
        disabled: sessionBusy(),
        onSelect: () => void restoreRevert(),
      })
    }
    const action = (name: string, title: string, description: string) => ({
      id: `session.${name}`,
      title,
      description,
      category: language.t("command.category.session"),
      slash: name,
      onSelect: () => sessionCommand(id, name),
    })
    list.push(
      action("stop", "Stop active work", "Stop the active response in this session"),
      action("compact", "Compact conversation", "Summarize the conversation so far to free up context"),
      action("handoff", "Write handoff & compact", "Save a resumable handoff.md for another agent, then compact"),
      action("checkpoint", "Save checkpoint", "Capture a local recovery packet from the session state"),
    )
    return list
  })

  useGlobalKeys({ onNew: newSession })

  // The center belongs to the conversation for the lifetime of the route.
  // Files and other research surfaces mount only in the right context pane.
  const chatTitle = createMemo(() => {
    if (!params.id || params.id === "new") return "New session"
    const session = activeSession()
    return (session && sideChatTitle(session, sync.session.get)?.trim()) || "Session"
  })
  // Chat scroll: stick to the bottom while the agent streams; detach the
  // moment the user scrolls up (a "jump to latest" button re-attaches).
  // Follow is driven by content growth (ResizeObserver on the content
  // wrapper), not message count, so streamed part updates keep the view
  // pinned instead of only re-anchoring on new messages / container resize.
  const working = createMemo(() => {
    const id = params.id
    if (!id) return false
    const status = sync.data.session_status?.[id]
    return !!status && status.type !== "idle"
  })

  const traceExpansion = createTraceExpansion()
  createEffect(
    on(
      () => (working() ? lastUserMessage()?.id : undefined),
      (id) => {
        if (id) traceExpansion.open(id)
      },
    ),
  )

  const chatScroll = createAutoScroll({
    working,
    overflowAnchor: "dynamic",
    // A small threshold keeps live output pinned only when the reader is
    // genuinely at the bottom. The old 120px zone repeatedly recaptured users
    // who had started scrolling through tool output.
    bottomThreshold: 24,
  })
  const sessionKey = createMemo(() => `${sdk.scope}/${params.id ?? "new"}`)
  const chatView = layout.view(sessionKey)
  const restoration: {
    initialized?: string
    target?: {
      scope: string
      x: number
      y: number
    }
  } = {}
  let chatElement: HTMLDivElement | undefined
  let contentElement: HTMLDivElement | undefined
  let historyVersion = 0
  const [historyLoading, setHistoryLoading] = createSignal(false)

  const loadOlderMessages = async () => {
    const sessionID = params.id
    const scope = sessionKey()
    const scroller = chatElement
    if (!sessionID || !scroller || historyLoading()) return

    const top = scroller.getBoundingClientRect().top
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]"))
    const anchor = rows.find((row) => row.getBoundingClientRect().bottom > top)
    const anchorID = anchor?.dataset.messageId
    const offset = anchor ? anchor.getBoundingClientRect().top - top : 0
    const height = scroller.scrollHeight
    cancelRestoration()
    const version = historyVersion
    setHistoryLoading(true)
    try {
      await sync.session.history.loadMore(sessionID)
      const restore = () => {
        if (scope !== sessionKey() || chatElement !== scroller || !scroller.isConnected) return
        // Loading history must not undo a newer navigation or reading intent.
        // If the reader explicitly resumed following, include the late prepend.
        if (version !== historyVersion) {
          if (!chatScroll.userScrolled()) chatScroll.forceScrollToBottom()
          return
        }
        const row = anchorID
          ? scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchorID)}"]`)
          : undefined
        if (row) scroller.scrollTop += row.getBoundingClientRect().top - top - offset
        if (!row) scroller.scrollTop += scroller.scrollHeight - height
        chatScroll.handleScroll()
      }
      requestAnimationFrame(() => {
        restore()
        requestAnimationFrame(restore)
      })
    } catch (error: unknown) {
      toast.error("Could not load earlier messages", error instanceof Error ? error.message : String(error))
    } finally {
      setHistoryLoading(false)
    }
  }
  let observer: ResizeObserver | undefined
  let conversationPanelElement: HTMLElement | undefined
  let promptDockElement: HTMLDivElement | undefined
  let promptDockObserver: ResizeObserver | undefined

  const cancelRestoration = () => {
    restoration.target = undefined
    historyVersion++
  }

  const jump = (entry: Entry, query: string) => {
    const row = chatElement?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(entry.id)}"]`)
    if (!row || !chatElement) return
    cancelRestoration()
    chatScroll.pause()
    const text = query.toLowerCase()
    const selector = entry.role === "prompt" ? '[data-slot="user-message-text"]' : '[data-component="text-part"]'
    const parts = [...row.querySelectorAll<HTMLElement>(selector)]
    const part = parts.find((item) => item.textContent?.toLowerCase().includes(text)) ?? parts.at(-1)
    const block =
      query && part
        ? [...part.querySelectorAll<HTMLElement>("p, li, pre, tr, h1, h2, h3")].find((el) =>
            el.textContent?.toLowerCase().includes(text),
          )
        : undefined
    const target = block ?? part ?? row
    const box = chatElement.getBoundingClientRect()
    const from = entry.role === "prompt" ? row : target
    chatElement.scrollTop +=
      from.getBoundingClientRect().top - box.top - (entry.role === "prompt" ? 12 : box.height / 3)
    chatScroll.handleScroll()
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      target.animate(
        [
          { backgroundColor: "color-mix(in srgb, var(--color-focus) 20%, transparent)" },
          { backgroundColor: "transparent" },
        ],
        { duration: 1050 },
      )
    }
  }

  const followLatest = () => {
    cancelRestoration()
    chatScroll.forceScrollToBottom()
  }

  const applyRestoration = () => {
    const target = restoration.target
    const element = chatElement
    if (!target || !element || target.scope !== sessionKey()) return
    if (working()) {
      restoration.target = undefined
      return
    }
    element.scrollLeft = target.x
    const max = Math.max(0, element.scrollHeight - element.clientHeight)
    if (max + 1 < target.y) {
      element.scrollTop = max
      return
    }
    restoration.target = undefined
    element.scrollTop = target.y
    chatScroll.handleScroll()
  }

  // Restore once per scoped conversation. The previous array-valued effect ran
  // again as assistant messages were appended, replaying a stale saved offset
  // in the middle of a live response and visibly pulling the reader upward.
  createEffect(() => {
    const scope = sessionKey()
    const hasMessages = messages().length > 0
    if (restoration.initialized !== scope) {
      restoration.initialized = undefined
      cancelRestoration()
    }
    if (!hasMessages || restoration.initialized === scope) return
    restoration.initialized = scope
    const frame = requestAnimationFrame(() => {
      if (scope !== sessionKey()) return
      if (working()) {
        chatScroll.forceScrollToBottom()
        return
      }
      const saved = chatView.scroll("conversation")
      if (!saved) {
        chatScroll.forceScrollToBottom()
        return
      }
      restoration.target = { scope, x: saved.x, y: saved.y }
      applyRestoration()
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  createEffect(() => {
    if (project()) layout.projects.open(project()!.worktree)
  })

  onMount(() => {
    observer = new ResizeObserver(applyRestoration)
    if (contentElement) observer.observe(contentElement)

    const measurePromptDock = () => {
      if (!conversationPanelElement || !promptDockElement) return
      const height = Math.ceil(promptDockElement.getBoundingClientRect().height)
      if (height <= 0) return
      conversationPanelElement.style.setProperty("--workspace-composer-height", `${height}px`)
    }

    measurePromptDock()
    promptDockObserver = new ResizeObserver(measurePromptDock)
    if (promptDockElement) promptDockObserver.observe(promptDockElement)

    onCleanup(() => {
      observer?.disconnect()
      promptDockObserver?.disconnect()
    })
  })

  return (
    <div
      class="atlas-root"
      style={{
        flex: 1,
        display: "flex",
        "flex-direction": "column",
        height: "100%",
        overflow: "hidden",
        background: "var(--color-bg)",
      }}
    >
      <ToastContainer />
      <HelpOverlay open={uiStore.helpOpen()} onClose={() => uiStore.setHelpOpen(false)} />
      <CommandPalette
        open={uiStore.paletteOpen()}
        onClose={() => uiStore.setPaletteOpen(false)}
        directory={sdk.directory}
        projectID={sdk.projectID}
      />

      <DisconnectedPanel />

      <div
        class="session-workspace"
        data-context-open={uiStore.rightPaneOpen() ? "true" : "false"}
        style={{
          flex: 1,
          "min-height": 0,
          "min-width": 0,
          display: "flex",
          overflow: "hidden",
          position: "relative",
        }}
      >
        <Show when={mobileSessionsOpen()}>
          <button
            type="button"
            class="session-sidebar-backdrop"
            aria-label="Close sessions"
            onClick={() => setMobileSessionsOpen(false)}
          />
        </Show>
        <SessionsSidebar
          projectName={projectName()}
          color={projectColor(project() ?? { id: sdk.scope })}
          sessions={sessions()}
          activity={(session) => {
            const id = session.id
            if (sync.data.permission[id]?.length || sync.data.question[id]?.length) return "Needs you"
            const status = sync.data.session_status[id]?.type
            if (status === "retry") return "Retrying"
            if (status && status !== "idle") return "Working"
            if (sessionTabs.dirty(id) && id !== params.id) return "Draft"
            if (sessionTabs.unread(id, session.time?.updated ?? 0)) return "Unread"
          }}
          archivedSessions={archivedSessions()}
          activeId={params.id}
          dirParam={params.dir ?? ""}
          creating={creating()}
          collapsed={rail.collapsed}
          width={rail.width}
          mobileOpen={mobileSessionsOpen()}
          onCloseMobile={() => setMobileSessionsOpen(false)}
          onNew={() => {
            setMobileSessionsOpen(false)
            newSession()
          }}
          onBack={() => navigate("/")}
          onCollapse={toggleSessions}
          onResize={(width, done) => {
            const next = clampSidebarWidth(width)
            setRail("width", next)
            if (done) saveSidebar(sdk.scope, rail)
          }}
          onSearch={() => {
            setMobileSessionsOpen(false)
            uiStore.setPaletteOpen(true)
          }}
          onCustomize={() => {
            setMobileSessionsOpen(false)
            dialog.show(() => <DialogSettings />)
          }}
          onImport={() => {
            setMobileSessionsOpen(false)
            dialog.show(() => (
              <DialogImportSession
                api={{
                  runProject: () => sdk.client.session.importProject({}, { throwOnError: true }).then((r) => r.data),
                  list: (source) =>
                    sdk.client.session.importList({ source }, { throwOnError: true }).then((r) => r.data),
                  folder: (source, sourceID) =>
                    sdk.client.session.importFolder({ source, sourceID }, { throwOnError: true }).then((r) => r.data),
                  run: (source, sourceID, folderAccess) =>
                    sdk.client.session
                      .import({ source, sourceID, folderAccess }, { throwOnError: true })
                      .then((r) => r.data),
                }}
                onImported={(result) => void openImported(result)}
              />
            ))
          }}
          onContext={(context) => {
            setMobileSessionsOpen(false)
            openContext(context)
          }}
          context={uiStore.context()}
          contextOpen={uiStore.open()}
          onSelect={(id) => {
            setMobileSessionsOpen(false)
            sessionTabs.open(id)
            navigate(`/${params.dir}/session/${id}`)
          }}
          onWarm={(id) => {
            if (id === params.id || prewarmed.has(id)) return
            prewarmed.add(id)
            void hydrateSession(id).catch((error) => {
              if (!discardUnavailableSession(id, error)) prewarmed.delete(id)
            })
          }}
          onDelete={(id) => void deleteSession(id)}
          onArchive={(id) => void archiveSession(id)}
          onRestore={(id) => void restoreSession(id)}
          onRename={(id, title) => void renameSession(id, title)}
          onPin={(id, pinned) => void pinSession(id, pinned)}
        />

        <div
          class="session-main"
          style={{
            flex: 1,
            "min-width": 0,
            "min-height": 0,
            display: "flex",
            "flex-direction": "column",
            background: "var(--color-bg)",
            overflow: "hidden",
          }}
        >
          <Header
            title={chatTitle()}
            context={contextSample()}
            tabs={openSessions()}
            active={params.id ?? "new"}
            onSelect={(id) => {
              if (id !== "new") sessionTabs.open(id)
              navigate(`/${params.dir}/session/${id}`)
            }}
            onClose={closeSessionTab}
            onReorder={(id, to) => sessionTabs.move(id, to)}
            onRename={renameSession}
            onWarm={(id) => {
              if (id === "new" || id === params.id || prewarmed.has(id)) return
              prewarmed.add(id)
              void hydrateSession(id).catch((error) => {
                if (!discardUnavailableSession(id, error)) prewarmed.delete(id)
              })
            }}
            onBack={() => navigate("/")}
            onToggleSessions={() => setMobileSessionsOpen((open) => !open)}
          >
            <Show when={params.id && turnMessages().length}>
              <SessionOutline
                marks={bookmarks}
                id={params.id!}
                reverted={revertInfo()?.messageID}
                onJump={jump}
                onMore={loadOlderMessages}
              />
            </Show>
          </Header>
          <div
            style={{
              flex: 1,
              "min-height": 0,
              "min-width": 0,
              position: "relative",
              display: "flex",
              "flex-direction": "column",
            }}
          >
            {/* conversation center — never replaced by file navigation */}
            <section
              ref={(element) => (conversationPanelElement = element)}
              id="session-conversation-panel"
              role="tabpanel"
              aria-labelledby={sessionTabID(params.id ?? "new")}
              data-component="conversation-center"
              aria-label="Conversation"
              style={{
                display: "flex",
                flex: 1,
                "min-height": 0,
                "flex-direction": "column",
                position: "relative",
              }}
            >
              <Switch>
                <Match when={params.id === undefined}>
                  <div class="session-empty" role="status" aria-live="polite">
                    <AtomLoader size={180} caption="Opening your last session" />
                  </div>
                </Match>
                <Match when={params.id && messages().length === 0 && loadFailure()?.id === params.id}>
                  <div class="session-empty" role="alert">
                    <div class="session-empty__inner">
                      <h2 class="session-empty__title">This conversation didn't load</h2>
                      <p class="session-empty__hint">{loadFailure()?.message}</p>
                      <div class="session-empty__starters">
                        <button
                          type="button"
                          class="session-empty__starter"
                          onClick={() => {
                            const id = params.id
                            if (!id) return
                            setLoadFailure(undefined)
                            void hydrateSession(id).catch((error) => {
                              if (discardUnavailableSession(id, error)) return
                              setLoadFailure({ id, message: error instanceof Error ? error.message : String(error) })
                            })
                          }}
                        >
                          Try again
                        </button>
                      </div>
                    </div>
                  </div>
                </Match>
                <Match when={params.id && messages().length === 0 && activeSession()?.parentID}>
                  <div class="session-empty" role="region" aria-label="Worker session">
                    <div class="session-empty__inner">
                      <h2 class="session-empty__title">Waiting for the lead's brief</h2>
                      <p class="session-empty__hint">
                        This worker starts when its lead delegates a task. Its work and handoff will appear here.
                      </p>
                    </div>
                  </div>
                </Match>
                <Match when={params.id && messages().length === 0 && opening() === params.id}>
                  <div class="session-empty" role="status" aria-live="polite">
                    <AtomLoader size={180} caption="Opening session" />
                  </div>
                </Match>
                <Match when={params.id && messages().length === 0}>
                  {/* A new session opens on the composer alone. */}
                  <div class="session-empty" role="region" aria-label="Start a session" />
                </Match>
                <Match when={params.id && messages().length > 0}>
                  {/* Scoped to just the scroll area (not the revert banner / Composer
                      below) so the jump-to-latest pill's position:absolute resolves
                      against this box instead of the whole chat column. */}
                  <div
                    class="session-conversation-scroll-frame"
                    style={{
                      position: "relative",
                      flex: 1,
                      "min-height": 0,
                      display: "flex",
                      "flex-direction": "column",
                    }}
                  >
                    <div
                      ref={(element) => {
                        chatElement = element
                        chatScroll.scrollRef(element)
                      }}
                      onScroll={(event) => {
                        chatScroll.handleScroll()
                        if (restoration.target) return
                        chatView.setScroll("conversation", {
                          x: event.currentTarget.scrollLeft,
                          y: event.currentTarget.scrollTop,
                        })
                      }}
                      onWheel={cancelRestoration}
                      onPointerDown={cancelRestoration}
                      onTouchMove={cancelRestoration}
                      onKeyDown={(event) => {
                        if (["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "].includes(event.key))
                          cancelRestoration()
                      }}
                      onClick={chatScroll.handleInteraction}
                      class="atlas-scroll atlas-chat-scroll session-scroller"
                      style={{
                        flex: 1,
                        "min-height": 0,
                        "overflow-y": "auto",
                        "overflow-x": "hidden",
                      }}
                    >
                      <Show when={params.id && sync.session.history.more(params.id)}>
                        <div class="session-history-loader">
                          <button
                            type="button"
                            class="session-history-loader__button"
                            disabled={historyLoading() || sync.session.history.loading(params.id!)}
                            onClick={() => void loadOlderMessages()}
                          >
                            <Show when={historyLoading()} fallback={<IconChevronDown size={12} strokeWidth={1.5} />}>
                              <AsciiSpinner size={10} />
                            </Show>
                            {historyLoading() ? "Loading earlier messages…" : "Load earlier messages"}
                          </button>
                        </div>
                      </Show>
                      {/* Delegated work keeps its own identity and sibling navigation.
                          This remains outside contentRef so the ResizeObserver measures
                          only the growing message list. */}
                      <Show when={activeSession()?.parentID}>
                        <div class="session-delegated-bar sticky top-0 z-30 bg-background-stronger w-full">
                          <div class="w-full px-4 md:px-6 md:max-w-200 md:mx-auto">
                            <div class="min-h-12 py-1.5 flex items-center gap-2 border-b border-border-weak-base">
                              <div class="min-w-0 flex-1">
                                <div class="text-[10px] tracking-[0.04em] text-text-weaker">
                                  {assignment()?.phase
                                    ? `${assignment()!.phase.charAt(0).toUpperCase()}${assignment()!.phase.slice(1)} agent`
                                    : "Delegated agent"}
                                </div>
                                <div class="truncate text-xs font-medium text-text-base">
                                  {assignment()?.description || activeSession()?.title?.trim() || "Research task"}
                                </div>
                              </div>
                              <div
                                class="flex items-center gap-1"
                                role="navigation"
                                aria-label="Delegated agent sessions"
                              >
                                <button
                                  type="button"
                                  class="h-7 px-2 flex items-center gap-1 rounded-md text-xs text-text-weak hover:text-text-base hover:bg-surface-base-hover transition-colors"
                                  aria-label="Back to parent session"
                                  onClick={() => navigate(`/${params.dir}/session/${activeSession()!.parentID}`)}
                                >
                                  <IconChevronLeft size={12} strokeWidth={1.5} />
                                  Parent
                                </button>
                                <button
                                  type="button"
                                  class="size-7 flex items-center justify-center rounded-md text-text-weak hover:text-text-base hover:bg-surface-base-hover transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  aria-label="Previous delegated agent"
                                  disabled={!previousChild()}
                                  onClick={() => navigate(`/${params.dir}/session/${previousChild()!.id}`)}
                                >
                                  <IconChevronLeft size={12} strokeWidth={1.5} />
                                </button>
                                <span class="min-w-10 text-center text-[11px] text-text-weaker">
                                  {Math.max(0, childIndex()) + 1}/{childSessions().length}
                                </span>
                                <button
                                  type="button"
                                  class="size-7 flex items-center justify-center rounded-md text-text-weak hover:text-text-base hover:bg-surface-base-hover transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  aria-label="Next delegated agent"
                                  disabled={!nextChild()}
                                  onClick={() => navigate(`/${params.dir}/session/${nextChild()!.id}`)}
                                >
                                  <IconChevronRight size={12} strokeWidth={1.5} />
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      </Show>

                      {/* Centered conversation column with 2px between-turn divider */}
                      <div
                        ref={(element) => {
                          contentElement = element
                          chatScroll.contentRef(element)
                          observer?.disconnect()
                          observer?.observe(element)
                        }}
                        class="session-transcript w-full flex flex-col items-start justify-start"
                      >
                        <For each={turnMessages()}>
                          {(message, index) => (
                            <div data-message-id={message.id} class="min-w-0 w-full max-w-full">
                              <Show
                                when={!hasCompactionPart(message.id)}
                                fallback={
                                  <Show
                                    when={message.id === compactingMessageId()}
                                    fallback={
                                      <CompactionBoundary
                                        part={compactionPart(message.id)}
                                        summary={compactionSummary(message.id)}
                                        onOpenFile={(path) => uiStore.openFile(projectPath(), path, { scope: "auto" })}
                                      />
                                    }
                                  >
                                    <div
                                      style={{
                                        display: "flex",
                                        "align-items": "center",
                                        "justify-content": "center",
                                        gap: "8px",
                                        padding: "6px 16px",
                                        "font-family": FONT_SANS,
                                        "font-size": "12px",
                                        "font-weight": "var(--font-weight-regular)",
                                        color: "var(--color-text-muted)",
                                      }}
                                    >
                                      <AsciiSpinner size={10} />
                                      <span>Compacting conversation…</span>
                                    </div>
                                  </Show>
                                }
                              >
                                <SessionTurn
                                  sessionID={params.id!}
                                  messageID={message.id}
                                  promptActions={
                                    <>
                                      <Bookmark marks={bookmarks} id={message.id} role="prompt" />
                                      <Show when={!activeSession()?.parentID}>
                                        <IconButton
                                          type="button"
                                          variant="ghost"
                                          icon="pencil-line"
                                          aria-label="Edit in new branch"
                                          title="Edit text in a new branch"
                                          disabled={fork.busy}
                                          onClick={() =>
                                            void forkSession(message.id, promptText(sync.data.part[message.id]))
                                          }
                                        />
                                      </Show>
                                    </>
                                  }
                                  responseActions={<Bookmark marks={bookmarks} id={message.id} role="response" />}
                                  lastUserMessageID={lastUserMessage()?.id}
                                  stepsExpanded={traceExpansion.expanded(message.id)}
                                  onStepsExpandedToggle={() => traceExpansion.toggle(message.id)}
                                  classes={{
                                    root: "min-w-0 w-full relative",
                                    content: "flex flex-col justify-between !overflow-visible",
                                    container: "w-full px-4 md:px-5",
                                  }}
                                />
                                <div class="session-turn-actions" role="group" aria-label="Turn actions">
                                  <Show when={!revertInfo()}>
                                    <button
                                      type="button"
                                      class="session-turn-action"
                                      disabled={Boolean(undoOperation()) || sessionBusy()}
                                      aria-busy={undoing(message.id)}
                                      onClick={() => void revertTo(message.id)}
                                      aria-label="Undo conversation from this turn"
                                      title="Undo from here"
                                    >
                                      <Show
                                        when={undoing(message.id)}
                                        fallback={<IconRefresh size={12} strokeWidth={1.5} />}
                                      >
                                        <AsciiSpinner size={10} />
                                      </Show>
                                      Undo
                                    </button>
                                  </Show>
                                  <button
                                    type="button"
                                    class="session-turn-action"
                                    disabled={fork.busy}
                                    onClick={() => void forkSession(nextTurnID(message.id))}
                                    aria-label="Fork session from this turn"
                                    title="Fork from here"
                                  >
                                    <IconSplit size={12} strokeWidth={1.5} />
                                    Fork
                                  </button>
                                </div>
                              </Show>
                              {/* The v1.1.116 between-turns rule — skipped for a
                                  compaction row, which already draws its own "context
                                  compacted" divider (avoids a doubled rule). */}
                              <Show when={index() < turnMessages().length - 1 && !hasCompactionPart(message.id)}>
                                <div class="session-turn-divider" />
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>
                    </div>

                    <div class="session-jump-latest-rail" aria-live="polite">
                      <Show when={chatScroll.userScrolled()}>
                        <button type="button" class="session-jump-latest" onClick={followLatest} title="Jump to latest">
                          <IconChevronDown size={12} strokeWidth={1.5} />
                          Jump to latest
                        </button>
                      </Show>
                    </div>
                  </div>
                </Match>
                <Match when={true}>
                  <div aria-hidden="true" style={{ flex: 1, "min-height": 0 }} />
                </Match>
              </Switch>

              <div
                ref={(element) => (promptDockElement = element)}
                class="session-prompt-dock"
                hidden={params.id === undefined}
              >
                <div class="session-prompt-dock__inner">
                  <Show when={revertInfo()}>
                    <div class="session-undo-bar" role="status" aria-live="polite">
                      <span class="session-undo-bar__copy">
                        <strong>{undoSummary(revertedPreview())} undone.</strong> Restore it now, or send a message to
                        keep this version.
                      </span>
                      <button
                        type="button"
                        class="session-undo-bar__restore"
                        disabled={Boolean(undoOperation()) || sessionBusy()}
                        aria-busy={undoOperation()?.type === "restore"}
                        onClick={() => void restoreRevert()}
                      >
                        <Show
                          when={undoOperation()?.type === "restore"}
                          fallback={<IconRefresh size={12} strokeWidth={1.5} />}
                        >
                          <AsciiSpinner size={10} />
                        </Show>
                        Restore
                      </button>
                    </div>
                  </Show>
                  {/* A worker session belongs to its lead: the lead writes its
                      brief and reads its handoff. Messages go to the lead. */}
                  <Show
                    when={!activeSession()?.parentID}
                    fallback={
                      <div class="session-worker-readonly" role="note">
                        <span>This is a worker session. It takes instructions from its lead, not from the chat.</span>
                        <button
                          type="button"
                          onClick={() => navigate(`/${params.dir}/session/${activeSession()!.parentID}`)}
                        >
                          Message the lead
                        </button>
                      </div>
                    }
                  >
                    <PromptInput onSubmit={followLatest} />
                  </Show>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}

function CompactionBoundary(props: {
  part?: {
    auto: boolean
    focus?: string
    handoffFile?: string
    trigger?: "proactive" | "overflow" | "manual"
  }
  summary?: string
  onOpenFile: (path: string) => void
}): JSX.Element {
  const detail = () => {
    if (props.part?.trigger === "overflow") return "Recovered from a full context window"
    if (props.part?.auto || props.part?.trigger === "proactive") return "Automatic context handoff"
    return "Manual context handoff"
  }

  return (
    <details class="session-compaction">
      <summary>
        <span class="session-compaction__rule" aria-hidden="true" />
        <span class="session-compaction__label">
          Context compacted
          <span>{detail()}</span>
        </span>
        <IconChevronDown size={12} strokeWidth={1.5} />
        <span class="session-compaction__rule" aria-hidden="true" />
      </summary>
      <div class="session-compaction__body">
        <Show when={props.part?.focus}>
          {(focus) => (
            <div>
              <strong>Focus</strong>
              <p>{focus()}</p>
            </div>
          )}
        </Show>
        <Show when={props.summary} fallback={<p>The next turn continues from a compact context handoff.</p>}>
          {(summary) => (
            <div>
              <strong>Handoff</strong>
              <pre>{summary()}</pre>
            </div>
          )}
        </Show>
        <Show when={props.part?.handoffFile}>
          {(path) => (
            <button type="button" class="session-compaction__file" onClick={() => props.onOpenFile(path())}>
              Open {path()}
            </button>
          )}
        </Show>
      </div>
    </details>
  )
}

function Header(props: {
  children?: JSX.Element
  title: string
  tabs: SessionTabItem[]
  active: string
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onReorder: (id: string, to: number) => void
  onRename: (id: string, title: string) => Promise<boolean>
  onWarm: (id: string) => void
  onBack: () => void
  onToggleSessions: () => void
  context?: ContextSample
}): JSX.Element {
  return (
    <AppHeader class="workspace-header">
      <button
        type="button"
        class="session-sidebar-toggle workspace-header__sessions"
        onClick={props.onToggleSessions}
        title="Show sessions"
        aria-label="Show sessions"
      >
        <IconMessageSquare size={12} strokeWidth={1.5} />
      </button>
      <button
        class="workspace-header__back"
        onClick={props.onBack}
        title="Back to projects"
        aria-label="Back to projects"
      >
        <IconChevronLeft size={14} strokeWidth={1.5} />
      </button>
      <h1 class="sr-only">{props.title}</h1>
      <SessionTabStrip
        tabs={props.tabs}
        active={props.active}
        onSelect={props.onSelect}
        onClose={props.onClose}
        onReorder={props.onReorder}
        onRename={props.onRename}
        onWarm={props.onWarm}
      />
      {props.children}
      <SessionContextUsage variant="header" sample={props.context} />
      <Show when={!uiStore.rightPaneOpen()}>
        <WorkMenu sessionID={props.active === "new" ? undefined : props.active} launcher />
      </Show>
    </AppHeader>
  )
}

function SessionsSidebar(props: {
  projectName: string
  color: ProjectColor
  sessions: SyncSession[]
  activity: (session: SyncSession) => string | undefined
  archivedSessions: SyncSession[]
  activeId: string | undefined
  dirParam: string
  creating: boolean
  collapsed: boolean
  width: number
  mobileOpen: boolean
  onCloseMobile: () => void
  onNew: () => void
  onBack: () => void
  onCollapse: () => void
  onResize: (width: number, done: boolean) => void
  onSearch: () => void
  onCustomize: () => void
  onImport: () => void
  onContext: (context: SessionContext) => void
  context: SessionContext
  contextOpen: boolean
  onSelect: (id: string) => void
  onWarm: (id: string) => void
  onDelete: (id: string) => void
  onArchive: (id: string) => void
  onRestore: (id: string) => void
  onRename: (id: string, title: string) => void
  onPin: (id: string, pinned: boolean) => void
}): JSX.Element {
  const language = useLanguage()
  const commands = useCommand()
  const terminalShortcut = () => commands.keybind("terminal.toggle")
  const compact = createMediaQuery("(max-width: 719px)")
  const mobileHidden = () => compact() && !props.mobileOpen
  const modifier = /Mac|iPod|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl "
  const [filter, setFilter] = createSignal<string>()
  const matches = createMemo(() => {
    const term = filter()?.trim().toLowerCase()
    return term
      ? props.sessions.filter((item) => (item.title || "Session").toLowerCase().includes(term))
      : props.sessions
  })
  let toggle: HTMLButtonElement | undefined
  let list: HTMLElement | undefined
  const dismiss = () => {
    setFilter(undefined)
    toggle?.focus()
  }
  const choose = (id: string) => {
    setFilter(undefined)
    props.onSelect(id)
  }
  createEffect(on([() => props.dirParam, mobileHidden, () => props.collapsed], () => setFilter(undefined)))
  const move: JSX.EventHandler<HTMLElement, KeyboardEvent> = (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.isComposing) return
    const from = event.target
    const field = from instanceof HTMLInputElement && from.type === "search"
    if (!field && !from.matches(".session-sidebar__session-main")) return
    if (event.key === "Escape" && filter() !== undefined) {
      event.preventDefault()
      event.stopPropagation()
      return dismiss()
    }
    if (field && event.key === "Enter") {
      const first = matches()[0]
      if (first) choose(first.id)
      return
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
    const rows = [...(list?.querySelectorAll<HTMLButtonElement>(".session-sidebar__session-main") ?? [])]
    if (!rows.length) return
    event.preventDefault()
    const index = rows.findIndex((row) => row === from)
    const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? rows.length - 1 : index - 1
    rows[(next + rows.length) % rows.length].focus()
  }
  let sidebar: HTMLElement | undefined

  createEffect(() => {
    if (!compact() || !props.mobileOpen || !sidebar) return
    const previous = document.activeElement as HTMLElement | null
    const selector =
      'button:not(:disabled), input:not(:disabled), [href], [tabindex]:not([tabindex="-1"]), [role="button"]'
    queueMicrotask(() => sidebar?.querySelector<HTMLElement>(selector)?.focus())

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        if (filter() !== undefined) return dismiss()
        props.onCloseMobile()
        return
      }
      if (event.key !== "Tab" || !sidebar) return
      const items = Array.from(sidebar.querySelectorAll<HTMLElement>(selector)).filter(
        (item) => !item.hasAttribute("disabled") && item.getClientRects().length > 0,
      )
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener("keydown", onKeyDown, true)
    onCleanup(() => {
      document.removeEventListener("keydown", onKeyDown, true)
      if (previous?.isConnected) previous.focus()
    })
  })

  return (
    <aside
      ref={sidebar}
      id="session-sidebar"
      class="atlas-scroll session-sidebar"
      data-mobile-open={props.mobileOpen ? "true" : "false"}
      data-collapsed={props.collapsed ? "true" : "false"}
      aria-label="Sessions"
      aria-hidden={mobileHidden() ? "true" : undefined}
      aria-modal={compact() && props.mobileOpen ? "true" : undefined}
      role={compact() && props.mobileOpen ? "dialog" : undefined}
      inert={mobileHidden()}
      style={{
        "--session-sidebar-width": `${props.width}px`,
        "--session-sidebar-collapsed-width": `${SIDEBAR_WIDTH.collapsed}px`,
      }}
    >
      <div class="session-sidebar__top">
        <button
          type="button"
          class="session-sidebar__project"
          aria-label="Back to projects"
          data-tooltip="Projects"
          onClick={props.onBack}
        >
          <span class="session-sidebar__project-icon" style={{ color: projectInk(props.color) }}>
            <IconHome size={16} strokeWidth={1.5} />
          </span>
          <strong>{props.projectName}</strong>
        </button>
        <button
          type="button"
          class="session-sidebar__collapse"
          aria-label={
            compact() ? "Close sessions" : props.collapsed ? "Expand sessions sidebar" : "Collapse sessions sidebar"
          }
          aria-controls="session-sidebar"
          aria-expanded={compact() ? props.mobileOpen : !props.collapsed}
          data-tooltip={compact() ? "Close sessions" : props.collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={() => (compact() ? props.onCloseMobile() : props.onCollapse())}
        >
          <Show
            when={compact()}
            fallback={
              <Show when={props.collapsed} fallback={<IconChevronLeft size={14} strokeWidth={1.5} />}>
                <IconChevronRight size={14} strokeWidth={1.5} />
              </Show>
            }
          >
            <IconX size={14} strokeWidth={1.5} />
          </Show>
        </button>
      </div>

      <nav class="session-sidebar__actions" aria-label="Project navigation">
        <div class="session-sidebar__action-list session-sidebar__primary-actions">
          <SidebarAction
            class="session-sidebar__new"
            label={props.creating ? "Creating…" : "New chat"}
            detail="Start a session"
            ariaLabel="New chat"
            shortcut={modifier + "N"}
            disabled={props.creating}
            onClick={props.onNew}
          >
            <IconPlus size={16} strokeWidth={1.5} />
          </SidebarAction>
          <SidebarAction
            label="Search"
            detail="Files, messages, and actions"
            ariaLabel="Search this project"
            shortcut={modifier + "K"}
            onClick={props.onSearch}
          >
            <IconSearch size={16} strokeWidth={1.5} />
          </SidebarAction>
          <ProjectTrustControl />
        </div>

        <SessionSidebarActions
          terminalShortcut={terminalShortcut()}
          rail={props.collapsed && !compact()}
          context={props.context}
          contextOpen={props.contextOpen}
          onContext={props.onContext}
          t={language.t}
        />
      </nav>

      <Show when={!props.collapsed && !compact()}>
        <PaneResizer
          owner={props.dirParam}
          controls="session-sidebar"
          class="session-sidebar__resize"
          label="Resize sessions sidebar"
          title="Drag or use arrow keys to resize. Shift resizes faster. Home/End sets the minimum/maximum. Double-click to reset sidebar width. Escape cancels a drag."
          edge="right"
          disabled={props.collapsed || compact()}
          min={SIDEBAR_WIDTH.min}
          max={SIDEBAR_WIDTH.max}
          width={props.width}
          onResize={(width) => props.onResize(width, false)}
          onCommit={(width) => props.onResize(width, true)}
          onReset={() => props.onResize(SIDEBAR_WIDTH.initial, true)}
        />
      </Show>

      <div class="session-sidebar__label">
        <span id="session-sidebar-sessions">Sessions</span>
        <button
          type="button"
          ref={toggle}
          aria-label="Filter sessions"
          title="Filter sessions"
          aria-expanded={filter() !== undefined}
          aria-controls="project-sessions"
          onClick={() => (filter() === undefined ? setFilter("") : dismiss())}
        >
          <Show when={filter() === undefined} fallback={<IconX size={14} />}>
            <IconSearch size={14} />
          </Show>
        </button>
      </div>
      <Show when={filter() !== undefined}>
        <input
          class="session-sidebar__filter"
          type="search"
          aria-label="Filter sessions by title"
          placeholder="Find a chat…"
          autocomplete="off"
          ref={(node) => queueMicrotask(() => node.focus())}
          onInput={(event) => setFilter(event.currentTarget.value)}
          onKeyDown={move}
        />
      </Show>
      <nav
        ref={list}
        id="project-sessions"
        class="session-sidebar__list"
        aria-labelledby="session-sidebar-sessions"
        onKeyDown={move}
      >
        <For each={matches()}>
          {(s) => (
            <SessionRow
              session={s}
              activity={props.activity(s)}
              active={props.activeId === s.id}
              onSelect={() => choose(s.id)}
              onWarm={() => props.onWarm(s.id)}
              onDelete={() => props.onDelete(s.id)}
              onArchive={() => props.onArchive(s.id)}
              onRename={(title) => props.onRename(s.id, title)}
              onPin={(pinned) => props.onPin(s.id, pinned)}
            />
          )}
        </For>
        <Show when={matches().length === 0}>
          <div class="session-sidebar__empty" role="status">
            {filter()?.trim() ? "No matching sessions" : "No sessions yet."}
          </div>
        </Show>
      </nav>
      <Show when={props.archivedSessions.length > 0}>
        <details class="session-sidebar__archived">
          <summary>
            <IconArchive size={12} strokeWidth={1.5} />
            Archived
            <span>{props.archivedSessions.length}</span>
            <IconChevronDown size={12} strokeWidth={1.5} />
          </summary>
          <div class="session-sidebar__archived-list">
            <For each={props.archivedSessions}>
              {(session) => (
                <div class="session-sidebar__archived-row">
                  <span title={session.title || "Session"}>{session.title || "Session"}</span>
                  <button type="button" onClick={() => props.onRestore(session.id)}>
                    Restore
                  </button>
                </div>
              )}
            </For>
          </div>
        </details>
      </Show>
      <div class="session-sidebar__footer">
        <SidebarAction
          label="Import chat"
          detail="From Claude Code or Codex"
          ariaLabel="Import a Claude Code or Codex conversation"
          onClick={props.onImport}
        >
          <IconDownload size={16} strokeWidth={1.5} />
        </SidebarAction>
        <SidebarAction
          label="Customize"
          detail="Open settings"
          ariaLabel="Customize OpenScience"
          onClick={props.onCustomize}
        >
          <IconSettings size={16} strokeWidth={1.5} />
        </SidebarAction>
      </div>
    </aside>
  )
}

function ProjectTrustControl(): JSX.Element {
  const authority = useExecutionAuthority("shell")
  const dialog = useDialog()

  const trust = async () => {
    const root = authority.decision()?.remediation?.body.root
    if (!root || authority.trusting()) return
    const confirmed = await confirmDialog(dialog, {
      title: "Trust this project?",
      message: `Allow project code under ${root} to run using the current execution policy. If sandboxing is off or unavailable and fallback permits it, code may run with your user authority. Review Settings → Sandbox first.`,
      confirmLabel: "Trust project",
    })
    if (!confirmed) return
    try {
      await authority.trust()
      toast.success("Project trusted", "Project code can now run under the current execution policy.")
    } catch (error) {
      toast.error("Could not trust project", error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <Show when={authority.canTrust()}>
      <SidebarAction
        class="session-sidebar__trust"
        label={authority.trusting() ? "Trusting…" : "Trust project"}
        detail="Allow project code"
        ariaLabel="Trust this project to run project code"
        disabled={authority.trusting()}
        onClick={() => void trust()}
      >
        <IconShield size={16} strokeWidth={1.5} />
      </SidebarAction>
    </Show>
  )
}

function SessionRow(props: {
  session: SyncSession
  activity?: string
  active: boolean
  onSelect: () => void
  onWarm: () => void
  onDelete: () => void
  onArchive: () => void
  onRename: (title: string) => void
  onPin: (pinned: boolean) => void
}): JSX.Element {
  const sdk = useSDK()
  const dialog = useDialog()
  const [hover, setHover] = createSignal(false)
  const [menu, setMenu] = createSignal(false)
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  let tab: HTMLButtonElement | undefined
  const startEdit = () => {
    setDraft(props.session.title || "")
    setEditing(true)
  }
  const finishEditing = (restoreFocus: boolean) => {
    setEditing(false)
    if (restoreFocus) queueMicrotask(() => tab?.focus())
  }
  const commit = (restoreFocus = false) => {
    if (!editing()) return
    const next = draft().trim()
    finishEditing(restoreFocus)
    if (next && next !== (props.session.title || "")) props.onRename(next)
  }
  const cancel = (restoreFocus = false) => {
    finishEditing(restoreFocus)
    setDraft("")
  }
  return (
    <div
      class="session-sidebar__session"
      role="presentation"
      data-active={props.active ? "true" : undefined}
      data-pinned={props.session.time?.pinned ? "true" : undefined}
      data-actions={(hover() || menu()) && !editing() ? "true" : undefined}
      data-menu-open={menu() ? "true" : undefined}
      data-editing={editing() ? "true" : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocusIn={() => setHover(true)}
      onFocusOut={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setHover(false)
      }}
    >
      <Show
        when={editing()}
        fallback={
          <button
            ref={tab}
            type="button"
            class="session-sidebar__session-main"
            aria-current={props.active ? "page" : undefined}
            aria-label={props.session.title || "Session"}
            aria-description={props.activity}
            data-session-id={props.session.id}
            onPointerEnter={props.onWarm}
            onFocus={props.onWarm}
            onClick={props.onSelect}
            onDblClick={(event) => {
              event.preventDefault()
              startEdit()
            }}
          >
            <span class="session-sidebar__session-status" aria-hidden="true">
              <Show
                when={props.session.time?.pinned}
                fallback={
                  <Show when={props.activity} fallback={<IconMessageSquare size={13} strokeWidth={1.5} />}>
                    <StatusDot
                      status={
                        props.activity === "Working"
                          ? "active"
                          : props.activity === "Needs you" || props.activity === "Retrying"
                            ? "pending"
                            : "done"
                      }
                      size={8}
                    />
                  </Show>
                }
              >
                <IconPinFilled size={10} strokeWidth={1.5} />
              </Show>
            </span>
            <span class="session-sidebar__session-title" title="Double-click to rename">
              {props.session.title || "Session"}
            </span>
            <Show when={props.activity}>
              <span class="session-sidebar__activity" data-attention={props.activity === "Needs you"}>
                {props.activity}
              </span>
            </Show>
          </button>
        }
      >
        <input
          ref={(el) =>
            queueMicrotask(() => {
              el.focus()
              el.select()
            })
          }
          class="session-sidebar__session-input"
          aria-label="Rename session"
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              commit(true)
            } else if (e.key === "Escape") {
              e.preventDefault()
              cancel(true)
            }
          }}
          onBlur={() => commit()}
          spellcheck={false}
          autocomplete="off"
        />
      </Show>
      <Show when={!editing()}>
        {/* Uncontrolled on purpose: the row mirrors the menu's state for its
            styling, but does not drive it. A controlled `open` raced the
            trigger's pointerdown/click pair under load and the menu could
            close in the same gesture that opened it. */}
        <DropdownMenu onOpenChange={setMenu}>
          <DropdownMenu.Trigger
            class="session-sidebar__session-menu-button"
            title="Session actions"
            aria-label={`Session actions for ${props.session.title || "Session"}`}
            tabindex={props.active || hover() || menu() ? 0 : -1}
          >
            <IconMoreH size={12} strokeWidth={1.5} />
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content class="session-sidebar__session-menu-popover">
              <DropdownMenu.Item onSelect={() => props.onPin(!props.session.time?.pinned)}>
                <Show when={props.session.time?.pinned} fallback={<IconPin size={12} strokeWidth={1.5} />}>
                  <IconPinFilled size={12} strokeWidth={1.5} />
                </Show>
                <DropdownMenu.ItemLabel>{props.session.time?.pinned ? "Unpin" : "Pin"}</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item
                onSelect={() =>
                  dialog.show(() => (
                    <DialogGitHubPublication
                      sessionID={props.session.id}
                      title={props.session.title || "Session"}
                      sdk={sdk}
                    />
                  ))
                }
              >
                <DropdownMenu.ItemLabel>Publish task commit…</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={startEdit}>
                <DropdownMenu.ItemLabel>Rename</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <SessionReviewAction id={props.session.id} title={props.session.title || "Session review"} />
              <DropdownMenu.Item onSelect={props.onArchive}>
                <IconArchive size={12} strokeWidth={1.5} />
                <DropdownMenu.ItemLabel>Archive</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item class="session-sidebar__session-menu-danger" onSelect={props.onDelete}>
                <IconTrash size={12} strokeWidth={1.5} />
                <DropdownMenu.ItemLabel>Delete</DropdownMenu.ItemLabel>
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu>
      </Show>
    </div>
  )
}
