import { useData } from "@synsci/ui/context"
import { useFilteredList } from "@synsci/ui/hooks"
import {
  createEffect,
  on,
  Component,
  Show,
  For,
  onMount,
  onCleanup,
  Switch,
  Match,
  createMemo,
  createResource,
  createSignal,
} from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createFocusSignal } from "@solid-primitives/active-element"
import { useLocal } from "@/context/local"
import { useFile, type FileSelection } from "@/context/file"
import {
  ContentPart,
  DEFAULT_PROMPT,
  isPromptEqual,
  Prompt,
  usePrompt,
  ImageAttachmentPart,
  AgentPart,
  ConversationAttachmentPart,
  FileAttachmentPart,
} from "@/context/prompt"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useGlobalSDK } from "@/context/global-sdk"
import { useNavigate, useParams } from "@solidjs/router"
import { useSync } from "@/context/sync"
import { useComments } from "@/context/comments"
import { FileIcon } from "@synsci/ui/file-icon"
import { Button } from "@synsci/ui/button"
import { Icon } from "@synsci/ui/icon"
import { Tooltip } from "@synsci/ui/tooltip"
import { IconButton } from "@synsci/ui/icon-button"
import { getDirectory, getFilename, getFilenameTruncated } from "@synsci/util/path"
import { useDialog } from "@synsci/ui/context/dialog"
import { ImagePreview } from "@synsci/ui/image-preview"
import { useCommand } from "@/context/command"
import { Persist, persisted } from "@/utils/persist"
import { Identifier } from "@/utils/id"
import { Worktree as WorktreeState } from "@/utils/worktree"
import { useLanguage } from "@/context/language"
import { useGlobalSync } from "@/context/global-sync"
import { usePlatform } from "@/context/platform"
import { createOpenScienceClient, type Message, type Part } from "@synsci/sdk/v2/client"
import { Binary } from "@synsci/util/binary"
import { showToast } from "@synsci/ui/toast"
import { uiStore } from "@/atlas/store/ui"
import { confirmDialog } from "@/atlas/dialogs"
import { projectHref, projectPathname } from "@/utils/project-route"
import { createMediaQuery } from "@solid-primitives/media"
import { ModelSettingsPopover } from "./model-settings-popover"
import { ComposerTools } from "./composer-tools"
import {
  loadedSkillNamesThisTurn,
  recordRecentSkill,
  skillAction,
  skillCatalogSnapshot,
  skillPreferences,
  SKILL_PREFERENCES_EVENT,
} from "@/atlas/skill-permissions"
import { DialogSettings } from "./dialog-settings"
import { settingsApi } from "./settings/api"
import { WorkingFolderChip, type WorkingRootChoice } from "./working-folder"
import "./prompt-input.css"
import {
  ATTACHMENT_ACCEPT,
  MAX_ATTACHMENT_BYTES,
  attachmentFormat,
  attachmentMime,
  attachmentSize,
} from "./prompt-attachment"
import {
  CAPABILITY_PREFERENCES_EVENT,
  delegatedSpecialist,
  delegationSettings,
  DELEGATION_AUTONOMY,
  DELEGATION_LEVELS,
  type CapabilityPreferences,
  type DelegationAutonomy,
  type DelegationLevel,
  type DelegationSettings,
  publishCapabilityPreferences,
} from "./prompt-capabilities"
import { canRestoreFailedSubmission } from "./prompt-submission"
import { getNodeLength, isPillNode, setCursorPosition } from "./prompt-editor-cursor"
import { applyHighlight, clearHighlight, slashTokenRanges } from "./prompt-highlight"
import { submitComposerPrompt, type ComposerPromptInput } from "./prompt-runtime"
import { listenComposerSend } from "./composer-send"
import { appendQuote } from "./composer-quote"
import { excerpt, SelectionTools } from "./SelectionTools"
import { requestFailure, requestStatus } from "@/utils/request-error"
import {
  slashBlurb,
  slashGroup,
  slashIcon,
  slashMode,
  slashMatches,
  slashOptionId,
  slashActionSkill,
  slashEdit,
  slashTokenAt,
  SLASH_NATIVE,
  SLASH_SESSION,
  SLASH_QUERY_LIMIT,
  sortSlash,
  sortSlashGroups,
  type SlashCommand,
  type SlashMode,
} from "./prompt-slash"
import {
  DEFAULT_RESEARCH_ACCESS_MODE,
  RESEARCH_ACCESS_OPTIONS,
  researchAccessLabel as accessLabel,
  researchAccessMode,
  type ResearchAccessMode,
} from "./research-access"

type PendingPrompt = {
  abort: AbortController
  cleanup: VoidFunction
}

const pending = new Map<string, PendingPrompt>()

interface PromptInputProps {
  class?: string
  ref?: (el: HTMLDivElement) => void
  newSessionWorktree?: string
  onNewSessionWorktreeReset?: () => void
  onSubmit?: () => void
}

interface ResearchAccessSnapshot {
  root: string
  mode: ResearchAccessMode
  requestedMode: ResearchAccessMode
  managed: boolean
  sandboxStatus: { available: boolean; reason?: string }
}

type ResearchSliderOption = { value: string; label: string }

const ResearchSlider: Component<{
  label: string
  value: string
  options: ResearchSliderOption[]
  disabled?: boolean
  onSelect: (value: string) => void
}> = (props) => {
  const move = (event: KeyboardEvent) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    const target = event.target
    const scope = event.currentTarget
    if (!(target instanceof HTMLButtonElement)) return
    if (!(scope instanceof HTMLElement)) return
    const options = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    const current = options.indexOf(target)
    if (current < 0) return
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? options.length - 1
          : event.key === "ArrowRight"
            ? (current + 1) % options.length
            : (current - 1 + options.length) % options.length
    event.preventDefault()
    options[next]?.focus()
    options[next]?.click()
  }

  return (
    <div class="workspace-composer__research-setting workspace-composer__research-slider">
      <span class="workspace-composer__research-setting-label workspace-composer__research-slider-label">
        {props.label}
      </span>
      <div role="radiogroup" aria-label={props.label} onKeyDown={move}>
        <For each={props.options}>
          {(option) => (
            <button
              type="button"
              role="radio"
              aria-checked={props.value === option.value}
              tabindex={props.value === option.value ? 0 : -1}
              disabled={props.disabled}
              onClick={() => props.onSelect(option.value)}
            >
              {option.label}
            </button>
          )}
        </For>
      </div>
    </div>
  )
}

export const PromptInput: Component<PromptInputProps> = (props) => {
  const navigate = useNavigate()
  const sdk = useSDK()
  const globalSDK = useGlobalSDK()
  const sync = useSync()
  const globalSync = useGlobalSync()
  const platform = usePlatform()
  const local = useLocal()
  let openModelCatalog: (() => void) | undefined
  const files = useFile()
  const prompt = usePrompt()
  const dataContext = useData()
  const commentCount = createMemo(() => prompt.context.items().filter((item) => !!item.comment?.trim()).length)
  const layout = useLayout()
  const comments = useComments()
  const params = useParams()
  const dialog = useDialog()
  const command = useCommand()
  const language = useLanguage()
  let editorRef!: HTMLDivElement
  let fileInputRef!: HTMLInputElement
  let scrollRef!: HTMLDivElement
  let slashPopoverRef!: HTMLDivElement
  let researchToolsRef: HTMLDetailsElement | undefined
  const settings = async <T,>(path: string, init?: RequestInit) => {
    const response = await sdk.request(path, init)
    const text = await response.text()
    if (!response.ok) throw new Error(text || `${response.status} ${response.statusText}`)
    return JSON.parse(text) as T
  }
  const [capabilitiesResource, capabilityActions] = createResource(() =>
    settings<CapabilityPreferences>("/settings/preferences"),
  )
  // Reading an errored resource throws into the app's only error boundary,
  // so one failed preferences request took the whole workspace down. The
  // composer runs with defaults until the preferences arrive.
  const capabilities = () => (capabilitiesResource.error ? undefined : capabilitiesResource.latest)
  onMount(() => {
    const update = (event: Event) => {
      if (!(event instanceof CustomEvent)) return
      capabilityActions.mutate(event.detail as CapabilityPreferences)
    }
    globalThis.addEventListener(CAPABILITY_PREFERENCES_EVENT, update)
    onCleanup(() => globalThis.removeEventListener(CAPABILITY_PREFERENCES_EVENT, update))
  })
  const saveCapabilities = (patch: Partial<CapabilityPreferences>) => {
    const previous = capabilities()
    if (!previous) return
    const next = { ...previous, ...patch }
    capabilityActions.mutate(next)
    void settings<CapabilityPreferences>("/settings/preferences", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    })
      .then((value) => {
        capabilityActions.mutate(value)
        publishCapabilityPreferences(value)
      })
      .catch((error) => {
        capabilityActions.mutate(previous)
        showToast({
          title: "Couldn't update research preferences",
          description: error instanceof Error ? error.message : String(error),
        })
      })
  }
  const delegation = createMemo(() => delegationSettings(capabilities()))
  const narrow = createMediaQuery("(max-width: 719px)")
  const configuredConnectorCount = createMemo(
    () =>
      Object.values(globalSync.data.config.mcp ?? {}).filter(
        (value) => !!value && typeof value === "object" && "type" in value,
      ).length,
  )
  const saveDelegation = (patch: { level?: DelegationLevel; autonomy?: DelegationAutonomy }) => {
    const current = delegation()
    const next = {
      level: patch.level ?? current.level,
      workerModel: current.workerModel,
      autonomy: patch.autonomy ?? current.autonomy,
    }
    saveCapabilities({
      delegation_enabled: next.level !== "off",
      delegation_level: next.level,
      delegation_worker_model: next.workerModel ?? null,
      delegation_autonomy: next.autonomy,
    })
  }
  const projectAccess = async (projectID: string, init?: RequestInit) => {
    const response = await sdk.request(`/project/${encodeURIComponent(projectID)}/access`, init)
    if (!response.ok) {
      const detail = await response.text().catch(() => "")
      throw new Error(detail || `${response.status} ${response.statusText}`)
    }
    return (await response.json()) as ResearchAccessSnapshot
  }
  const loadResearchAccess = async (projectID: string): Promise<ResearchAccessSnapshot> => {
    return projectAccess(projectID)
  }
  const [researchAccess, researchAccessControls] = createResource(
    () => sdk.projectID || false,
    async (projectID) => ({ projectID, value: await loadResearchAccess(projectID) }),
  )
  const [researchAccessSaving, setResearchAccessSaving] = createSignal(false)
  // Windows: no command can start until a Git Bash that works in the sandbox is there.
  // A signal, not a resource: the check can take seconds, and the composer must not wait for it.
  const [needsShell, setNeedsShell] = createSignal(false)
  const checkShell = () =>
    settingsApi<{ shell?: { ok: boolean } }>(globalSDK.url, platform.fetch ?? fetch, "/settings/sandbox")
      .then((value) => setNeedsShell(value.shell?.ok === false))
      .catch(() => {})
  onMount(() => void checkShell())
  // Where a not-yet-created session will work; the chip sends it with create.
  const [pendingWorkingRoot, setPendingWorkingRoot] = createSignal<WorkingRootChoice>(undefined)
  const currentResearchAccess = () => {
    if (researchAccess.error) return
    const current = researchAccess.latest
    if (!current || current.projectID !== sdk.projectID) return
    return current.value
  }
  const selectedResearchAccess = createMemo(() => {
    const current = currentResearchAccess()
    return current ? researchAccessMode(current) : DEFAULT_RESEARCH_ACCESS_MODE
  })
  const researchAccessLabel = createMemo(() => accessLabel(selectedResearchAccess()))

  const applyResearchAccess = async (mode: ResearchAccessMode, target: HTMLButtonElement) => {
    target.focus()
    const projectID = sdk.projectID
    const initial = currentResearchAccess()
    if (!projectID || !initial || researchAccessSaving()) return
    if (researchAccessMode(initial) === mode) return
    if (mode === "full") {
      const confirmed = await confirmDialog(dialog, {
        title: "Enable Full access?",
        message:
          "Full access disables the execution sandbox and routine action prompts, including package installs. Paid compute still asks once: approve a Modal job for the session or project and its time allowance covers the jobs that follow, until it is spent.",
        confirmLabel: "Enable Full access",
        danger: true,
      })
      if (!confirmed) return
    }

    setResearchAccessSaving(true)
    try {
      const confirmed = await projectAccess(projectID, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode, ...(mode === "ask" ? {} : { root: initial.root }) }),
      })
      researchAccessControls.mutate({ projectID, value: confirmed })
      const effective = researchAccessMode(confirmed)
      if (effective !== mode) {
        showToast({
          title: "Access is limited by managed settings",
          description: `The effective mode remains ${accessLabel(effective)}.`,
        })
        return
      }
      showToast({ variant: "success", title: `${accessLabel(effective)} enabled` })
    } catch (error) {
      showToast({
        title: "Couldn't update action approval",
        description: error instanceof Error ? error.message : String(error),
      })
      void researchAccessControls.refetch()
    } finally {
      setResearchAccessSaving(false)
    }
  }

  const refreshResearchAccess = () => {
    if (!sdk.projectID || researchAccessSaving()) return
    void researchAccessControls.refetch()
  }
  const trustSubscription = sdk.event.on("project.trust.changed", (event) => {
    if (event.properties.status.projectID !== sdk.projectID) return
    refreshResearchAccess()
  })
  const accessSubscription = sdk.event.on("project.access.changed", (event) => {
    if (event.properties.status.projectID !== sdk.projectID) return
    refreshResearchAccess()
  })
  const instanceSubscription = sdk.event.on("server.instance.disposed", refreshResearchAccess)
  onCleanup(trustSubscription)
  onCleanup(accessSubscription)
  onCleanup(instanceSubscription)

  const mirror = { input: false }

  const scrollCursorIntoView = () => {
    const container = scrollRef
    const selection = window.getSelection()
    if (!container || !selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0)
    if (!editorRef.contains(range.startContainer)) return

    const rect = range.getBoundingClientRect()
    if (!rect.height) return

    const containerRect = container.getBoundingClientRect()
    const top = rect.top - containerRect.top + container.scrollTop
    const bottom = rect.bottom - containerRect.top + container.scrollTop
    const padding = 12

    if (top < container.scrollTop + padding) {
      container.scrollTop = Math.max(0, top - padding)
      return
    }

    if (bottom > container.scrollTop + container.clientHeight - padding) {
      container.scrollTop = bottom - container.clientHeight + padding
    }
  }

  const queueScroll = () => {
    requestAnimationFrame(scrollCursorIntoView)
  }

  const sessionKey = createMemo(() => `${params.dir}${params.id ? "/" + params.id : ""}`)
  const tabs = createMemo(() => layout.tabs(sessionKey))

  const attach = () => {
    queueMicrotask(() => fileInputRef.click())
  }

  const resetResearchTools = () => {
    for (const choice of researchToolsRef?.querySelectorAll<HTMLDetailsElement>(
      ".workspace-composer__research-choice[open]",
    ) ?? []) {
      choice.open = false
    }
  }

  const closeResearchTools = () => {
    resetResearchTools()
    if (researchToolsRef) researchToolsRef.open = false
  }

  const toggleResearchChoice = (event: Event) => {
    const choice = event.currentTarget
    if (!(choice instanceof HTMLDetailsElement) || !choice.open) return
    for (const item of researchToolsRef?.querySelectorAll<HTMLDetailsElement>(
      ".workspace-composer__research-choice[open]",
    ) ?? []) {
      if (item !== choice) item.open = false
    }
  }

  const navigateResearchChoices = (event: KeyboardEvent) => {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
    const target = event.target
    const scope = event.currentTarget
    if (!(target instanceof HTMLButtonElement) || target.getAttribute("role") !== "radio") return
    if (!(scope instanceof HTMLElement)) return
    const choices = Array.from(scope.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    const index = choices.indexOf(target)
    if (index < 0 || choices.length === 0) return
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? choices.length - 1
          : event.key === "ArrowDown" || event.key === "ArrowRight"
            ? (index + 1) % choices.length
            : (index <= 0 ? choices.length : index) - 1
    const choice = choices[next]
    if (!choice) return
    event.preventDefault()
    choice.focus()
    choice.click()
  }

  const commentInReview = (path: string) => {
    const sessionID = params.id
    if (!sessionID) return false

    const diffs = sync.data.session_diff[sessionID]
    if (!diffs) return false
    return diffs.some((diff) => diff.file === path)
  }

  const openComment = (item: { path: string; commentID?: string; commentOrigin?: "review" | "file" }) => {
    if (!item.commentID) return

    const focus = { file: item.path, id: item.commentID }
    comments.setActive(focus)

    const wantsReview = item.commentOrigin === "review" || (item.commentOrigin !== "file" && commentInReview(item.path))
    if (wantsReview) {
      layout.fileTree.open()
      layout.fileTree.setTab("changes")
      requestAnimationFrame(() => comments.setFocus(focus))
      return
    }

    layout.fileTree.open()
    layout.fileTree.setTab("all")
    const tab = files.tab(item.path)
    tabs().open(tab)
    files.load(item.path)
    requestAnimationFrame(() => comments.setFocus(focus))
  }

  const recent = createMemo(() => {
    const all = tabs().all()
    const active = tabs().active()
    const order = active ? [active, ...all.filter((x) => x !== active)] : all
    const seen = new Set<string>()
    const paths: string[] = []

    for (const tab of order) {
      const path = files.pathFromTab(tab)
      if (!path) continue
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
    }

    return paths
  })
  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  const status = createMemo(
    () =>
      sync.data.session_status[params.id ?? ""] ?? {
        type: "idle",
      },
  )
  const working = createMemo(() => status()?.type !== "idle")
  // A background worker outlives the turn that dispatched it: the lead is
  // idle and the composer open while the worker's report is still on its
  // way, arriving as a new turn. Say so where the person is about to type.
  const backgroundWorkers = createMemo(() => {
    const sessionID = params.id
    if (!sessionID || working()) return 0
    let count = 0
    for (const message of sync.data.message[sessionID] ?? []) {
      if (message.role !== "assistant") continue
      for (const part of sync.data.part[message.id] ?? []) {
        if (part.type !== "tool" || part.tool !== "task" || part.state.status !== "completed") continue
        const metadata = part.state.metadata as { background?: boolean; outcome?: string; jobId?: string } | undefined
        if (metadata?.background !== true || metadata.outcome !== undefined || !metadata.jobId) continue
        const child = sync.data.session_status[metadata.jobId]
        if (child && child.type !== "idle") count++
      }
    }
    return count
  })
  const imageAttachments = createMemo(
    () => prompt.current().filter((part) => part.type === "image") as ImageAttachmentPart[],
  )

  const [store, setStore] = createStore<{
    popover: "at" | "conversation" | "slash" | null
    historyIndex: number
    savedPrompt: Prompt | null
    dragging: "files" | "quote" | false
    mode: "normal" | "shell"
    intent: SlashMode | null
    slashInline: boolean
    applyingHistory: boolean
    bootstrapID?: string
    bootstrapDirectory?: string
  }>({
    popover: null,
    historyIndex: -1,
    savedPrompt: null,
    dragging: false,
    mode: "normal",
    intent: null,
    slashInline: false,
    applyingHistory: false,
    bootstrapID: undefined,
    bootstrapDirectory: undefined,
  })

  const [submitting, setSubmitting] = createSignal(false)

  const placeholder = createMemo(() => {
    if (submitting()) return "Sending…"
    if (store.mode === "shell") return language.t("prompt.placeholder.shell")
    // Enter adds to the running turn; only the button and Esc stop it, so a
    // message typed mid-turn is never lost to an accidental abort.
    if (working() && !store.intent && commentCount() === 0) return language.t("prompt.placeholder.working")
    if (backgroundWorkers() > 0 && !store.intent && commentCount() === 0)
      return language.t(
        backgroundWorkers() === 1 ? "prompt.placeholder.backgroundWorker" : "prompt.placeholder.backgroundWorkers",
        { count: backgroundWorkers() },
      )
    if (store.intent === "plan") return "Describe your task to generate a plan…"
    if (store.intent === "goal") return "Describe your goal and the measurable outcome…"
    if (commentCount() > 1) return language.t("prompt.placeholder.summarizeComments")
    if (commentCount() === 1) return language.t("prompt.placeholder.summarizeComment")
    return language.t("prompt.placeholder.normal")
  })

  const MAX_HISTORY = 100
  // History exists to recall text, not to re-send screenshots: image parts
  // are persisted without their data (a single attachment can be 20 MB and
  // the store holds 100 entries). Entries written before this are stripped
  // when they load.
  const stripImages = (entry: Prompt): Prompt =>
    entry.map((part) => (part.type === "image" ? { ...part, dataUrl: "" } : part))
  const stripHistory = (value: unknown) => {
    if (!value || typeof value !== "object") return value
    const entries = (value as { entries?: unknown }).entries
    if (!Array.isArray(entries)) return value
    return { ...value, entries: entries.map((entry) => (Array.isArray(entry) ? stripImages(entry as Prompt) : entry)) }
  }
  const [history, setHistory] = persisted(
    { ...Persist.global("prompt-history", ["prompt-history.v1"]), migrate: stripHistory },
    createStore<{
      entries: Prompt[]
    }>({
      entries: [],
    }),
  )
  const [shellHistory, setShellHistory] = persisted(
    { ...Persist.global("prompt-history-shell", ["prompt-history-shell.v1"]), migrate: stripHistory },
    createStore<{
      entries: Prompt[]
    }>({
      entries: [],
    }),
  )

  const clonePromptParts = (prompt: Prompt): Prompt =>
    prompt.map((part) => {
      if (part.type === "text") return { ...part }
      if (part.type === "image") return { ...part }
      if (part.type === "agent") return { ...part }
      if (part.type === "conversation") return { ...part }
      return {
        ...part,
        selection: part.selection ? { ...part.selection } : undefined,
      }
    })

  const promptLength = (prompt: Prompt) =>
    prompt.reduce((len, part) => len + ("content" in part ? part.content.length : 0), 0)

  // Persisted history carries image parts without their data; those cannot
  // be re-sent, so restore only the parts that still have content.
  const restorable = (p: Prompt): Prompt => {
    const parts = p.filter((part) => part.type !== "image" || !!part.dataUrl)
    return parts.length ? parts : DEFAULT_PROMPT
  }

  const applyHistoryPrompt = (entry: Prompt, position: "start" | "end") => {
    const p = restorable(entry)
    const length = position === "start" ? 0 : promptLength(p)
    setStore("applyingHistory", true)
    prompt.set(p, length)
    requestAnimationFrame(() => {
      editorRef.focus()
      setCursorPosition(editorRef, length)
      setStore("applyingHistory", false)
      queueScroll()
    })
  }

  const getCaretState = () => {
    const selection = window.getSelection()
    const textLength = promptLength(prompt.current())
    if (!selection || selection.rangeCount === 0) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    const anchorNode = selection.anchorNode
    if (!anchorNode || !editorRef.contains(anchorNode)) {
      return { collapsed: false, cursorPosition: 0, textLength }
    }
    return {
      collapsed: selection.isCollapsed,
      cursorPosition: getCursorPosition(editorRef),
      textLength,
    }
  }

  const isFocused = createFocusSignal(() => editorRef)

  const [composing, setComposing] = createSignal(false)
  const isImeComposing = (event: KeyboardEvent) => event.isComposing || composing() || event.keyCode === 229

  const readAttachment = async (file: File): Promise<ImageAttachmentPart | undefined> => {
    const mime = attachmentMime(file)
    if (!mime) {
      showToast({
        variant: "error",
        title: "File not attached",
        description: `${file.name} is not a supported image, PDF, text, code, or scientific data file.`,
      })
      return
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      showToast({
        variant: "error",
        title: "File not attached",
        description: `${file.name} is ${attachmentSize(file.size)}; attachments are limited to ${attachmentSize(MAX_ATTACHMENT_BYTES)}.`,
      })
      return
    }

    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error ?? new Error("file read failed"))
      reader.readAsDataURL(file)
    }).then(
      (value) => value,
      (error: unknown) => {
        showToast({
          variant: "error",
          title: "File not attached",
          description: error instanceof Error ? error.message : String(error),
        })
        return undefined
      },
    )
    if (!dataUrl) return

    return {
      type: "image",
      id: crypto.randomUUID(),
      filename: file.name,
      mime,
      dataUrl,
      size: file.size,
    }
  }

  // FileReader can finish after a send or a conversation switch. Hold the
  // original draft's identity, but keep edits made while the files are read.
  let revision = 0
  const addAttachments = async (files: File[]) => {
    const owner = revision
    for (const file of files) {
      const attachment = await readAttachment(file)
      if (owner !== revision || !editorRef?.isConnected) return
      if (!attachment) continue
      const cursorPosition = prompt.cursor() ?? getCursorPosition(editorRef)
      prompt.set([...prompt.current(), attachment], cursorPosition)
    }
  }

  const removeImageAttachment = (id: string) => {
    const current = prompt.current()
    const next = current.filter((part) => part.type !== "image" || part.id !== id)
    prompt.set(next, prompt.cursor())
  }

  const handlePaste = async (event: ClipboardEvent) => {
    if (!isFocused()) return
    const clipboardData = event.clipboardData
    if (!clipboardData) return

    event.preventDefault()
    event.stopPropagation()

    const items = Array.from(clipboardData.items)
    const fileItems = items.filter((item) => item.kind === "file")
    const files = fileItems.flatMap((item) => {
      const file = item.getAsFile()
      return file && attachmentMime(file) ? [file] : []
    })

    if (files.length > 0) return addAttachments(files)

    if (fileItems.length > 0) {
      showToast({
        title: language.t("prompt.toast.pasteUnsupported.title"),
        description: language.t("prompt.toast.pasteUnsupported.description"),
      })
      return
    }

    const plainText = clipboardData.getData("text/plain") ?? ""
    if (!plainText) return
    addPart({ type: "text", content: plainText, start: 0, end: 0 })
  }

  let internal = false
  let selected: { plain: string; source: string } | undefined
  const dragStart = (event: DragEvent) => {
    internal = event.target instanceof Node && !!editorRef.closest(".workspace-composer")?.contains(event.target)
    const selection = document.getSelection()
    const passage =
      !internal && event.target instanceof Node && selection?.containsNode(event.target, true)
        ? excerpt("[data-quote-source]", selection)
        : undefined
    selected = passage && selection ? { plain: selection.toString().trim(), source: passage.text } : undefined
  }
  const dragEnd = () => {
    internal = false
    selected = undefined
    setStore("dragging", false)
  }
  createEffect(
    on(
      [sessionKey, () => sdk.scope, submitting, () => store.mode],
      () => {
        revision++
        dragEnd()
      },
      { defer: true },
    ),
  )

  const dropTarget = (event: DragEvent) => {
    if (
      dialog.active ||
      event.defaultPrevented ||
      internal ||
      !prompt.ready() ||
      submitting() ||
      composing() ||
      store.mode !== "normal"
    )
      return false
    const panel =
      editorRef.closest('[data-component="conversation-center"]') ?? editorRef.closest(".workspace-composer")
    if (!(event.target instanceof Element) || !panel?.contains(event.target)) return false
    const input = event.target.closest("input,textarea,select,[contenteditable]")
    return !input || input === editorRef
  }
  const handleGlobalDragOver = (event: DragEvent) => {
    const data = event.dataTransfer
    if (!data) return
    const files = data.types.includes("Files")
    const target = dropTarget(event)
    const kind = target && (files ? "files" : data.types.includes("text/plain") && "quote")
    setStore("dragging", kind)
    if (event.defaultPrevented || (!kind && !files)) return
    event.preventDefault()
    data.dropEffect = kind ? "copy" : "none"
  }
  const handleGlobalDragLeave = (event: DragEvent) => {
    if (!event.relatedTarget) setStore("dragging", false)
  }
  const handleGlobalDrop = (event: DragEvent) => {
    const target = dropTarget(event)
    const data = event.dataTransfer
    const files = Array.from(data?.files ?? [])
    const passage = selected
    dragEnd()
    if (files.length || data?.types.includes("Files")) {
      event.preventDefault()
      if (target) void addAttachments(files)
      return
    }
    if (!target) {
      // Do not let native contenteditable insertion bypass draft checks.
      if (event.target instanceof Node && editorRef.contains(event.target)) event.preventDefault()
      return
    }
    event.preventDefault()
    const plain = data?.getData("text/plain")?.replace(/\r\n?/g, "\n").trim()
    if (!plain) return
    const text = passage?.plain === plain ? passage.source : plain
    if (text.length > 16000)
      return showToast({
        title: "Select a shorter passage",
        description: "Quotes can contain up to 16,000 characters.",
      })
    if (!prompt.quote(params.id, text)) showToast({ title: "Return to the chat composer before adding a quote." })
  }

  onMount(() => {
    document.addEventListener("dragstart", dragStart)
    document.addEventListener("dragend", dragEnd)
    document.addEventListener("dragover", handleGlobalDragOver)
    document.addEventListener("dragleave", handleGlobalDragLeave)
    document.addEventListener("drop", handleGlobalDrop)
    if (!params.id || params.id === "new") queueMicrotask(() => editorRef.focus())
  })
  onCleanup(() => {
    revision++
    document.removeEventListener("dragstart", dragStart)
    document.removeEventListener("dragend", dragEnd)
    document.removeEventListener("dragover", handleGlobalDragOver)
    document.removeEventListener("dragleave", handleGlobalDragLeave)
    document.removeEventListener("drop", handleGlobalDrop)
  })

  createEffect(() => {
    if (!isFocused()) setStore("popover", null)
  })

  // Safety: reset composing state on focus change to prevent stuck state
  // This handles edge cases where compositionend event may not fire
  createEffect(() => {
    if (!isFocused()) setComposing(false)
  })

  type AtOption =
    | { type: "agent"; name: string; display: string; description?: string }
    | { type: "file"; path: string; display: string; recent?: boolean }

  // Subagents a person may hand a job to directly: `@explore find …` sends
  // the message as a brief to that worker (the runtime turns the mention into
  // a Task). Hidden workers stay out of the list; primary agents are picked
  // with the agent chip, not mentioned.
  const agentList = createMemo<AtOption[]>(() => {
    const agents = Array.isArray(sync.data.agent) ? sync.data.agent : []
    return (
      agents
        .filter((agent) => agent.mode === "subagent" && !agent.hidden)
        // The filter matches the name only: a description that happens to
        // contain the typed letters is not a reason to list a worker.
        .map((agent) => ({
          type: "agent" as const,
          name: agent.name,
          display: agent.name,
          description: agent.description,
        }))
    )
  })

  const handleAtSelect = (option: AtOption | undefined) => {
    if (!option) return
    if (option.type === "agent") {
      addPart({ type: "agent", name: option.name, content: "@" + option.name, start: 0, end: 0 })
    } else {
      addPart({ type: "file", path: option.path, content: "@" + option.path, start: 0, end: 0 })
    }
  }

  const atKey = (x: AtOption | undefined) => {
    if (!x) return ""
    return x.type === "agent" ? `agent:${x.name}` : `file:${x.path}`
  }

  // Open tabs ride at the top of the picker as "Recent"; a handful is a
  // shortcut, the whole tab strip would bury the search results.
  const AT_RECENT = 5

  const {
    grouped: atGrouped,
    groups: atGroups,
    filter: atFilter,
    flat: atFlat,
    active: atActive,
    setActive: setAtActive,
    onInput: atOnInput,
    onKeyDown: atOnKeyDown,
    select: selectAt,
  } = useFilteredList<AtOption>({
    items: async (query) => {
      const agents = agentList()
      const open = recent().slice(0, AT_RECENT)
      const seen = new Set(open)
      const pinned: AtOption[] = open.map((path) => ({ type: "file", path, display: path, recent: true }))
      const paths = await files.searchFilesAndDirectories(query)
      const fileOptions: AtOption[] = paths
        .filter((path) => !seen.has(path))
        .map((path) => ({ type: "file", path, display: path }))
      return [...agents, ...pinned, ...fileOptions]
    },
    key: atKey,
    filterKeys: ["display"],
    groupBy: (item) => {
      if (item.type === "agent") return "agent"
      if (item.recent) return "recent"
      return "file"
    },
    sortGroupsBy: (a, b) => {
      const rank = (category: string) => {
        if (category === "agent") return 0
        if (category === "recent") return 1
        return 2
      }
      return rank(a.category) - rank(b.category)
    },
    onSelect: handleAtSelect,
  })

  type ConversationOption = {
    sourceSessionID: string
    label: string
    throughMessageID?: string
    updated: number
  }

  const conversationOptions = createMemo<ConversationOption[]>(() =>
    sync.data.session
      .filter((session) => !session.parentID && session.id !== params.id && !session.time?.archived)
      .map((session) => ({
        sourceSessionID: session.id,
        label: session.title?.trim() || "Untitled conversation",
        throughMessageID: sync.data.message[session.id]?.at(-1)?.id,
        updated: session.time?.updated ?? session.time?.created ?? 0,
      }))
      .toSorted((a, b) => b.updated - a.updated || a.label.localeCompare(b.label)),
  )

  const handleConversationSelect = (option: ConversationOption | undefined) => {
    if (!option) return
    addPart({
      type: "conversation",
      sourceSessionID: option.sourceSessionID,
      throughMessageID: option.throughMessageID,
      label: option.label,
      content: `#${option.label}`,
      start: 0,
      end: 0,
    })
  }

  const {
    flat: conversationFlat,
    active: conversationActive,
    setActive: setConversationActive,
    onInput: conversationOnInput,
    onKeyDown: conversationOnKeyDown,
    select: selectConversation,
  } = useFilteredList<ConversationOption>({
    items: async () => conversationOptions(),
    key: (option) => option?.sourceSessionID,
    filterKeys: ["label"],
    sortBy: (a, b) => b.updated - a.updated || a.label.localeCompare(b.label),
    onSelect: handleConversationSelect,
  })

  const skillStorage = (() => {
    try {
      return globalThis.localStorage
    } catch {
      return undefined
    }
  })()
  const [skillPreferenceRevision, setSkillPreferenceRevision] = createSignal(0)
  onMount(() => {
    const refresh = () => setSkillPreferenceRevision((value) => value + 1)
    globalThis.addEventListener(SKILL_PREFERENCES_EVENT, refresh)
    globalThis.addEventListener("storage", refresh)
    onCleanup(() => {
      globalThis.removeEventListener(SKILL_PREFERENCES_EVENT, refresh)
      globalThis.removeEventListener("storage", refresh)
    })
  })
  const currentSkillPreferences = createMemo(() => {
    skillPreferenceRevision()
    return skillPreferences(skillStorage)
  })
  const loadedSkills = createMemo(() => {
    const sessionID = params.id
    if (!sessionID || sessionID === "new") return []
    return loadedSkillNamesThisTurn(sync.data.message[sessionID] ?? [], sync.data.part)
  })
  const skillSnapshot = createMemo(() => {
    const preferences = currentSkillPreferences()
    return skillCatalogSnapshot(sync.data.skill ?? [], {
      permission: sync.data.config.permission,
      pinned: preferences.pinned,
      recent: preferences.recent,
      loadedThisTurn: loadedSkills(),
    })
  })

  const slashCommands = createMemo<SlashCommand[]>(() => {
    const usage: Record<string, string> = {
      compact: "/compact [focus]",
      plan: "/plan [objective]",
      goal: "/goal [objective]",
    }
    const catalog = new Map(sync.data.command.map((item) => [item.name, item]))
    const permitted = (name: string) => skillAction(sync.data.config.permission, name) !== "deny"
    const local = command.options
      .filter((item) => item.slash && !item.disabled && (item.slash !== "stop" || working()))
      .map((item) => ({
        id: item.id,
        actionID: item.id,
        trigger: item.slash!,
        title: item.title,
        description: item.description,
        usage: `/${item.slash}`,
        keybind: item.keybind,
        source: "builtin" as const,
        category: "session" as const,
        type: "action" as const,
      }))
    const localTriggers = new Set(local.map((item) => item.trigger))
    const builtin = SLASH_NATIVE.filter((name) => !localTriggers.has(name) && permitted(name)).map((name) => {
      const item = catalog.get(name)
      return {
        id: `command.${name}`,
        trigger: name,
        title: name,
        description: item?.description,
        usage: usage[name],
        source: "builtin" as const,
        category: (name === "compact" ? "session" : "research") as "session" | "research",
        type: slashMode({ trigger: name }) ? ("mode" as const) : ("action" as const),
      }
    })
    // The rarer built-ins ride along as session actions. `stop` only makes
    // sense while a turn is running, and a local action owns its trigger.
    const session = SLASH_SESSION.filter(
      (name) => name !== "stop" && !localTriggers.has(name) && catalog.has(name) && permitted(name),
    ).map((name) => {
      const item = catalog.get(name)!
      return {
        id: `command.${name}`,
        trigger: name,
        title: name,
        description: item.description,
        usage: item.usage,
        source: "builtin" as const,
        category: (item.category ?? "session") as SlashCommand["category"],
        type: "action" as const,
      }
    })
    const project = sync.data.command
      .filter((item) => item.source !== "builtin" && !localTriggers.has(item.name) && permitted(item.name))
      .map((item) => ({
        id: `command.${item.name}`,
        trigger: item.name,
        title: item.name,
        description: item.description,
        usage: item.usage,
        source: (item.source === "mcp" ? "mcp" : "project") as SlashCommand["source"],
        category: (item.category ?? "project") as SlashCommand["category"],
        type: "action" as const,
      }))

    const reserved = new Set<string>([
      ...builtin.map((item) => item.trigger),
      ...local.map((item) => item.trigger),
      ...session.map((item) => item.trigger),
      ...project.map((item) => item.trigger),
    ])

    // Every permitted, user-facing skill is a slash entry. Selecting one
    // prefills `/<name> ` and the agent's skill tool takes it from there. A
    // real command owns its trigger when names collide.
    const loaded = new Set(skillSnapshot().loadedThisTurn.map((skill) => skill.name))
    const pinned = new Set(skillSnapshot().pinned.map((skill) => skill.name))
    const recent = new Set(skillSnapshot().recent.map((skill) => skill.name))
    // `stop` is also shipped as a skill so the agent can honour it; the menu
    // only offers it while a turn is running.
    const skills = skillSnapshot()
      .allowed.filter((skill) => !reserved.has(skill.name) && (skill.name !== "stop" || working()))
      .map((s) => ({
        id: `skill.${s.name}`,
        trigger: s.name,
        title: s.name,
        description: slashBlurb(s.summary || s.description),
        usage: `/${s.name} [request]`,
        searchText: [s.description, ...(s.tags ?? [])].filter(Boolean).join(" "),
        source: "skill" as const,
        category: "skill" as const,
        type: slashActionSkill(s.name) ? ("action" as const) : ("skill" as const),
        skillCategory: s.category,
        skillTags: s.tags,
        skillState: (loaded.has(s.name)
          ? "loaded"
          : pinned.has(s.name)
            ? "pinned"
            : recent.has(s.name)
              ? "recent"
              : s.recommended
                ? "recommended"
                : undefined) as SlashCommand["skillState"],
      }))

    return [...builtin, ...local, ...session, ...project, ...skills].map((item) => ({
      ...item,
      description: slashBlurb(item.description),
    }))
  })

  const slashItems = (query: string) => {
    const items = store.slashInline
      ? slashCommands().filter((item) => item.type === "skill" || item.type === "mode")
      : slashCommands()
    return slashMatches(items, query, SLASH_QUERY_LIMIT)
  }

  // A selected skill or command stays plain text in the prompt but reads as a
  // token: every known `/trigger` in any composer on the page is painted
  // through one document-level highlight, recomputed after each prompt change.
  const SLASH_HIGHLIGHT = "composer-slash"
  const paintSlashTokens = () => {
    const triggers = new Set(slashCommands().map((item) => item.trigger))
    const editors = document.querySelectorAll<HTMLElement>('[data-component="prompt-input"]')
    const ranges = Array.from(editors).flatMap((editor) => slashTokenRanges(editor, triggers))
    applyHighlight(SLASH_HIGHLIGHT, ranges)
  }
  createEffect(
    on([() => prompt.current(), slashCommands], () => {
      requestAnimationFrame(paintSlashTokens)
    }),
  )
  onCleanup(() => clearHighlight(SLASH_HIGHLIGHT))

  const setIntent = (intent: SlashMode | null) => {
    setStore("intent", intent)
    setStore("mode", "normal")
    setStore("popover", null)
    requestAnimationFrame(() => editorRef.focus({ preventScroll: true }))
  }

  const enterIntent = (intent: SlashMode) => {
    editorRef.textContent = ""
    prompt.set([{ type: "text", content: "", start: 0, end: 0 }], 0)
    setIntent(intent)
  }

  const replaceSlash = (value: string, restoreFocus = true) => {
    const selection = window.getSelection()
    const cursor = getCursorPosition(editorRef)
    const text = prompt
      .current()
      .map((part) => ("content" in part ? part.content : ""))
      .join("")
    const edit = slashEdit(text, cursor, value)
    if (!selection || selection.rangeCount === 0 || !edit) return false

    const range = selection.getRangeAt(0)
    setRangeEdge(range, "start", edit.start)
    setRangeEdge(range, "end", edit.end)
    range.deleteContents()

    if (edit.value) {
      const node = document.createTextNode(edit.value)
      range.insertNode(node)
      range.setStart(node, edit.value.length)
    }

    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    handleInput()
    if (restoreFocus) requestAnimationFrame(() => editorRef.focus({ preventScroll: true }))
    return true
  }

  const insertEditorText = (cursor: number, value: string) => {
    editorRef.focus({ preventScroll: true })
    setCursorPosition(editorRef, cursor)
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return cursor

    const range = selection.getRangeAt(0)
    const node = document.createTextNode(value)
    range.deleteContents()
    range.insertNode(node)
    range.setStart(node, value.length)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    handleInput()
    return cursor + value.length
  }

  const handleSlashSelect = (cmd: SlashCommand | undefined) => {
    if (!cmd) return
    setStore("popover", null)

    if (cmd.source === "skill") recordRecentSkill(cmd.trigger, skillStorage)

    const intent = slashMode(cmd)
    if (intent) {
      if (!replaceSlash("")) return
      setIntent(intent)
      return
    }

    if (cmd.type === "skill") {
      replaceSlash(`/${cmd.trigger} `)
      return
    }

    if (cmd.actionID) {
      if (!replaceSlash("")) return
      command.trigger(cmd.actionID, "slash")
      return
    }

    editorRef.textContent = ""
    prompt.set([{ type: "text", content: "", start: 0, end: 0 }], 0)
    void handleSubmit(new Event("submit"), cmd.trigger)
  }

  const {
    groups: slashGroups,
    flat: slashFlat,
    active: slashActive,
    setActive: setSlashActive,
    onInput: slashOnInput,
    onKeyDown: slashOnKeyDown,
    refetch: slashRefetch,
    select: selectSlash,
  } = useFilteredList<SlashCommand>({
    items: slashItems,
    key: (x) => x?.id,
    filterKeys: ["trigger", "title", "description", "usage", "searchText"],
    groupBy: slashGroup,
    sortBy: sortSlash,
    sortGroupsBy: sortSlashGroups,
    onSelect: handleSlashSelect,
  })

  // A bare `/` lists the whole library. Rows mount in slices so opening the
  // menu stays cheap; the slice grows as the user scrolls or arrows past it.
  const SLASH_SLICE = 48
  const [slashRendered, setSlashRendered] = createSignal(SLASH_SLICE)
  const slashVisible = createMemo(() => {
    let remaining = slashRendered()
    const result: Array<{ category: string; items: SlashCommand[] }> = []
    for (const group of slashGroups()) {
      if (remaining <= 0) break
      const items = group.items.slice(0, remaining)
      result.push({ category: group.category, items })
      remaining -= items.length
    }
    return result
  })
  const revealSlash = () => setSlashRendered((current) => Math.min(slashFlat().length, current + SLASH_SLICE))

  // Keyboard navigation may land on a row that is not mounted yet.
  createEffect(() => {
    const activeId = slashActive()
    if (!activeId) return
    const index = slashFlat().findIndex((item) => item.id === activeId)
    if (index >= slashRendered()) setSlashRendered(index + SLASH_SLICE)
  })
  createEffect(on(slashGroups, () => setSlashRendered(SLASH_SLICE), { defer: true }))

  const createPill = (part: FileAttachmentPart | AgentPart | ConversationAttachmentPart) => {
    const pill = document.createElement("span")
    pill.textContent = part.content
    pill.setAttribute("data-type", part.type)
    if (part.type === "file") pill.setAttribute("data-path", part.path)
    if (part.type === "agent") pill.setAttribute("data-name", part.name)
    if (part.type === "conversation") {
      pill.textContent = `#${part.label}`
      pill.setAttribute("data-session-id", part.sourceSessionID)
      pill.setAttribute("data-label", part.label)
      if (part.throughMessageID) pill.setAttribute("data-through-message-id", part.throughMessageID)
    }
    pill.setAttribute("contenteditable", "false")
    pill.style.userSelect = "text"
    pill.style.cursor = "default"
    return pill
  }

  const isNormalizedEditor = () =>
    Array.from(editorRef.childNodes).every((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? ""
        if (!text.includes("\u200B")) return true
        if (text !== "\u200B") return false

        const prev = node.previousSibling
        const next = node.nextSibling
        const prevIsBr = prev?.nodeType === Node.ELEMENT_NODE && (prev as HTMLElement).tagName === "BR"
        const nextIsBr = next?.nodeType === Node.ELEMENT_NODE && (next as HTMLElement).tagName === "BR"
        if (!prevIsBr && !nextIsBr) return false
        if (nextIsBr && !prevIsBr && prev) return false
        return true
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return false
      const el = node as HTMLElement
      if (el.dataset.type === "file") return true
      if (el.dataset.type === "agent") return true
      if (el.dataset.type === "conversation") return true
      return el.tagName === "BR"
    })

  const renderEditor = (parts: Prompt) => {
    editorRef.innerHTML = ""
    for (const part of parts) {
      if (part.type === "text") {
        editorRef.appendChild(createTextFragment(part.content))
        continue
      }
      if (part.type === "file" || part.type === "agent" || part.type === "conversation") {
        editorRef.appendChild(createPill(part))
      }
    }
  }

  createEffect(
    on([() => sync.data.command, () => sync.data.skill, () => sync.data.config.permission], () => slashRefetch(), {
      defer: true,
    }),
  )

  const scrollPopoverRow = (viewport: HTMLElement | undefined, element: HTMLElement | null) => {
    if (!viewport || !element) return
    const frame = viewport.getBoundingClientRect()
    const top = frame.top + viewport.clientTop
    const bottom = top + viewport.clientHeight
    const row = element.getBoundingClientRect()
    if (row.top < top) {
      viewport.scrollTop -= top - row.top
      return
    }
    if (row.bottom > bottom) viewport.scrollTop += row.bottom - bottom
  }

  const scrollSlashActive = () => {
    const activeId = slashActive()
    if (!activeId || !slashPopoverRef) return
    scrollPopoverRow(slashPopoverRef, slashPopoverRef.querySelector<HTMLElement>(`[data-slash-id="${activeId}"]`))
  }

  // The @ picker reads the way Cursor's does: the name first, its folder
  // dimmed beside it, grouped under "Recent" and "Files & folders", and the
  // active row's place in the tree drawn in a pane alongside the list.
  let atPopoverRef: HTMLDivElement | undefined
  const atVisible = createMemo(() => {
    const label = (category: string) => {
      if (category === "agent") return "Agents"
      if (category === "recent") return "Recent"
      if (category === "file") return atFilter().trim() ? "" : "Files & folders"
      return ""
    }
    return atGroups().map((group) => ({
      category: group.category,
      label: label(group.category),
      items: group.items,
    }))
  })
  const atCurrent = createMemo(() => {
    const active = atActive()
    return atFlat().find((item) => atKey(item) === active) ?? atFlat()[0]
  })
  const atPreview = createMemo(() => {
    const item = atCurrent()
    if (!item || item.type !== "file") return
    const folder = item.path.endsWith("/")
    const segments = item.path.split("/").filter(Boolean)
    if (segments.length < 2) return
    return segments.map((name, index) => ({
      name,
      depth: index,
      path: segments.slice(0, index + 1).join("/"),
      type: index < segments.length - 1 || folder ? ("directory" as const) : ("file" as const),
      last: index === segments.length - 1,
    }))
  })
  const atOptionId = (item: AtOption) => `composer-at-${atKey(item).replace(/[^a-zA-Z0-9_-]/g, "_")}`
  // The worker's description, first clause only, dimmed beside its name the
  // way a file's folder is.
  const agentSummary = (item: AtOption) => {
    if (item.type !== "agent" || !item.description) return
    const first = item.description.split(/(?<=[.;:])\s/)[0] ?? item.description
    return first.length > 72 ? `${first.slice(0, 69).trimEnd()}…` : first
  }
  const atRowMeta = (item: Extract<AtOption, { type: "file" }>) => {
    const folder = item.path.endsWith("/")
    const trimmed = folder ? item.path.slice(0, -1) : item.path
    const parent = getDirectory(trimmed)
    // The folder icon says what the row is; a trailing slash would only repeat it.
    return {
      folder,
      name: getFilename(trimmed),
      parent: parent && parent !== "." ? parent.replace(/\/$/, "") : "",
    }
  }
  const scrollAtActive = () => {
    const item = atCurrent()
    if (!item || !atPopoverRef) return
    scrollPopoverRow(
      atPopoverRef,
      atPopoverRef.querySelector<HTMLElement>(`[data-at-key="${CSS.escape(atKey(item))}"]`),
    )
  }

  const selectPopoverActive = () => {
    if (store.popover === "at") {
      const items = atFlat()
      if (items.length === 0) return
      const active = atActive()
      const item = items.find((entry) => atKey(entry) === active) ?? items[0]
      selectAt(item)
      return
    }

    if (store.popover === "conversation") {
      const items = conversationFlat()
      if (items.length === 0) return
      const active = conversationActive()
      const item = items.find((entry) => entry.sourceSessionID === active) ?? items[0]
      selectConversation(item)
      return
    }

    if (store.popover === "slash") {
      const items = slashFlat()
      if (items.length === 0) return
      const active = slashActive()
      const item = items.find((entry) => entry.id === active) ?? items[0]
      selectSlash(item)
    }
  }

  createEffect(
    on(
      () => prompt.current(),
      (currentParts) => {
        const inputParts = currentParts.filter((part) => part.type !== "image") as Prompt

        if (mirror.input) {
          mirror.input = false
          if (isNormalizedEditor()) return

          const selection = window.getSelection()
          let cursorPosition: number | null = null
          if (selection && selection.rangeCount > 0 && editorRef.contains(selection.anchorNode)) {
            cursorPosition = getCursorPosition(editorRef)
          }

          renderEditor(inputParts)

          if (cursorPosition !== null) {
            setCursorPosition(editorRef, cursorPosition)
          }
          return
        }

        const domParts = parseFromDOM()
        if (isNormalizedEditor() && isPromptEqual(inputParts, domParts)) return

        const selection = window.getSelection()
        let cursorPosition: number | null = null
        if (selection && selection.rangeCount > 0 && editorRef.contains(selection.anchorNode)) {
          cursorPosition = getCursorPosition(editorRef)
        }

        renderEditor(inputParts)

        if (cursorPosition !== null) {
          setCursorPosition(editorRef, cursorPosition)
        }
      },
    ),
  )

  const parseFromDOM = (): Prompt => {
    const parts: Prompt = []
    let position = 0
    let buffer = ""

    const flushText = () => {
      const content = buffer.replace(/\r\n?/g, "\n").replace(/\u200B/g, "")
      buffer = ""
      if (!content) return
      parts.push({ type: "text", content, start: position, end: position + content.length })
      position += content.length
    }

    const pushFile = (file: HTMLElement) => {
      const content = file.textContent ?? ""
      parts.push({
        type: "file",
        path: file.dataset.path!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushAgent = (agent: HTMLElement) => {
      const content = agent.textContent ?? ""
      parts.push({
        type: "agent",
        name: agent.dataset.name!,
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const pushConversation = (conversation: HTMLElement) => {
      const content = conversation.textContent ?? ""
      parts.push({
        type: "conversation",
        sourceSessionID: conversation.dataset.sessionId!,
        throughMessageID: conversation.dataset.throughMessageId,
        label: conversation.dataset.label || content.replace(/^#/, "") || "Conversation",
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
    }

    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        buffer += node.textContent ?? ""
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return

      const el = node as HTMLElement
      if (el.dataset.type === "file") {
        flushText()
        pushFile(el)
        return
      }
      if (el.dataset.type === "agent") {
        flushText()
        pushAgent(el)
        return
      }
      if (el.dataset.type === "conversation") {
        flushText()
        pushConversation(el)
        return
      }
      if (el.tagName === "BR") {
        buffer += "\n"
        return
      }

      for (const child of Array.from(el.childNodes)) {
        visit(child)
      }
    }

    const children = Array.from(editorRef.childNodes)
    children.forEach((child, index) => {
      const isBlock = child.nodeType === Node.ELEMENT_NODE && ["DIV", "P"].includes((child as HTMLElement).tagName)
      visit(child)
      if (isBlock && index < children.length - 1) {
        buffer += "\n"
      }
    })

    flushText()

    if (parts.length === 0) parts.push(...DEFAULT_PROMPT)
    return parts
  }

  const handleInput = () => {
    const rawParts = parseFromDOM()
    const images = imageAttachments()
    const cursorPosition = getCursorPosition(editorRef)
    const rawText = rawParts.map((p) => ("content" in p ? p.content : "")).join("")
    const trimmed = rawText.replace(/\u200B/g, "").trim()
    const hasNonText = rawParts.some((part) => part.type !== "text")
    const shouldReset = trimmed.length === 0 && !hasNonText && images.length === 0

    if (shouldReset) {
      setStore("popover", null)
      if (store.historyIndex >= 0 && !store.applyingHistory) {
        setStore("historyIndex", -1)
        setStore("savedPrompt", null)
      }
      if (prompt.dirty()) {
        mirror.input = true
        prompt.set(DEFAULT_PROMPT, 0)
      }
      queueScroll()
      return
    }

    const shellMode = store.mode === "shell"
    const slashMatch = shellMode ? undefined : slashTokenAt(rawText, cursorPosition)

    if (!shellMode) {
      const atMatch = rawText.substring(0, cursorPosition).match(/@(\S*)$/)
      const conversationMatch = rawText.substring(0, cursorPosition).match(/#([^\s#]*)$/)

      if (atMatch) {
        atOnInput(atMatch[1])
        setStore("popover", "at")
      } else if (conversationMatch) {
        conversationOnInput(conversationMatch[1])
        setStore("popover", "conversation")
      } else if (slashMatch) {
        setStore("slashInline", slashMatch.inline)
        slashOnInput(slashMatch.query)
        setStore("popover", "slash")
        requestAnimationFrame(() => {
          if (slashPopoverRef) slashPopoverRef.scrollTop = 0
        })
      } else {
        setStore("popover", null)
        setStore("slashInline", false)
      }
    } else {
      setStore("popover", null)
    }

    if (store.historyIndex >= 0 && !store.applyingHistory) {
      setStore("historyIndex", -1)
      setStore("savedPrompt", null)
    }

    mirror.input = true
    prompt.set([...rawParts, ...images], cursorPosition)
    queueScroll()
  }

  const setRangeEdge = (range: Range, edge: "start" | "end", offset: number) => {
    let remaining = offset
    const nodes = Array.from(editorRef.childNodes)

    for (const node of nodes) {
      const length = getNodeLength(node)
      const isText = node.nodeType === Node.TEXT_NODE
      const isPill = isPillNode(node)
      const isBreak = node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName === "BR"

      if (isText && remaining <= length) {
        if (edge === "start") range.setStart(node, remaining)
        if (edge === "end") range.setEnd(node, remaining)
        return
      }

      if ((isPill || isBreak) && remaining <= length) {
        if (edge === "start" && remaining === 0) range.setStartBefore(node)
        if (edge === "start" && remaining > 0) range.setStartAfter(node)
        if (edge === "end" && remaining === 0) range.setEndBefore(node)
        if (edge === "end" && remaining > 0) range.setEndAfter(node)
        return
      }

      remaining -= length
    }
  }

  const addPart = (part: ContentPart) => {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return

    const cursorPosition = getCursorPosition(editorRef)
    const currentPrompt = prompt.current()
    const rawText = currentPrompt.map((p) => ("content" in p ? p.content : "")).join("")
    const textBeforeCursor = rawText.substring(0, cursorPosition)
    const atMatch = textBeforeCursor.match(/@(\S*)$/)
    const conversationMatch = textBeforeCursor.match(/#([^\s#]*)$/)

    if (part.type === "file" || part.type === "agent" || part.type === "conversation") {
      const pill = createPill(part)
      const gap = document.createTextNode(" ")
      const range = selection.getRangeAt(0)

      const match = part.type === "conversation" ? conversationMatch : atMatch
      if (match) {
        const start = match.index ?? cursorPosition - match[0].length
        setRangeEdge(range, "start", start)
        setRangeEdge(range, "end", cursorPosition)
      }

      range.deleteContents()
      range.insertNode(gap)
      range.insertNode(pill)
      range.setStartAfter(gap)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    } else if (part.type === "text") {
      const range = selection.getRangeAt(0)
      const fragment = createTextFragment(part.content)
      const last = fragment.lastChild
      range.deleteContents()
      range.insertNode(fragment)
      if (last) {
        if (last.nodeType === Node.TEXT_NODE) {
          const text = last.textContent ?? ""
          if (text === "\u200B") {
            range.setStart(last, 0)
          }
          if (text !== "\u200B") {
            range.setStart(last, text.length)
          }
        }
        if (last.nodeType !== Node.TEXT_NODE) {
          range.setStartAfter(last)
        }
      }
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }

    handleInput()
    setStore("popover", null)
  }

  const abort = async () => {
    const sessionID = params.id
    if (!sessionID) return Promise.resolve()
    const queued = pending.get(sessionID)
    if (queued) {
      queued.abort.abort()
      queued.cleanup()
      pending.delete(sessionID)
      return Promise.resolve()
    }
    return sdk.client.session
      .abort({
        sessionID,
      })
      .catch(() => {})
  }

  const addToHistory = (prompt: Prompt, mode: "normal" | "shell") => {
    const text = prompt
      .map((p) => ("content" in p ? p.content : ""))
      .join("")
      .trim()
    // Image data is stripped from history, so an image-only submission would
    // restore as an empty, unsendable entry; only text-bearing prompts are kept.
    if (!text) return

    const entry = stripImages(clonePromptParts(prompt))
    const currentHistory = mode === "shell" ? shellHistory : history
    const setCurrentHistory = mode === "shell" ? setShellHistory : setHistory
    const lastEntry = currentHistory.entries[0]
    if (lastEntry && isPromptEqual(lastEntry, entry)) return

    setCurrentHistory("entries", (entries) => [entry, ...entries].slice(0, MAX_HISTORY))
  }

  const navigateHistory = (direction: "up" | "down") => {
    const entries = store.mode === "shell" ? shellHistory.entries : history.entries
    const current = store.historyIndex

    if (direction === "up") {
      if (entries.length === 0) return false
      if (current === -1) {
        setStore("savedPrompt", clonePromptParts(prompt.current()))
        setStore("historyIndex", 0)
        applyHistoryPrompt(entries[0], "start")
        return true
      }
      if (current < entries.length - 1) {
        const next = current + 1
        setStore("historyIndex", next)
        applyHistoryPrompt(entries[next], "start")
        return true
      }
      return false
    }

    if (current > 0) {
      const next = current - 1
      setStore("historyIndex", next)
      applyHistoryPrompt(entries[next], "end")
      return true
    }
    if (current === 0) {
      setStore("historyIndex", -1)
      const saved = store.savedPrompt
      if (saved) {
        applyHistoryPrompt(saved, "end")
        setStore("savedPrompt", null)
        return true
      }
      applyHistoryPrompt(DEFAULT_PROMPT, "end")
      return true
    }

    return false
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Backspace") {
      const selection = window.getSelection()
      if (selection && selection.isCollapsed) {
        const node = selection.anchorNode
        const offset = selection.anchorOffset
        if (node && node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? ""
          if (/^\u200B+$/.test(text) && offset > 0) {
            const range = document.createRange()
            range.setStart(node, 0)
            range.collapse(true)
            selection.removeAllRanges()
            selection.addRange(range)
          }
        }
      }
    }

    if (event.key === "!" && store.mode === "normal") {
      const cursorPosition = getCursorPosition(editorRef)
      if (cursorPosition === 0) {
        setStore("mode", "shell")
        setStore("intent", null)
        setStore("popover", null)
        event.preventDefault()
        return
      }
    }
    if (store.mode === "shell") {
      const { collapsed, cursorPosition, textLength } = getCaretState()
      if (event.key === "Escape") {
        setStore("mode", "normal")
        event.preventDefault()
        return
      }
      if (event.key === "Backspace" && collapsed && cursorPosition === 0 && textLength === 0) {
        setStore("mode", "normal")
        event.preventDefault()
        return
      }
    }

    // Handle Shift+Enter BEFORE IME check - Shift+Enter is never used for IME input
    // and should always insert a newline regardless of composition state
    if (event.key === "Enter" && event.shiftKey) {
      addPart({ type: "text", content: "\n", start: 0, end: 0 })
      event.preventDefault()
      return
    }

    if (event.key === "Enter" && isImeComposing(event)) {
      return
    }

    // Arrow, Tab, and Enter belong to the OS input-method candidate window
    // while composing. Never let the slash list consume them.
    if (store.popover && isImeComposing(event)) return

    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey

    if (store.popover) {
      if (event.key === "Tab") {
        selectPopoverActive()
        event.preventDefault()
        return
      }
      const nav = event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter"
      const ctrlNav = ctrl && (event.key === "n" || event.key === "p")
      if (nav || ctrlNav) {
        if (store.popover === "at") {
          atOnKeyDown(event)
          requestAnimationFrame(scrollAtActive)
          event.preventDefault()
          return
        }
        if (store.popover === "conversation") {
          conversationOnKeyDown(event)
          event.preventDefault()
          return
        }
        if (store.popover === "slash") {
          slashOnKeyDown(event)
          requestAnimationFrame(scrollSlashActive)
        }
        event.preventDefault()
        return
      }
    }

    if (ctrl && event.code === "KeyG") {
      if (store.popover) {
        setStore("popover", null)
        event.preventDefault()
        return
      }
      if (working()) {
        abort()
        event.preventDefault()
      }
      return
    }

    // Tab in an empty composer cycles the primary agents, as in OpenCode;
    // with one agent there is nothing to cycle and Tab keeps moving focus.
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey && !store.popover) {
      if (local.agent.list().length > 1 && !prompt.dirty()) {
        local.agent.move(event.shiftKey ? -1 : 1)
        event.preventDefault()
        return
      }
    }

    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const { collapsed } = getCaretState()
      if (!collapsed) return

      const cursorPosition = getCursorPosition(editorRef)
      const textLength = promptLength(prompt.current())
      const textContent = prompt
        .current()
        .map((part) => ("content" in part ? part.content : ""))
        .join("")
      const isEmpty = textContent.trim() === "" || textLength <= 1
      const hasNewlines = textContent.includes("\n")
      const inHistory = store.historyIndex >= 0
      const atStart = cursorPosition <= (isEmpty ? 1 : 0)
      const atEnd = cursorPosition >= (isEmpty ? textLength - 1 : textLength)
      const allowUp = isEmpty || atStart || (!hasNewlines && !inHistory) || (inHistory && atEnd)
      const allowDown = isEmpty || atEnd || (!hasNewlines && !inHistory) || (inHistory && atStart)

      if (event.key === "ArrowUp") {
        if (!allowUp) return
        if (navigateHistory("up")) {
          event.preventDefault()
        }
        return
      }

      if (!allowDown) return
      if (navigateHistory("down")) {
        event.preventDefault()
      }
      return
    }

    // Note: Shift+Enter is handled earlier, before IME check
    if (event.key === "Enter" && !event.shiftKey) {
      handleSubmit(event)
    }
    if (event.key === "Escape") {
      if (store.popover) {
        setStore("popover", null)
      } else if (working()) {
        abort()
      }
    }
  }

  // `message`: a message sent for the person from elsewhere in the workspace
  // (composer-send.ts), through this same path; the composer's draft, its
  // attachments and its mode stay as they are.
  const handleSubmit = async (event: Event, action?: string, message?: string) => {
    event.preventDefault()

    // A first prompt may need to create its session (and sometimes a
    // worktree) before it has a real session ID. Keep that bootstrap single-
    // flight while the composer is showing its immediate acknowledgement.
    if (submitting()) return

    const direct = message !== undefined
    const currentPrompt = prompt.current()
    const text = direct
      ? message
      : action
        ? `/${action}`
        : currentPrompt.map((part) => ("content" in part ? part.content : "")).join("")
    const images = action || direct ? [] : imageAttachments().slice()
    const mode = action || direct ? "normal" : store.mode
    const intent = action || direct ? null : store.intent
    const composed = direct ? [] : currentPrompt

    const typedIntent = !intent && images.length === 0 ? text.trim().match(/^\/(plan|goal)$/)?.[1] : undefined
    if (typedIntent === "plan" || typedIntent === "goal") {
      enterIntent(typedIntent)
      return
    }

    if (text.trim().length === 0 && images.length === 0) return

    const errorMessage = (err: unknown) => requestFailure(err, "Request").description

    const clearInput = () => {
      prompt.reset()
      setStore("mode", "normal")
      setStore("popover", null)
    }

    const restoreInput = () => {
      if (direct) return
      prompt.set(currentPrompt, promptLength(currentPrompt))
      setStore("mode", mode)
      setStore("popover", null)
      requestAnimationFrame(() => {
        editorRef.focus()
        setCursorPosition(editorRef, promptLength(currentPrompt))
        queueScroll()
      })
    }

    const restoreInputAfterFailure = () => {
      if (direct || !canRestoreFailedSubmission(prompt.current(), store.mode)) return false
      restoreInput()
      return true
    }

    // Acknowledge Enter before the first network boundary. Persisting up to
    // 100 history entries can synchronously serialize several megabytes, so
    // keep that work off the input event's critical path.
    const acknowledgeSubmit = () => {
      setSubmitting(true)
      if (direct) return
      clearInput()
      if (!action) window.setTimeout(() => addToHistory(currentPrompt, mode), 0)
      setStore("historyIndex", -1)
      setStore("savedPrompt", null)
    }

    const researchEffort = "normal" as const
    const delegationConfig = delegation()
    const delegationEnabled = delegationConfig.level !== "off"
    const [head, ...tail] = text.split(" ")
    const name = text.startsWith("/") ? head.slice(1) : undefined
    const command = name ? sync.data.command.find((item) => item.name === name) : undefined
    const native = command?.source === "builtin" && command.menu
    const active = info()
    if (native && active && mode === "normal" && images.length === 0) {
      acknowledgeSubmit()
      props.onSubmit?.()
      const request = {
        sessionID: active.id,
        command: command.name,
        arguments: tail.join(" "),
        effort: researchEffort,
        delegation: delegationEnabled,
        delegationSettings: delegationConfig,
      } satisfies Parameters<typeof sdk.client.session.command>[0] & {
        effort: "normal"
        delegation: boolean
        delegationSettings: DelegationSettings
      }
      sdk.client.session.command(request).catch((err) => {
        showToast({
          title: language.t("prompt.toast.commandSendFailed.title"),
          description: errorMessage(err),
        })
        restoreInputAfterFailure()
      })
      setSubmitting(false)
      return
    }

    const currentModel = local.model.current()
    const currentAgent = local.agent.current()
    if (!currentModel || !currentAgent) {
      showToast({
        title: language.t("prompt.toast.modelAgentRequired.title"),
        description: language.t("prompt.toast.modelAgentRequired.description"),
      })
      return
    }

    const model = {
      modelID: currentModel.id,
      providerID: currentModel.provider.id,
    }
    const agent = currentAgent.name
    const variant = local.model.variant.prompt()
    const tier = local.model.tier.prompt()
    const contextLimit = local.model.context.prompt()

    const restoreBootstrap = () => {
      setSubmitting(false)
      restoreInput()
    }

    acknowledgeSubmit()

    const projectDirectory = sdk.directory
    const isNewSession = !params.id || params.id === "new"
    const worktreeSelection = props.newSessionWorktree ?? "main"

    let sessionDirectory = projectDirectory
    let client = sdk.client

    if (isNewSession) {
      if (worktreeSelection === "create") {
        const createdWorktree = await client.worktree
          .create({ directory: projectDirectory })
          .then((x) => x.data)
          .catch((err) => {
            showToast({
              title: language.t("prompt.toast.worktreeCreateFailed.title"),
              description: errorMessage(err),
            })
            return undefined
          })

        if (!createdWorktree?.directory) {
          showToast({
            title: language.t("prompt.toast.worktreeCreateFailed.title"),
            description: language.t("common.requestFailed"),
          })
          restoreBootstrap()
          return
        }
        WorktreeState.pending(createdWorktree.directory)
        sessionDirectory = createdWorktree.directory
      }

      if (worktreeSelection !== "main" && worktreeSelection !== "create") {
        sessionDirectory = worktreeSelection
      }

      if (sessionDirectory !== projectDirectory) {
        client = createOpenScienceClient({
          baseUrl: sdk.url,
          fetch: platform.fetch,
          directory: sessionDirectory,
          projectID: sdk.projectID,
          throwOnError: true,
        })
        globalSync.child(sessionDirectory, { projectID: sdk.projectID })
      }

      props.onNewSessionWorktreeReset?.()
    }

    let session = info()
    if (!session && isNewSession) {
      const candidate =
        store.bootstrapID && store.bootstrapDirectory === sessionDirectory
          ? store.bootstrapID
          : Identifier.descending("session")
      setStore({ bootstrapID: candidate, bootstrapDirectory: sessionDirectory })
      const workingRoot = pendingWorkingRoot()
      session = await client.session
        .create({ id: candidate, ...(workingRoot ? { workingRoot } : {}) })
        .then((x) => x.data ?? undefined)
        .catch(async (err) => {
          const recovery = await client.session
            .get({ sessionID: candidate })
            .then((x) => ({ recovered: x.data ?? undefined, error: undefined as unknown }))
            .catch((error) => ({ recovered: undefined, error }))
          const recovered = recovery.recovered
          if (recovered) return recovered
          const failure = requestFailure(err, "Create session", {
            ambiguousCreate: !recovery.error || requestStatus(recovery.error) !== 404,
            candidate,
          })
          showToast({
            title: failure.title,
            description: failure.description,
          })
          return undefined
        })
      if (session) {
        setStore({ bootstrapID: undefined, bootstrapDirectory: undefined })
        const project = sync.project
        const href = project
          ? projectHref(project, sessionDirectory, session.id)
          : projectPathname(sdk.scope, session.id)
        navigate(href)
      }
    }
    if (!session) {
      restoreBootstrap()
      return
    }
    props.onSubmit?.()

    if (mode === "shell") {
      client.session
        .shell({
          sessionID: session.id,
          agent,
          model,
          command: text,
        })
        .catch((err) => {
          const failure = requestFailure(err, "Send shell command")
          showToast({
            title: failure.title,
            description: failure.description,
          })
          restoreInputAfterFailure()
        })
      setSubmitting(false)
      return
    }

    if (intent) {
      const request = {
        sessionID: session.id,
        command: intent,
        arguments: text,
        agent,
        model: `${model.providerID}/${model.modelID}`,
        effort: researchEffort,
        delegation: delegationEnabled,
        delegationSettings: delegationConfig,
        variant,
        tier,
        context: contextLimit,
        parts: images.map((attachment) => ({
          id: Identifier.ascending("part"),
          type: "file" as const,
          mime: attachment.mime,
          url: attachment.dataUrl,
          filename: attachment.filename,
        })),
      } satisfies Parameters<typeof client.session.command>[0] & {
        effort: "normal"
        delegation: boolean
        delegationSettings: DelegationSettings
      }
      client.session.command(request).catch((err) => {
        const failure = requestFailure(err, `Start ${intent} mode`)
        showToast({
          title: failure.title,
          description: failure.description,
        })
        restoreInputAfterFailure()
      })
      setSubmitting(false)
      return
    }

    if (text.startsWith("/")) {
      const [cmdName, ...args] = text.split(" ")
      const commandName = cmdName.slice(1)
      // Catalogs load after first paint; an early slash command must not become
      // ordinary prompt text just because that background request is pending.
      const commands =
        sessionDirectory === projectDirectory && sync.data.command.some((command) => command.name === commandName)
          ? sync.data.command
          : await client.command
              .list()
              .then((response) => response.data)
              .catch((error) => {
                const failure = requestFailure(error, "Load commands")
                showToast({ title: failure.title, description: failure.description })
                return undefined
              })
      if (!commands) {
        setSubmitting(false)
        restoreInputAfterFailure()
        return
      }
      const customCommand = commands.find((command) => command.name === commandName)
      if (customCommand) {
        const request = {
          sessionID: session.id,
          command: commandName,
          arguments: args.join(" "),
          agent,
          model: `${model.providerID}/${model.modelID}`,
          effort: researchEffort,
          delegation: delegationEnabled,
          delegationSettings: delegationConfig,
          variant,
          tier,
          context: contextLimit,
          parts: images.map((attachment) => ({
            id: Identifier.ascending("part"),
            type: "file" as const,
            mime: attachment.mime,
            url: attachment.dataUrl,
            filename: attachment.filename,
          })),
        } satisfies Parameters<typeof client.session.command>[0] & {
          effort: "normal"
          delegation: boolean
          delegationSettings: DelegationSettings
        }
        client.session.command(request).catch((err) => {
          const failure = requestFailure(err, "Send command")
          showToast({
            title: failure.title,
            description: failure.description,
          })
          restoreInputAfterFailure()
        })
        setSubmitting(false)
        return
      }
    }

    const toAbsolutePath = (path: string) =>
      path.startsWith("/") ? path : (sessionDirectory + "/" + path).replace("//", "/")

    const fileAttachments = composed.filter((part) => part.type === "file") as FileAttachmentPart[]
    const agentAttachments = composed.filter((part) => part.type === "agent") as AgentPart[]
    const conversationAttachments = composed.filter(
      (part) => part.type === "conversation",
    ) as ConversationAttachmentPart[]

    const fileAttachmentParts = fileAttachments.map((attachment) => {
      const absolute = toAbsolutePath(attachment.path)
      const query = attachment.selection
        ? `?start=${attachment.selection.startLine}&end=${attachment.selection.endLine}`
        : ""
      return {
        id: Identifier.ascending("part"),
        type: "file" as const,
        mime: "text/plain",
        url: `file://${absolute}${query}`,
        filename: getFilename(attachment.path),
        source: {
          type: "file" as const,
          text: {
            value: attachment.content,
            start: attachment.start,
            end: attachment.end,
          },
          path: absolute,
        },
      }
    })

    const agentAttachmentParts = agentAttachments.map((attachment) => ({
      id: Identifier.ascending("part"),
      type: "agent" as const,
      name: attachment.name,
      source: {
        value: attachment.content,
        start: attachment.start,
        end: attachment.end,
      },
    }))
    const conversationAttachmentParts = conversationAttachments.map((attachment) => ({
      id: Identifier.ascending("part"),
      type: "conversation" as const,
      sourceSessionID: attachment.sourceSessionID,
      throughMessageID: attachment.throughMessageID,
      label: attachment.label,
    }))
    const specialist = delegatedSpecialist(
      capabilities()?.delegation_enabled ?? true,
      capabilities()?.delegation_specialist ?? null,
      agentAttachments.map((attachment) => attachment.name),
    )
    const delegationParts = specialist
      ? [
          {
            id: Identifier.ascending("part"),
            type: "agent" as const,
            name: specialist,
            source: { value: `@${specialist}`, start: 0, end: 0 },
          },
        ]
      : []

    const usedUrls = new Set(fileAttachmentParts.map((part) => part.url))

    const context = direct ? [] : prompt.context.items().slice()

    const commentItems = context.filter((item) => item.type === "file" && !!item.comment?.trim())

    const contextParts: Array<
      | {
          id: string
          type: "text"
          text: string
          synthetic?: boolean
        }
      | {
          id: string
          type: "file"
          mime: string
          url: string
          filename?: string
        }
    > = []

    const commentNote = (path: string, selection: FileSelection | undefined, comment: string) => {
      const start = selection ? Math.min(selection.startLine, selection.endLine) : undefined
      const end = selection ? Math.max(selection.startLine, selection.endLine) : undefined
      const range =
        start === undefined || end === undefined
          ? "this file"
          : start === end
            ? `line ${start}`
            : `lines ${start} through ${end}`

      return `The user made the following comment regarding ${range} of ${path}: ${comment}`
    }

    const addContextFile = (input: { path: string; selection?: FileSelection; comment?: string }) => {
      const absolute = toAbsolutePath(input.path)
      const query = input.selection ? `?start=${input.selection.startLine}&end=${input.selection.endLine}` : ""
      const url = `file://${absolute}${query}`

      const comment = input.comment?.trim()
      if (!comment && usedUrls.has(url)) return
      usedUrls.add(url)

      if (comment) {
        contextParts.push({
          id: Identifier.ascending("part"),
          type: "text",
          text: commentNote(input.path, input.selection, comment),
          synthetic: true,
        })
      }

      contextParts.push({
        id: Identifier.ascending("part"),
        type: "file",
        mime: "text/plain",
        url,
        filename: getFilename(input.path),
      })
    }

    for (const item of context) {
      if (item.type !== "file") continue
      addContextFile({ path: item.path, selection: item.selection, comment: item.comment })
    }

    const imageAttachmentParts = images.map((attachment) => ({
      id: Identifier.ascending("part"),
      type: "file" as const,
      mime: attachment.mime,
      url: attachment.dataUrl,
      filename: attachment.filename,
    }))

    const known = sessionDirectory === projectDirectory ? sync.data : globalSync.child(sessionDirectory)[0]
    const messageID = Identifier.after("message", known.message[session.id]?.at(-1)?.id)
    const textPart = {
      id: Identifier.ascending("part"),
      type: "text" as const,
      text,
    }
    const requestParts = [
      textPart,
      ...fileAttachmentParts,
      ...conversationAttachmentParts,
      ...contextParts,
      ...delegationParts,
      ...agentAttachmentParts,
      ...imageAttachmentParts,
    ]
    const sendParts = requestParts as unknown as ComposerPromptInput["parts"]

    const optimisticParts = requestParts.map((part) => ({
      ...part,
      sessionID: session.id,
      messageID,
    })) as unknown as Part[]

    const optimisticMessage: Message = {
      id: messageID,
      sessionID: session.id,
      role: "user",
      time: { created: Date.now() },
      agent,
      model,
    }

    const addOptimisticMessage = () => {
      if (sessionDirectory === projectDirectory) {
        sync.set(
          produce((draft) => {
            const messages = draft.message[session.id]
            if (!messages) {
              draft.message[session.id] = [optimisticMessage]
            } else {
              const result = Binary.search(messages, messageID, (m) => m.id)
              messages.splice(result.index, 0, optimisticMessage)
            }
            draft.part[messageID] = optimisticParts
              .filter((p) => !!p?.id)
              .slice()
              .sort((a, b) => a.id.localeCompare(b.id))
          }),
        )
        return
      }

      globalSync.child(sessionDirectory)[1](
        produce((draft) => {
          const messages = draft.message[session.id]
          if (!messages) {
            draft.message[session.id] = [optimisticMessage]
          } else {
            const result = Binary.search(messages, messageID, (m) => m.id)
            messages.splice(result.index, 0, optimisticMessage)
          }
          draft.part[messageID] = optimisticParts
            .filter((p) => !!p?.id)
            .slice()
            .sort((a, b) => a.id.localeCompare(b.id))
        }),
      )
    }

    const removeOptimisticMessage = () => {
      if (sessionDirectory === projectDirectory) {
        sync.set(
          produce((draft) => {
            const messages = draft.message[session.id]
            if (messages) {
              const result = Binary.search(messages, messageID, (m) => m.id)
              if (result.found) messages.splice(result.index, 1)
            }
            delete draft.part[messageID]
          }),
        )
        return
      }

      globalSync.child(sessionDirectory)[1](
        produce((draft) => {
          const messages = draft.message[session.id]
          if (messages) {
            const result = Binary.search(messages, messageID, (m) => m.id)
            if (result.found) messages.splice(result.index, 1)
          }
          delete draft.part[messageID]
        }),
      )
    }

    for (const item of commentItems) {
      prompt.context.remove(item.key)
    }

    addOptimisticMessage()
    setSubmitting(false)

    // The server renumbers a message whose id would sort below one it created
    // after the send (a step of the running turn, when the message is queued),
    // so the stored copy can arrive under another id. Its text part keeps
    // this id, which is how the optimistic copy knows to step aside.
    const settle = globalSDK.event.on(sessionDirectory, (event) => {
      if (event.type !== "message.part.updated" || event.properties.part.id !== textPart.id) return
      settle()
      if (event.properties.part.messageID !== messageID) removeOptimisticMessage()
    })

    const restoreSubmission = () => {
      settle()
      if (sessionDirectory === projectDirectory) {
        sync.set("session_status", session.id, { type: "idle" })
      }
      removeOptimisticMessage()
      for (const item of commentItems) {
        prompt.context.add({
          type: "file",
          path: item.path,
          selection: item.selection,
          comment: item.comment,
          commentID: item.commentID,
          commentOrigin: item.commentOrigin,
          preview: item.preview,
        })
      }
      restoreInputAfterFailure()
    }

    const waitForWorktree = async () => {
      const worktree = WorktreeState.get(sessionDirectory)
      if (!worktree || worktree.status !== "pending") return true

      if (sessionDirectory === projectDirectory) {
        sync.set("session_status", session.id, { type: "busy" })
      }

      const controller = new AbortController()

      pending.set(session.id, { abort: controller, cleanup: restoreSubmission })

      const abort = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ status: "failed", message: "aborted" })
          return
        }
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve({ status: "failed", message: "aborted" })
          },
          { once: true },
        )
      })

      const timeoutMs = 5 * 60 * 1000
      const timer = { id: undefined as number | undefined }
      const timeout = new Promise<Awaited<ReturnType<typeof WorktreeState.wait>>>((resolve) => {
        timer.id = window.setTimeout(() => {
          resolve({ status: "failed", message: language.t("workspace.error.stillPreparing") })
        }, timeoutMs)
      })

      const result = await Promise.race([WorktreeState.wait(sessionDirectory), abort, timeout]).finally(() => {
        if (timer.id === undefined) return
        clearTimeout(timer.id)
      })
      pending.delete(session.id)
      if (controller.signal.aborted) return false
      if (result.status === "failed") throw new Error(result.message)
      return true
    }

    const send = async () => {
      const ok = await waitForWorktree()
      if (!ok) return
      const request: ComposerPromptInput = {
        sessionID: session.id,
        agent,
        model,
        messageID,
        parts: sendParts,
        effort: researchEffort,
        delegation: delegationEnabled,
        delegationSettings: delegationConfig,
        variant,
        tier,
        context: contextLimit,
      }
      const controller = new AbortController()
      pending.set(session.id, { abort: controller, cleanup: restoreSubmission })
      if (sessionDirectory === projectDirectory) {
        sync.set("session_status", session.id, { type: "busy" })
      }
      const submitted = () => {
        if (pending.get(session.id)?.abort === controller) pending.delete(session.id)
      }
      // Stop owns capability negotiation locally; once submission begins the
      // session's server cancellation path owns the running request.
      await submitComposerPrompt(client, request, controller.signal, submitted)
        .catch((error) => {
          if (!controller.signal.aborted) throw error
        })
        .finally(submitted)
    }

    void send().catch((err) => {
      pending.delete(session.id)
      const failure = requestFailure(err, "Send prompt")
      showToast({ title: failure.title, description: failure.description })
      restoreSubmission()
    })
  }

  // A message sent for the person from elsewhere (the Browser pane's Hand back and continue).
  onMount(() => {
    onCleanup(
      prompt.onQuote((text) => {
        if (submitting() || composing() || store.mode !== "normal" || !editorRef?.isConnected) return false
        const key = sessionKey()
        const next = appendQuote(prompt.current(), text)
        const length = promptLength(next)
        setStore({ popover: null, historyIndex: -1, savedPrompt: null })
        prompt.set(next, length)
        requestAnimationFrame(() => {
          if (key !== sessionKey() || !editorRef?.isConnected) return
          editorRef.focus({ preventScroll: true })
          setCursorPosition(editorRef, length)
          queueScroll()
        })
        return true
      }),
    )
    const stop = listenComposerSend(
      () => (params.id && params.id !== "new" ? params.id : undefined),
      (text) => {
        if (submitting() || !local.model.current() || !local.agent.current()) return false
        void handleSubmit(new Event("submit"), undefined, text)
        return true
      },
    )
    onCleanup(stop)
  })

  createEffect(() => {
    const text = uiStore.prefill()
    if (!text || !editorRef) return
    const send = uiStore.prefillSend()
    editorRef.textContent = text
    prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
    uiStore.setPrefill(undefined)
    requestAnimationFrame(() => {
      editorRef.focus()
      setCursorPosition(editorRef, text.length)
      queueScroll()
      if (send) void handleSubmit(new Event("submit"))
    })
  })

  return (
    <div class="relative size-full flex flex-col gap-3">
      <Show when={store.popover}>
        <div
          ref={(el) => {
            if (store.popover === "slash") slashPopoverRef = el
            if (store.popover === "at") atPopoverRef = el
          }}
          class="workspace-composer__suggestions absolute inset-x-0 -top-3 -translate-y-full origin-bottom-left
                 min-h-10 overflow-auto no-scrollbar flex flex-col"
          id={store.popover === "slash" ? "composer-slash-listbox" : undefined}
          role={store.popover === "slash" ? "listbox" : undefined}
          aria-label={store.popover === "slash" ? "Commands and skills" : undefined}
          onMouseDown={(e) => e.preventDefault()}
        >
          <Switch>
            <Match when={store.popover === "at"}>
              <Show
                when={atFlat().length > 0}
                fallback={
                  // The file search is a network round trip and the rows only appear once the
                  // answer to the query being typed arrives, so an empty list mid-search is not
                  // yet "nothing matches".
                  <div class="workspace-composer__suggestion-empty">
                    <Show when={atGrouped.loading} fallback={language.t("prompt.popover.emptyResults")}>
                      {language.t("prompt.popover.searching")}
                    </Show>
                  </div>
                }
              >
                <div class="workspace-composer__at" data-preview={atPreview() ? "true" : undefined}>
                  <div
                    class="workspace-composer__at-list"
                    id="composer-at-listbox"
                    role="listbox"
                    aria-label="Files and folders"
                  >
                    <For each={atVisible()}>
                      {(group) => (
                        <section class="workspace-composer__slash-group" aria-label={group.label || "Results"}>
                          <Show when={group.label}>
                            <header class="workspace-composer__slash-heading" aria-hidden="true">
                              {group.label}
                            </header>
                          </Show>
                          <For each={group.items}>
                            {(item) => (
                              <button
                                type="button"
                                id={atOptionId(item)}
                                role="option"
                                aria-selected={atActive() === atKey(item)}
                                data-at-key={atKey(item)}
                                classList={{
                                  "workspace-composer__at-row": true,
                                  "is-active": atActive() === atKey(item),
                                }}
                                onClick={() => selectAt(item)}
                                onMouseEnter={() => setAtActive(atKey(item))}
                              >
                                <Show
                                  when={item.type === "file" ? item : undefined}
                                  fallback={
                                    <>
                                      <span class="workspace-composer__at-icon" aria-hidden="true">
                                        <Icon name="brain" size="small" />
                                      </span>
                                      <span class="workspace-composer__at-name">
                                        @{(item as { type: "agent"; name: string }).name}
                                      </span>
                                      <Show when={agentSummary(item)}>
                                        {(summary) => (
                                          <span class="workspace-composer__at-path" title={summary()}>
                                            {summary()}
                                          </span>
                                        )}
                                      </Show>
                                    </>
                                  }
                                >
                                  {(file) => {
                                    const meta = () => atRowMeta(file())
                                    return (
                                      <>
                                        <span class="workspace-composer__at-icon" aria-hidden="true">
                                          <FileIcon
                                            node={{ path: file().path, type: meta().folder ? "directory" : "file" }}
                                            class="size-4"
                                          />
                                        </span>
                                        <span class="workspace-composer__at-name">{meta().name}</span>
                                        <Show when={meta().parent}>
                                          <span class="workspace-composer__at-path" title={file().path}>
                                            {meta().parent}
                                          </span>
                                        </Show>
                                      </>
                                    )
                                  }}
                                </Show>
                              </button>
                            )}
                          </For>
                        </section>
                      )}
                    </For>
                  </div>
                  <Show when={atPreview()}>
                    {(crumbs) => (
                      <aside class="workspace-composer__at-preview" aria-hidden="true">
                        <For each={crumbs()}>
                          {(crumb) => (
                            <div
                              class="workspace-composer__at-crumb"
                              data-last={crumb.last ? "true" : undefined}
                              style={{ "--depth": crumb.depth }}
                            >
                              <FileIcon node={{ path: crumb.path, type: crumb.type }} class="size-4" />
                              <span>{crumb.name}</span>
                            </div>
                          )}
                        </For>
                      </aside>
                    )}
                  </Show>
                </div>
              </Show>
            </Match>
            <Match when={store.popover === "conversation"}>
              <Show
                when={conversationFlat().length > 0}
                fallback={
                  <div class="workspace-composer__suggestion-empty">No other conversations in this project</div>
                }
              >
                <div class="workspace-composer__suggestion-heading">Conversations</div>
                <For each={conversationFlat().slice(0, 12)}>
                  {(item) => (
                    <button
                      type="button"
                      classList={{
                        "workspace-composer__suggestion workspace-composer__conversation-row": true,
                        "bg-surface-raised-base-hover": conversationActive() === item.sourceSessionID,
                      }}
                      onClick={() => selectConversation(item)}
                      onMouseEnter={() => setConversationActive(item.sourceSessionID)}
                    >
                      <span class="workspace-composer__conversation-mark" aria-hidden="true">
                        #
                      </span>
                      <span>
                        <strong>{item.label}</strong>
                        <small>Reference a snapshot of this conversation</small>
                      </span>
                    </button>
                  )}
                </For>
              </Show>
            </Match>
            <Match when={store.popover === "slash"}>
              <Show
                when={slashFlat().length > 0}
                fallback={
                  <div class="workspace-composer__suggestion-empty">{language.t("prompt.popover.emptyCommands")}</div>
                }
              >
                {/* A suggestion refresh must not suspend the session and detach the focused editor. */}
                <For each={slashVisible()}>
                  {(group) => (
                    <section class="workspace-composer__slash-group" aria-label={group.category || "Results"}>
                      <Show when={group.category}>
                        <header class="workspace-composer__slash-heading" aria-hidden="true">
                          {group.category}
                        </header>
                      </Show>
                      <For each={group.items}>
                        {(cmd) => (
                          <button
                            type="button"
                            id={slashOptionId(cmd)}
                            role="option"
                            aria-selected={slashActive() === cmd.id}
                            data-slash-id={cmd.id}
                            classList={{
                              "workspace-composer__slash-row": true,
                              "is-active": slashActive() === cmd.id,
                            }}
                            onClick={() => selectSlash(cmd)}
                            onMouseEnter={() => setSlashActive(cmd.id)}
                          >
                            <span class="workspace-composer__slash-icon" aria-hidden="true">
                              <Icon name={slashIcon(cmd)} size="small" />
                            </span>
                            <span class="workspace-composer__slash-name">/{cmd.trigger}</span>
                            <span class="workspace-composer__slash-detail">{cmd.description || cmd.title}</span>
                            <Show when={command.keybind(cmd.id) || cmd.meta}>
                              <span class="workspace-composer__slash-meta">{command.keybind(cmd.id) || cmd.meta}</span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </section>
                  )}
                </For>
                <Show when={slashRendered() < slashFlat().length}>
                  <div
                    class="workspace-composer__slash-sentinel"
                    ref={(el) => {
                      const observer = new IntersectionObserver((entries) => {
                        if (entries.some((entry) => entry.isIntersecting)) revealSlash()
                      })
                      observer.observe(el)
                      onCleanup(() => observer.disconnect())
                    }}
                  />
                </Show>
              </Show>
            </Match>
          </Switch>
        </div>
      </Show>
      <SelectionTools area=".session-transcript" owner={sessionKey()} ask={(text) => prompt.quote(params.id, text)} />
      <Show when={store.mode === "normal" && !local.model.current()}>
        <div class="workspace-composer__setup" role="status">
          <span>
            <strong>Choose a model to start</strong>
            <small>
              {local.model.list().length
                ? "Select a connected model for this conversation."
                : "Connect a provider in Settings to choose a model."}
            </small>
          </span>
          <button
            type="button"
            onClick={(event) => {
              if (local.model.list().length && openModelCatalog) return openModelCatalog()
              const trigger = event.currentTarget
              dialog.show(() => <DialogSettings initial="models" returnFocus={trigger} />)
            }}
          >
            {local.model.list().length ? "Choose model" : "Set up model"}
          </button>
        </div>
      </Show>
      <Show when={needsShell() && selectedResearchAccess() !== "full"}>
        <div class="workspace-composer__setup" role="alert" data-tone="warning">
          <span>
            <strong>Commands cannot start yet</strong>
            <small>The sandbox on Windows needs its own Git Bash. Set it up once.</small>
          </span>
          <button
            type="button"
            onClick={(event) => {
              const trigger = event.currentTarget
              dialog.show(
                () => <DialogSettings initial="sandbox" returnFocus={trigger} />,
                () => void checkShell(),
              )
            }}
          >
            Set up
          </button>
        </div>
      </Show>
      <form
        onSubmit={handleSubmit}
        classList={{
          "group/prompt-input": true,
          "workspace-composer": true,
          "relative overflow-visible": true,
          "border-icon-info-active border-dashed": !!store.dragging,
          [props.class ?? ""]: !!props.class,
        }}
      >
        <Show when={store.dragging}>
          <div class="workspace-composer__dropzone absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <div class="workspace-composer__dropzone-copy">
              <Icon name={store.dragging === "quote" ? "comment" : "paperclip"} class="size-6" />
              <strong>
                {store.dragging === "quote" ? language.t("prompt.dropzone.quote") : language.t("prompt.dropzone.label")}
              </strong>
              <span>
                {store.dragging === "quote"
                  ? language.t("prompt.dropzone.quoteHint")
                  : language.t("prompt.dropzone.hint")}
              </span>
            </div>
          </div>
        </Show>
        <Show when={prompt.context.items().length > 0}>
          <div class="workspace-composer__context flex flex-nowrap items-start gap-2 overflow-x-auto no-scrollbar">
            <For each={prompt.context.items()}>
              {(item) => {
                const active = () => {
                  const a = comments.active()
                  return !!item.commentID && item.commentID === a?.id && item.path === a?.file
                }
                return (
                  <Tooltip
                    value={
                      <span class="flex max-w-[300px]">
                        <span class="text-text-invert-base truncate-start [unicode-bidi:plaintext] min-w-0">
                          {getDirectory(item.path)}
                        </span>
                        <span class="shrink-0">{getFilename(item.path)}</span>
                      </span>
                    }
                    placement="top"
                    openDelay={2000}
                  >
                    <div
                      classList={{
                        "workspace-composer__context-item group shrink-0 flex flex-col max-w-[220px]": true,
                        "cursor-pointer hover:bg-surface-interactive-weak": !!item.commentID && !active(),
                        "cursor-pointer bg-surface-interactive-hover hover:bg-surface-interactive-hover": active(),
                      }}
                      onClick={() => {
                        openComment(item)
                      }}
                    >
                      <div class="workspace-composer__context-heading flex items-center gap-1.5">
                        <FileIcon node={{ path: item.path, type: "file" }} class="shrink-0 size-3.5" />
                        <div class="flex items-center min-w-0">
                          <span class="text-text-strong whitespace-nowrap">{getFilenameTruncated(item.path, 14)}</span>
                          <Show when={item.selection}>
                            {(sel) => (
                              <span class="text-text-weak whitespace-nowrap shrink-0">
                                {sel().startLine === sel().endLine
                                  ? `:${sel().startLine}`
                                  : `:${sel().startLine}-${sel().endLine}`}
                              </span>
                            )}
                          </Show>
                        </div>
                        <IconButton
                          type="button"
                          icon="close-small"
                          variant="ghost"
                          class="workspace-composer__context-remove ml-auto"
                          onClick={(e) => {
                            e.stopPropagation()
                            if (item.commentID) comments.remove(item.path, item.commentID)
                            prompt.context.remove(item.key)
                          }}
                          aria-label={language.t("prompt.context.removeFile")}
                        />
                      </div>
                      <Show when={item.comment}>
                        {(comment) => <div class="workspace-composer__context-comment truncate">{comment()}</div>}
                      </Show>
                    </div>
                  </Tooltip>
                )
              }}
            </For>
          </div>
        </Show>
        <Show when={imageAttachments().length > 0}>
          <div class="workspace-composer__attachments" aria-label="Attached files">
            <For each={imageAttachments()}>
              {(attachment) => (
                <div
                  class="workspace-composer__attachment"
                  data-image={attachment.mime.startsWith("image/")}
                  data-attachment-status="attached"
                >
                  <a
                    href={attachment.dataUrl}
                    target="_blank"
                    rel="noreferrer"
                    class="workspace-composer__attachment-open"
                    aria-label={`${attachment.mime.startsWith("image/") ? "Preview" : "Open"} ${attachment.filename}`}
                    onClick={(event) => {
                      if (
                        dataContext.openAttachment?.({
                          filename: attachment.filename,
                          mime: attachment.mime,
                          url: attachment.dataUrl,
                        })
                      ) {
                        event.preventDefault()
                        return
                      }
                      if (!attachment.mime.startsWith("image/")) return
                      event.preventDefault()
                      dialog.show(() => <ImagePreview src={attachment.dataUrl} alt={attachment.filename} />)
                    }}
                  >
                    <Show
                      when={attachment.mime.startsWith("image/")}
                      fallback={
                        <div class="workspace-composer__attachment-icon" aria-hidden="true">
                          <FileIcon node={{ path: attachment.filename, type: "file" }} class="size-4" />
                        </div>
                      }
                    >
                      <img src={attachment.dataUrl} alt="" class="workspace-composer__attachment-preview" />
                    </Show>
                    <span class="workspace-composer__attachment-copy">
                      <strong title={attachment.filename}>{attachment.filename}</strong>
                      <span>
                        Attached · {attachmentFormat({ name: attachment.filename, type: attachment.mime })}
                        <Show when={attachment.size !== undefined}> · {attachmentSize(attachment.size!)}</Show>
                      </span>
                    </span>
                  </a>
                  <button
                    type="button"
                    onClick={() => removeImageAttachment(attachment.id)}
                    class="workspace-composer__attachment-remove"
                    aria-label={language.t("prompt.attachment.remove")}
                  >
                    <Icon name="close" class="size-3 text-text-weak" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <div class="workspace-composer__editor" data-composer-mode={store.mode} ref={(el) => (scrollRef = el)}>
          <div
            data-component="prompt-input"
            ref={(el) => {
              editorRef = el
              props.ref?.(el)
            }}
            role="combobox"
            aria-multiline="true"
            aria-label={placeholder()}
            aria-busy={submitting()}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={store.popover === "slash" || store.popover === "at"}
            aria-controls={
              store.popover === "slash"
                ? "composer-slash-listbox"
                : store.popover === "at"
                  ? "composer-at-listbox"
                  : undefined
            }
            aria-activedescendant={
              store.popover === "slash" && slashActive()
                ? slashOptionId({ id: slashActive()! })
                : store.popover === "at" && atCurrent()
                  ? atOptionId(atCurrent()!)
                  : undefined
            }
            dir="auto"
            contenteditable={submitting() ? "false" : "true"}
            onInput={handleInput}
            onPaste={handlePaste}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={handleKeyDown}
            classList={{
              "select-text": true,
              "focus:outline-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-border-strong focus-visible:outline-offset-2 whitespace-pre-wrap": true,
              "[&_[data-type=file]]:text-syntax-property": true,
              "[&_[data-type=agent]]:text-syntax-type": true,
              "[&_[data-type=conversation]]:text-syntax-keyword": true,
            }}
          />
          <Show when={!prompt.dirty()}>
            <div class="workspace-composer__placeholder" aria-hidden="true" dir="auto">
              {placeholder()}
            </div>
          </Show>
        </div>
        <div class="workspace-composer__footer">
          <div
            data-slot="prompt-controls"
            class="workspace-composer__controls flex items-center justify-start gap-2"
            role="group"
            aria-label="Composer tools"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept={ATTACHMENT_ACCEPT}
              multiple
              class="hidden"
              onChange={(e) => {
                const selected = Array.from(e.currentTarget.files ?? [])
                void addAttachments(selected)
                e.currentTarget.value = ""
              }}
            />
            <Switch>
              <Match when={store.mode === "shell"}>
                <div class="flex items-center gap-2 px-2 h-6">
                  <Icon name="console" size="small" class="text-icon-base" />
                  <span class="text-12-regular text-text-strong">{language.t("prompt.mode.shell")}</span>
                  <span class="text-12-regular text-text-weak">{language.t("prompt.mode.shell.exit")}</span>
                </div>
              </Match>
              <Match when={store.mode === "normal"}>
                <Tooltip placement="top" value={language.t("prompt.action.attachFile")}>
                  <Button
                    type="button"
                    variant="ghost"
                    class="workspace-composer__attach shrink-0"
                    onClick={attach}
                    aria-label={language.t("prompt.action.attachFile")}
                  >
                    <Icon name="paperclip" class="size-4" />
                  </Button>
                </Tooltip>
                <ComposerTools
                  warning={
                    researchAccess.error
                      ? "Check access"
                      : selectedResearchAccess() === "full"
                        ? researchAccessLabel()
                        : undefined
                  }
                  ref={(element) => {
                    researchToolsRef = element
                  }}
                  onClose={resetResearchTools}
                >
                  <section class="workspace-composer__research-controls" aria-label="Research roles">
                    <ResearchSlider
                      label="Delegation"
                      value={delegation().level}
                      options={DELEGATION_LEVELS}
                      disabled={!capabilities()}
                      onSelect={(value) => saveDelegation({ level: value as DelegationLevel })}
                    />
                    {/* Independence governs the lead's own questions, not only
                          delegated work, so it stays visible with delegation off. */}
                    <ResearchSlider
                      label="Independence"
                      value={delegation().autonomy}
                      options={DELEGATION_AUTONOMY}
                      onSelect={(value) => saveDelegation({ autonomy: value as DelegationAutonomy })}
                    />
                    <div class="workspace-composer__research-access">
                      <Show
                        when={!researchAccess.error}
                        fallback={
                          <button
                            type="button"
                            class="workspace-composer__research-access-retry"
                            onClick={() => void researchAccessControls.refetch()}
                          >
                            Access settings unavailable · Retry
                          </button>
                        }
                      >
                        <details
                          class="workspace-composer__research-setting workspace-composer__research-choice"
                          onToggle={toggleResearchChoice}
                        >
                          <summary aria-label={`Action approval, ${researchAccessLabel()}`}>
                            <span class="workspace-composer__research-setting-label">Action approval</span>
                            <strong class="workspace-composer__research-setting-value" aria-live="polite">
                              {researchAccessSaving() ? "Saving…" : researchAccessLabel()}
                            </strong>
                            <Icon name="chevron-right" size="small" />
                          </summary>
                          <div
                            class="workspace-composer__research-choice-menu"
                            role="radiogroup"
                            aria-label="How should OpenScience actions be approved?"
                            aria-busy={researchAccessSaving() ? "true" : undefined}
                            onKeyDown={navigateResearchChoices}
                          >
                            <For each={RESEARCH_ACCESS_OPTIONS}>
                              {(option) => (
                                <button
                                  type="button"
                                  role="radio"
                                  data-research-access={option.value}
                                  data-tone={option.value === "full" ? "warning" : undefined}
                                  aria-checked={selectedResearchAccess() === option.value}
                                  tabindex={selectedResearchAccess() === option.value ? 0 : -1}
                                  disabled={researchAccess.loading || researchAccessSaving()}
                                  onClick={(event) => {
                                    void applyResearchAccess(option.value, event.currentTarget)
                                    event.currentTarget.closest("details")?.removeAttribute("open")
                                  }}
                                >
                                  <span>
                                    <strong>{option.label}</strong>
                                    <small>
                                      {option.value !== "full" &&
                                      currentResearchAccess()?.sandboxStatus.available === false
                                        ? `Fail-closed until setup: ${currentResearchAccess()?.sandboxStatus.reason ?? "sandbox backend not installed"}`
                                        : option.description}
                                    </small>
                                  </span>
                                  <Show when={selectedResearchAccess() === option.value}>
                                    <Icon name="check" size="small" />
                                  </Show>
                                </button>
                              )}
                            </For>
                          </div>
                        </details>
                      </Show>
                      <button
                        type="button"
                        class="workspace-composer__research-setting workspace-composer__research-control workspace-composer__research-connectors"
                        onClick={() => {
                          closeResearchTools()
                          dialog.show(() => <DialogSettings initial="connectors" />)
                        }}
                      >
                        <span class="workspace-composer__research-setting-label">MCP servers</span>
                        <strong class="workspace-composer__research-setting-value">
                          {configuredConnectorCount() === 0
                            ? "None configured"
                            : `${configuredConnectorCount()} configured`}
                        </strong>
                        <Icon name="chevron-right" size="small" />
                      </button>
                    </div>
                  </section>
                </ComposerTools>
                <WorkingFolderChip
                  client={sdk.client}
                  watch={(refresh) => {
                    const filesystem = sdk.event.on("session.filesystem.changed", () => refresh())
                    const project = sdk.event.on("project.updated", () => refresh())
                    return () => {
                      filesystem()
                      project()
                    }
                  }}
                  sessionID={params.id && params.id !== "new" ? params.id : undefined}
                  pending={pendingWorkingRoot()}
                  onPending={setPendingWorkingRoot}
                />
                <Show when={store.intent}>
                  {(intent) => (
                    <Tooltip placement="top" value={`Exit ${intent()} mode`}>
                      <button
                        type="button"
                        class="workspace-composer__intent"
                        data-composer-intent={intent()}
                        aria-label={`Exit ${intent()} mode`}
                        onClick={() => setIntent(null)}
                      >
                        <span class="workspace-composer__intent-close" aria-hidden="true">
                          <Icon name="close" size="small" />
                        </span>
                        <span>{intent() === "plan" ? "Plan" : "Goal"}</span>
                      </button>
                    </Tooltip>
                  )}
                </Show>
              </Match>
            </Switch>
          </div>
          <div
            class="workspace-composer__actions flex items-center gap-3"
            role="group"
            aria-label="Model, effort, and send"
          >
            <Show when={local.agent.list().length > 1}>
              <Tooltip placement="top" value={language.t("prompt.agent.tooltip")}>
                <Button
                  variant="ghost"
                  class="model-settings-trigger--label min-w-0"
                  data-prompt-agent
                  aria-label={language.t("prompt.agent.label", { name: local.agent.current()?.name ?? "" })}
                  onClick={() => local.agent.move(1)}
                >
                  <Icon name="sparkles" size="small" class="shrink-0 text-text-weak" />
                  <span class="truncate">{local.agent.current()?.name}</span>
                </Button>
              </Tooltip>
            </Show>
            <ModelSettingsPopover onReady={(open) => (openModelCatalog = open)} />
            <Tooltip
              placement="top"
              inactive={!prompt.dirty() && !working()}
              value={
                <Switch>
                  <Match when={working()}>
                    <div class="flex items-center gap-2">
                      <span>{language.t("prompt.action.stop")}</span>
                      <span class="text-icon-base text-10-medium">{language.t("common.key.esc")}</span>
                    </div>
                  </Match>
                  <Match when={true}>
                    <div class="flex items-center gap-2">
                      <span>{language.t("prompt.action.send")}</span>
                      <Icon name="enter" size="small" class="text-icon-base" />
                    </div>
                  </Match>
                </Switch>
              }
            >
              <IconButton
                type="submit"
                disabled={!prompt.dirty() && !working()}
                icon={working() ? "stop" : "arrow-up"}
                variant="primary"
                class="workspace-composer__send rounded-full"
                data-composer-action={working() ? "stop" : prompt.dirty() ? "send" : "idle"}
                aria-label={working() ? language.t("prompt.action.stop") : language.t("prompt.action.send")}
                onClick={(event: MouseEvent) => {
                  // The button is Stop while a response runs; Enter in the
                  // editor still submits, so the draft joins the turn instead.
                  if (!working()) return
                  event.preventDefault()
                  void abort()
                }}
              />
            </Tooltip>
          </div>
        </div>
      </form>
    </div>
  )
}

function createTextFragment(content: string): DocumentFragment {
  const fragment = document.createDocumentFragment()
  const segments = content.split("\n")
  segments.forEach((segment, index) => {
    if (segment) {
      fragment.appendChild(document.createTextNode(segment))
    } else if (segments.length > 1) {
      fragment.appendChild(document.createTextNode("\u200B"))
    }
    if (index < segments.length - 1) {
      fragment.appendChild(document.createElement("br"))
    }
  })
  return fragment
}

function getTextLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/\u200B/g, "").length
  if (node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName === "BR") return 1
  let length = 0
  for (const child of Array.from(node.childNodes)) {
    length += getTextLength(child)
  }
  return length
}

function getCursorPosition(parent: HTMLElement): number {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return 0
  const range = selection.getRangeAt(0)
  if (!parent.contains(range.startContainer)) return 0
  const preCaretRange = range.cloneRange()
  preCaretRange.selectNodeContents(parent)
  preCaretRange.setEnd(range.startContainer, range.startOffset)
  return getTextLength(preCaretRange.cloneContents())
}
