import { ProjectMemory } from "@synsci/util/project-memory"
import {
  Component,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  Show,
  Switch,
  onCleanup,
  type JSX,
} from "solid-js"
import stripAnsi from "strip-ansi"
import { Dynamic } from "solid-js/web"
import {
  AgentPart,
  AssistantMessage,
  FilePart,
  Message as MessageType,
  Part as PartType,
  ReasoningPart,
  TextPart,
  ToolPart,
  UserMessage,
  Todo,
  PermissionRequest,
  QuestionRequest,
  QuestionAnswer,
  QuestionInfo,
} from "@synsci/sdk/v2"
import { createStore } from "solid-js/store"
import { useData } from "../context"
import { useDiffComponent } from "../context/diff"
import { useCodeComponent } from "../context/code"
import { useDialog } from "../context/dialog"
import { type UiI18nKey, useI18n } from "../context/i18n"
import { ComputeJobDetails } from "./compute-job-details"
import { BasicTool } from "./basic-tool"
import { ResearchSearchTool } from "./research-search-tool"
import { GenericTool } from "./basic-tool"
import { Button } from "./button"
import { createTypewriter } from "./typewriter"
import { Icon } from "./icon"
import { Checkbox } from "./checkbox"
import { DiffChanges } from "./diff-changes"
import { Spinner } from "./spinner"
import { Markdown } from "./markdown"
import { ImagePreview } from "./image-preview"
import { PermissionActions, type PermissionReply } from "./permission-actions"
import { useClock } from "./clock"
import { showToast } from "./toast"
import { STOP_REASON_LABELS, walletNotice, workerView } from "./worker-card"
import { findLast } from "@synsci/util/array"
import { exactUsd, formatUsd } from "@synsci/util/money"
import { getDirectory as _getDirectory, getFilename } from "@synsci/util/path"
import { checksum } from "@synsci/util/encode"
import { Tooltip } from "./tooltip"
import { IconButton } from "./icon-button"
import { createAutoScroll } from "../hooks"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import {
  reasoningDisplayText,
  runningLabel,
  savedArtifact,
  scienceTaskLabel,
  sentenceCaseLabel,
  loadedSkillName,
  skillActivity,
  stripBashMetadata,
  taskOutcome,
  taskPhase,
  toolOutcome,
  toolChanges,
  toolSummary,
} from "./tool-display"
import { ToolRegistry, type ToolProps } from "./tool-registry"
import { elapsedLabel, formatTaskDuration, parseTaskHandoff, traceFamily } from "./research-trace"

export { ARTIFACT_TOOL, ToolRegistry, type ToolComponent, type ToolProps } from "./tool-registry"

interface Diagnostic {
  range: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }
  message: string
  severity?: number
}

function getDiagnostics(
  diagnosticsByFile: Record<string, Diagnostic[]> | undefined,
  filePath: string | undefined,
): Diagnostic[] {
  if (!diagnosticsByFile || !filePath) return []
  const diagnostics = diagnosticsByFile[filePath] ?? []
  return diagnostics.filter((d) => d.severity === 1).slice(0, 3)
}

function DiagnosticsDisplay(props: { diagnostics: Diagnostic[] }): JSX.Element {
  const i18n = useI18n()
  return (
    <Show when={props.diagnostics.length > 0}>
      <div data-component="diagnostics">
        <For each={props.diagnostics}>
          {(diagnostic) => (
            <div data-slot="diagnostic">
              <span data-slot="diagnostic-label">{i18n.t("ui.messagePart.diagnostic.error")}</span>
              <span data-slot="diagnostic-location">
                [{diagnostic.range.start.line + 1}:{diagnostic.range.start.character + 1}]
              </span>
              <span data-slot="diagnostic-message">{diagnostic.message}</span>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}

export interface MessageProps {
  actions?: JSX.Element
  message: MessageType
  parts: PartType[]
}

export interface MessagePartProps {
  part: PartType
  message: MessageType
  hideDetails?: boolean
  defaultOpen?: boolean
  hideCopy?: boolean
}

export type PartComponent = Component<MessagePartProps>

export const PART_MAPPING: Record<string, PartComponent | undefined> = {}

// A file-mutation tool (write/edit/apply_patch) has no diff/content for a brief
// window right after it starts, which would otherwise render a title-only card
// that reads as "done but blank". Show a compact spinner + label during that
// genuinely-blank window only; each renderer's <Show> also opens as soon as its
// body content is available (e.g. the diff/content used during permission
// approval, which happens before the tool finishes), not just on completion.
function isToolDone(status?: string) {
  return status === "completed" || status === "error"
}

function ToolProgress(props: { label: string; subtitle?: string }): JSX.Element {
  return (
    <div data-component="tool-progress">
      <Spinner />
      <span data-slot="tool-progress-label">{props.label}</span>
      <Show when={props.subtitle}>
        <span data-slot="tool-progress-subtitle">{props.subtitle}</span>
      </Show>
    </div>
  )
}

function same<T>(a: readonly T[], b: readonly T[]) {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((x, i) => x === b[i])
}

function relativizeProjectPaths(text: string, directory?: string) {
  if (!text) return ""
  if (!directory) return text
  return text.split(directory).join("")
}

function getDirectory(path: string | undefined) {
  const data = useData()
  return relativizeProjectPaths(_getDirectory(path), data.directory)
}

/** The folder a search ran in, for tools whose `path` is already a directory
 * (glob, grep, list). `getDirectory` is for file paths and returns the parent,
 * which here showed the folder above the one searched. Inside the project the
 * folder reads relative to it, the project itself as "./". */
function getSearchDirectory(path: string | undefined) {
  const data = useData()
  const trimmed = (path || "/").replace(/[\/\\]+$/, "")
  const root = data.directory?.replace(/[\/\\]+$/, "")
  if (root && trimmed === root) return "./"
  if (root && trimmed.startsWith(`${root}/`)) return `${trimmed.slice(root.length + 1)}/`
  return `${trimmed}/`
}

export function getSessionToolParts(store: ReturnType<typeof useData>["store"], sessionId: string): ToolPart[] {
  const messages = store.message[sessionId]?.filter((m) => m.role === "assistant")
  if (!messages) return []

  const parts: ToolPart[] = []
  for (const m of messages) {
    const msgParts = store.part[m.id]
    if (msgParts) {
      for (const p of msgParts) {
        if (p && p.type === "tool") parts.push(p as ToolPart)
      }
    }
  }
  return parts
}

import type { IconProps } from "./icon"

export type ToolInfo = {
  icon: IconProps["name"]
  title: string
  subtitle?: string
}

/** A row reads as what happened: "Ran", "Read", "Searched". While the call
 * executes it reads as what is happening. A pending call is still being
 * written by the model, so it keeps the noun: nothing is being read or run
 * yet, and the row's state glyph says "Preparing". */
function toolVerb(i18n: ReturnType<typeof useI18n>, tool: string, status: string | undefined, done: UiI18nKey) {
  const key = status === "running" ? runningLabel(tool) : undefined
  return i18n.t(key ?? done)
}

export function getToolInfo(tool: string, input: any = {}): ToolInfo {
  const i18n = useI18n()
  switch (tool) {
    case "read":
      return {
        icon: "glasses",
        title: i18n.t("ui.tool.read"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "list":
      return {
        icon: "bullet-list",
        title: i18n.t("ui.tool.list"),
        subtitle: input.path ? getFilename(input.path) : undefined,
      }
    case "glob":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.glob"),
        subtitle: input.pattern,
      }
    case "grep":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.grep"),
        subtitle: input.pattern,
      }
    case "webfetch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.webfetch"),
        subtitle: input.url,
      }
    case "task":
      return {
        icon: "task",
        title: i18n.t("ui.tool.agent", { type: sentenceCaseLabel(String(input.subagent_type || "task")) }),
        subtitle: input.description,
      }
    case "bash":
      return {
        icon: "console",
        title: i18n.t("ui.tool.shell"),
        subtitle: input.description,
      }
    case "edit":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.edit"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "write":
      return {
        icon: "code-lines",
        title: i18n.t("ui.messagePart.title.write"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "generate_image":
      return {
        icon: "photo",
        title: "Generate image",
        subtitle: input.output_path,
      }
    case "apply_patch":
      return {
        icon: "code-lines",
        title: i18n.t("ui.tool.patch"),
        subtitle: input.files?.length
          ? `${input.files.length} ${i18n.t(input.files.length > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
          : undefined,
      }
    case "todowrite":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.todos"),
      }
    case "planwrite":
      return {
        icon: "checklist",
        title: "Plan updated",
      }
    case "todoread":
      return {
        icon: "checklist",
        title: i18n.t("ui.tool.todos.read"),
      }
    case "question":
      return {
        icon: "bubble-5",
        title: i18n.t("ui.tool.questions"),
      }
    case "websearch":
      return {
        icon: "window-cursor",
        title: i18n.t("ui.tool.websearch"),
        subtitle: input.query,
      }
    case "codesearch":
      return {
        icon: "magnifying-glass-menu",
        title: i18n.t("ui.tool.codesearch"),
        subtitle: input.query ?? input.pattern,
      }
    case "multiedit":
      return {
        icon: "code-lines",
        title: i18n.t("ui.tool.multiedit"),
        subtitle: input.filePath ? getFilename(input.filePath) : undefined,
      }
    case "learn":
      return {
        icon: "mcp",
        title: i18n.t("ui.tool.learn"),
      }
    case "notebook":
      return {
        icon: "code-lines",
        title: i18n.t("ui.tool.notebook"),
        subtitle: input.path ? getFilename(input.path) : undefined,
      }
    default:
      return {
        icon: "mcp",
        title: tool,
      }
  }
}

export function registerPartComponent(type: string, component: PartComponent) {
  PART_MAPPING[type] = component
}

export function Message(props: MessageProps) {
  return (
    <Switch>
      <Match when={props.message.role === "user" && props.message}>
        {(userMessage) => (
          <UserMessageDisplay message={userMessage() as UserMessage} parts={props.parts} actions={props.actions} />
        )}
      </Match>
      <Match when={props.message.role === "assistant" && props.message}>
        {(assistantMessage) => (
          <AssistantMessageDisplay message={assistantMessage() as AssistantMessage} parts={props.parts} />
        )}
      </Match>
    </Switch>
  )
}

export function AssistantMessageDisplay(props: { message: AssistantMessage; parts: PartType[] }) {
  const emptyParts: PartType[] = []
  const filteredParts = createMemo(
    () =>
      props.parts.filter((x) => {
        return x.type !== "tool" || (x as ToolPart).tool !== "todoread"
      }),
    emptyParts,
    { equals: same },
  )
  return <For each={filteredParts()}>{(part) => <Part part={part} message={props.message} />}</For>
}

export function UserMessageDisplay(props: { message: UserMessage; parts: PartType[]; actions?: JSX.Element }) {
  const data = useData()
  const dialog = useDialog()
  const i18n = useI18n()
  const [copied, setCopied] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  const [canExpand, setCanExpand] = createSignal(false)
  let textRef: HTMLDivElement | undefined

  const updateCanExpand = () => {
    const el = textRef
    if (!el) return
    if (expanded()) return
    setCanExpand(el.scrollHeight > el.clientHeight + 2)
  }

  createResizeObserver(
    () => textRef,
    () => {
      updateCanExpand()
    },
  )

  const textPart = createMemo(
    () => props.parts?.find((p) => p.type === "text" && !(p as TextPart).synthetic) as TextPart | undefined,
  )

  const memory = createMemo(() => {
    const part = props.parts.find((p) => p.type === "text" && p.synthetic && p.metadata?.projectMemory)
    if (part?.type !== "text") return []
    return ProjectMemory.safeParse(part.metadata?.projectMemory).data ?? []
  })
  const text = createMemo(() => textPart()?.text || "")

  createEffect(() => {
    text()
    updateCanExpand()
  })

  const files = createMemo(() => (props.parts?.filter((p) => p.type === "file") as FilePart[]) ?? [])

  const attachments = createMemo(() =>
    files()?.filter((f) => {
      const mime = f.mime
      // Images and PDFs are always attachments. A raw uploaded blob (data: URL with
      // no source.text — e.g. an uploaded .md/.txt) also renders as a filename chip;
      // @file references carry source.text and stay inline instead.
      return (
        mime.startsWith("image/") ||
        mime === "application/pdf" ||
        (f.url?.startsWith("data:") === true && f.source?.text === undefined)
      )
    }),
  )

  const inlineFiles = createMemo(() =>
    files().filter((f) => {
      const mime = f.mime
      return !mime.startsWith("image/") && mime !== "application/pdf" && f.source?.text?.start !== undefined
    }),
  )

  const agents = createMemo(() => (props.parts?.filter((p) => p.type === "agent") as AgentPart[]) ?? [])

  const openImagePreview = (url: string, alt?: string) => {
    dialog.show(() => <ImagePreview src={url} alt={alt} />)
  }

  const attachmentFormat = (file: FilePart) => {
    const name = file.filename?.trim() ?? ""
    const dot = name.lastIndexOf(".")
    const extension =
      dot > -1
        ? name
            .slice(dot + 1)
            .trim()
            .toUpperCase()
        : ""
    if (extension && extension.length <= 8) return extension
    if (file.mime === "application/pdf") return "PDF"
    return file.mime.split("/").pop()?.replace(/^x-/, "").toUpperCase() || "FILE"
  }

  const handleCopy = async () => {
    const content = text()
    if (!content) return
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const toggleExpanded = () => {
    if (!canExpand()) return
    setExpanded((value) => !value)
  }

  return (
    <div data-component="user-message" data-expanded={expanded()} data-can-expand={canExpand()}>
      <Show when={memory().length}>
        <details data-slot="project-memory">
          <summary>
            Project memory · {memory().length} {memory().length === 1 ? "excerpt" : "excerpts"}
          </summary>
          <For each={memory()}>
            {(row) => (
              <div>
                <blockquote>{row.excerpt}</blockquote>
                <Show when={data.navigateToSession}>
                  <button type="button" onClick={() => data.navigateToSession?.(row.sessionID)}>
                    Open source conversation
                  </button>
                </Show>
              </div>
            )}
          </For>
        </details>
      </Show>
      <Show when={attachments().length > 0}>
        <div data-slot="user-message-attachments">
          <For each={attachments()}>
            {(file) => (
              <a
                data-slot="user-message-attachment"
                data-type={file.mime.startsWith("image/") ? "image" : "file"}
                href={file.url}
                target="_blank"
                rel="noreferrer"
                aria-label={`${file.mime.startsWith("image/") ? "Preview" : "Open"} ${file.filename ?? i18n.t("ui.message.attachment.alt")}`}
                onClick={(event) => {
                  if (data.openAttachment?.(file)) {
                    event.preventDefault()
                    return
                  }
                  if (file.mime.startsWith("image/") && file.url) {
                    event.preventDefault()
                    openImagePreview(file.url, file.filename)
                  }
                }}
              >
                <Show
                  when={file.mime.startsWith("image/") && file.url}
                  fallback={
                    <div data-slot="user-message-attachment-icon">
                      <Icon name="file" />
                    </div>
                  }
                >
                  <img data-slot="user-message-attachment-image" src={file.url} alt="" />
                </Show>
                <span data-slot="user-message-attachment-copy">
                  <strong title={file.filename}>{file.filename ?? i18n.t("ui.message.attachment.alt")}</strong>
                  <span>
                    {attachmentFormat(file)} · {file.mime.startsWith("image/") ? "Preview" : "Open"}
                  </span>
                </span>
              </a>
            )}
          </For>
        </div>
      </Show>
      <Show when={text()} fallback={<div data-slot="standalone-message-actions">{props.actions}</div>}>
        <div data-slot="user-message-row">
          <div data-slot="user-message-copy-wrapper" data-copied={copied()}>
            {props.actions}
            <Tooltip
              value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
              placement="top"
              gutter={8}
            >
              <IconButton
                type="button"
                icon={copied() ? "check" : "copy"}
                variant="ghost"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation()
                  handleCopy()
                }}
                aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
              />
            </Tooltip>
          </div>
          <div data-slot="user-message-content">
            <div data-slot="user-message-text" ref={(el) => (textRef = el)} onClick={toggleExpanded}>
              <HighlightedText text={text()} references={inlineFiles()} agents={agents()} />
            </div>
            <Tooltip
              value={expanded() ? i18n.t("ui.message.collapse") : i18n.t("ui.message.expand")}
              placement="top"
              gutter={8}
            >
              <button
                data-slot="user-message-expand"
                type="button"
                aria-label={expanded() ? i18n.t("ui.message.collapse") : i18n.t("ui.message.expand")}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleExpanded()
                }}
              >
                <Icon name="chevron-down" size="small" />
              </button>
            </Tooltip>
          </div>
        </div>
      </Show>
    </div>
  )
}

type HighlightSegment = { text: string; type?: "file" | "agent" }

function HighlightedText(props: { text: string; references: FilePart[]; agents: AgentPart[] }) {
  const segments = createMemo(() => {
    const text = props.text

    const allRefs: { start: number; end: number; type: "file" | "agent" }[] = [
      ...props.references
        .filter((r) => r.source?.text?.start !== undefined && r.source?.text?.end !== undefined)
        .map((r) => ({ start: r.source!.text!.start, end: r.source!.text!.end, type: "file" as const })),
      ...props.agents
        .filter((a) => a.source?.start !== undefined && a.source?.end !== undefined)
        .map((a) => ({ start: a.source!.start, end: a.source!.end, type: "agent" as const })),
    ].sort((a, b) => a.start - b.start)

    const result: HighlightSegment[] = []
    let lastIndex = 0

    for (const ref of allRefs) {
      if (ref.start < lastIndex) continue

      if (ref.start > lastIndex) {
        result.push({ text: text.slice(lastIndex, ref.start) })
      }

      result.push({ text: text.slice(ref.start, ref.end), type: ref.type })
      lastIndex = ref.end
    }

    if (lastIndex < text.length) {
      result.push({ text: text.slice(lastIndex) })
    }

    return result
  })

  return <For each={segments()}>{(segment) => <span data-highlight={segment.type}>{segment.text}</span>}</For>
}

export function Part(props: MessagePartProps) {
  const component = createMemo(() => PART_MAPPING[props.part.type])
  return (
    <Show when={component()}>
      <Dynamic
        component={component()}
        part={props.part}
        message={props.message}
        hideDetails={props.hideDetails}
        defaultOpen={props.defaultOpen}
        hideCopy={props.hideCopy}
      />
    </Show>
  )
}

PART_MAPPING["tool"] = function ToolPartDisplay(props) {
  const data = useData()
  const i18n = useI18n()
  const part = props.part as ToolPart

  const permission = createMemo(() => {
    const next = data.store.permission?.[props.message.sessionID]?.[0]
    if (!next || !next.tool) return undefined
    if (next.tool!.callID !== part.callID || next.tool!.messageID !== part.messageID) return undefined
    // A finished call waits for nobody: its card (expired, withdrawn) offers no answers.
    if (part.state.status === "completed" || part.state.status === "error") return undefined
    return next
  })

  const questionRequest = createMemo(() => {
    const next = data.store.question?.[props.message.sessionID]?.[0]
    if (!next || !next.tool) return undefined
    if (next.tool!.callID !== part.callID || next.tool!.messageID !== part.messageID) return undefined
    return next
  })

  const [showPermission, setShowPermission] = createSignal(false)
  const [showQuestion, setShowQuestion] = createSignal(false)

  createEffect(() => {
    const perm = permission()
    if (perm) {
      const timeout = setTimeout(() => setShowPermission(true), 50)
      onCleanup(() => clearTimeout(timeout))
    } else {
      setShowPermission(false)
    }
  })

  createEffect(() => {
    const question = questionRequest()
    if (question) {
      const timeout = setTimeout(() => setShowQuestion(true), 50)
      onCleanup(() => clearTimeout(timeout))
    } else {
      setShowQuestion(false)
    }
  })

  const [forceOpen, setForceOpen] = createSignal(false)
  createEffect(() => {
    if (permission() || questionRequest()) setForceOpen(true)
  })

  const respond = (response: PermissionReply, patterns?: string[]) => {
    const perm = permission()
    if (!perm || !data.respondToPermission) return
    data.respondToPermission({
      sessionID: perm.sessionID,
      permissionID: perm.id,
      response,
      patterns,
    })
  }

  const emptyInput: Record<string, any> = {}
  const emptyMetadata: Record<string, any> = {}

  const input = () => part.state?.input ?? emptyInput
  // @ts-expect-error
  const partMetadata = () => part.state?.metadata ?? emptyMetadata
  const metadata = () => {
    const perm = permission()
    if (perm?.metadata) return { ...perm.metadata, ...partMetadata() }
    return partMetadata()
  }
  // @ts-expect-error - title only exists on the running/completed state variants
  const title = () => part.state?.title as string | undefined

  const render = createMemo(() => ToolRegistry.render(part.tool, metadata()) ?? GenericTool)
  const time = () => ("time" in part.state ? part.state.time : undefined)
  const error = () => (part.state.status === "error" ? part.state.error : undefined)
  const summary = createMemo(() =>
    toolSummary({
      tool: part.tool,
      status: part.state.status,
      output: part.state.status === "completed" ? part.state.output : undefined,
      metadata: partMetadata(),
    }),
  )

  return (
    <div
      data-component="tool-part-wrapper"
      data-permission={showPermission()}
      data-question={showQuestion()}
      data-session-id={props.message.sessionID}
      data-request-permission={showPermission() ? permission()?.permission : undefined}
      data-tool-family={traceFamily(part.tool)}
      data-tool-status={part.state.status}
    >
      <Dynamic
        component={render()}
        input={input()}
        tool={part.tool}
        metadata={metadata()}
        // @ts-expect-error
        output={part.state.output}
        status={part.state.status}
        time={time()}
        summary={summary()}
        error={error()}
        partID={part.id}
        attachments={part.state.status === "completed" ? part.state.attachments : undefined}
        title={title()}
        hideDetails={props.hideDetails}
        forceOpen={forceOpen()}
        locked={showPermission() || showQuestion()}
        defaultOpen={props.defaultOpen}
      />
      <Show when={showPermission() && permission()}>
        <PermissionActions respond={respond} metadata={permission()?.metadata} />
      </Show>
      <Show when={showQuestion() && questionRequest()}>{(request) => <QuestionPrompt request={request()} />}</Show>
    </div>
  )
}

PART_MAPPING["text"] = function TextPartDisplay(props) {
  const i18n = useI18n()
  const part = props.part as TextPart
  // Paths inside Markdown targets, prose, and code are content, not labels.
  // Removing a project prefix corrupts their meaning before file resolution.
  // Memoized: the typewriter reads it on every animation frame.
  const displayText = createMemo(() => (part.text ?? "").trim())
  const streaming = () => props.message.role === "assistant" && !completedAt(props.message) && !part.time?.end
  const revealedText = createTypewriter(displayText, () => !streaming())
  const [copied, setCopied] = createSignal(false)

  const handleCopy = async () => {
    const content = displayText()
    if (!content) return
    await navigator.clipboard.writeText(content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Show when={revealedText()}>
      <div data-component="text-part" data-streaming={streaming() ? "true" : undefined}>
        <div data-slot="text-part-body">
          <Markdown
            data-slot={props.message.role === "assistant" ? "assistant-prose" : undefined}
            text={revealedText()}
            streaming={streaming() || revealedText() !== displayText()}
            cacheKey={part.id}
          />
          <Show when={!props.hideCopy}>
            <div data-slot="text-part-copy-wrapper">
              <Tooltip
                value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                placement="top"
                gutter={8}
              >
                <IconButton
                  icon={copied() ? "check" : "copy"}
                  variant="secondary"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleCopy}
                  aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                />
              </Tooltip>
            </div>
          </Show>
        </div>
      </div>
    </Show>
  )
}

// Display normalization and visibility never alter stored provider continuation.

function completedAt(message: MessageType) {
  return message.role === "assistant" ? (message as AssistantMessage).time.completed : undefined
}

PART_MAPPING["reasoning"] = function ReasoningPartDisplay(props) {
  const part = props.part as ReasoningPart
  // Memoized: the typewriter reads it on every animation frame, and the
  // cleanup is regex work over the whole text.
  const text = createMemo(() => reasoningDisplayText(part.text))
  const live = () => !part.time?.end && !completedAt(props.message)
  const shown = createTypewriter(text, () => !live())
  // A private-only continuation renders nothing; its time still counts in the
  // row label, and the persisted provider text is never shown.
  return (
    <Show when={shown()}>
      <div data-component="reasoning-part" data-origin="provider-reasoning" data-live={live() ? "true" : undefined}>
        <div data-slot="reasoning-part-body">
          <Markdown text={shown()} streaming={live() || shown() !== text()} cacheKey={part.id} />
        </div>
      </div>
    </Show>
  )
}

function KernelTool(props: ToolProps & { language: "python" | "r"; label: "Python" | "R" }) {
  const code = () => (typeof props.input.code === "string" ? props.input.code : "")
  const kernel = () => (typeof props.input.kernel === "string" ? props.input.kernel : props.language)
  const task = () => scienceTaskLabel({ title: props.input.title, code: code(), language: props.language })
  const source = () => (typeof props.input.source === "string" ? props.input.source : undefined)
  const count = () => (typeof props.metadata.executionCount === "number" ? props.metadata.executionCount : undefined)
  const failed = () => props.metadata.ok === false || props.status === "error"
  const subtitle = () =>
    [props.label, `env ${kernel()}`, count() === undefined ? undefined : `run ${count()}`, source()]
      .filter(Boolean)
      .join(" · ")
  const images = () => {
    const artifact = props.metadata.artifact
    if (!artifact || typeof artifact !== "object") return []
    const data = "data" in artifact && artifact.data && typeof artifact.data === "object" ? artifact.data : undefined
    const value = data && "images" in data ? data.images : undefined
    if (!Array.isArray(value)) return []
    return value.filter((item): item is string => typeof item === "string" && item.startsWith("data:image/"))
  }

  if (props.input.action === "stop") {
    return (
      <BasicTool
        {...props}
        icon="circle-check"
        trigger={{ title: "Kernel stopped", subtitle: `${props.label} · ${kernel()}` }}
      />
    )
  }

  return (
    <BasicTool
      {...props}
      icon="code"
      trigger={{
        title: failed() ? `Failed · ${task()}` : props.status === "completed" ? task() : `Running · ${task()}`,
        subtitle: subtitle(),
      }}
    >
      <div data-component="kernel-tool" data-language={props.language}>
        <header>
          <strong>{props.label}</strong>
          <span>{subtitle()}</span>
        </header>
        <Show when={props.output || images().length > 0}>
          <div data-slot="kernel-tool-output-cell">
            <span data-slot="kernel-tool-prompt">Out [{count() ?? " "}]:</span>
            <div data-slot="kernel-tool-output-body">
              <Show when={props.output}>
                <div data-slot="kernel-tool-result">
                  <pre>{stripAnsi(props.output ?? "")}</pre>
                </div>
              </Show>
              <Show when={images().length > 0}>
                <div data-slot="kernel-tool-images">
                  <For each={images()}>
                    {(image) => <img src={image} alt={`${props.label} execution result`} loading="lazy" />}
                  </For>
                </div>
              </Show>
            </div>
          </div>
        </Show>
        {/* Nobody should approve code they cannot see: the source is open for as long as the request is. */}
        <details data-slot="kernel-tool-source" open={props.locked}>
          <summary>
            <span data-slot="kernel-tool-prompt">In [{count() ?? " "}]:</span>
            <span>Code</span>
          </summary>
          <div data-slot="kernel-tool-input-cell">
            <span data-slot="kernel-tool-prompt" aria-hidden="true">
              In [{count() ?? " "}]:
            </span>
            <pre>
              <code>{code()}</code>
            </pre>
          </div>
        </details>
      </div>
    </BasicTool>
  )
}

ToolRegistry.register({
  name: "python",
  render: (props) => <KernelTool {...props} language="python" label="Python" />,
})

ToolRegistry.register({
  name: "r",
  render: (props) => <KernelTool {...props} language="r" label="R" />,
})

ToolRegistry.register({
  name: "notebook",
  render: (props) => <KernelTool {...props} language="python" label="Python" />,
})

ToolRegistry.register({
  name: "rkernel",
  render: (props) => <KernelTool {...props} language="r" label="R" />,
})

function SavedArtifactTool(props: ToolProps) {
  const data = useData()
  const saved = () => savedArtifact(props.metadata.savedArtifact)
  const open = () => {
    const artifact = saved()
    if (!artifact) return
    if (data.openArtifact) {
      data.openArtifact(artifact.id)
      return
    }
    data.openFile?.(artifact.path)
  }

  return (
    <BasicTool
      {...props}
      icon="archive"
      trigger={{
        title: saved() ? "Saved to Results" : props.title || "Result",
        subtitle: saved() ? getFilename(saved()!.path) : undefined,
      }}
    >
      <Show
        when={saved()}
        fallback={
          <Show when={props.output}>
            <div data-component="tool-output" data-scrollable>
              <pre>{stripAnsi(props.output ?? "")}</pre>
            </div>
          </Show>
        }
      >
        {(artifact) => (
          <div data-component="saved-artifact-tool">
            <header>
              <strong>{getFilename(artifact().path)}</strong>
              <span>{artifact().kind}</span>
            </header>
            <Show when={artifact().preview?.kind === "image" ? artifact().preview?.data : undefined}>
              {(image) => (
                <img data-slot="saved-artifact-preview" src={image()} alt={artifact().title} loading="lazy" />
              )}
            </Show>
            <Show when={artifact().preview?.kind === "text" ? artifact().preview?.data : undefined}>
              {(preview) => (
                <div data-slot="saved-artifact-preview-text">
                  <Markdown
                    text={artifact().mimeType === "text/markdown" ? preview() : `\`\`\`\n${preview()}\n\`\`\``}
                  />
                </div>
              )}
            </Show>
            <footer>
              <button type="button" onClick={open}>
                Open Result
              </button>
            </footer>
          </div>
        )}
      </Show>
    </BasicTool>
  )
}

ToolRegistry.register({
  name: "artifact",
  render: (props) => <SavedArtifactTool {...props} />,
})

function RemoteComputeTool(props: ToolProps) {
  const job = () => {
    const envelope = props.metadata.compute_job
    const value =
      props.metadata.job ?? (envelope && typeof envelope === "object" && "job" in envelope ? envelope.job : undefined)
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
  }
  const gpu = () => {
    const value = job()?.modal
    if (value && typeof value === "object" && "gpu" in value && typeof value.gpu === "string" && value.gpu !== "none")
      return value.gpu
    return typeof props.input.gpu === "string" && props.input.gpu !== "none" ? props.input.gpu : undefined
  }
  const status = () => (typeof job()?.status === "string" ? job()!.status : props.status)
  return (
    <BasicTool
      {...props}
      icon="console"
      trigger={{
        title: props.title || (props.tool === "modal" ? "Modal compute" : "Remote compute"),
        subtitle: [gpu(), job() ? `${status()} at ${props.input.action === "start" ? "dispatch" : "check"}` : status()]
          .filter(Boolean)
          .join(" · "),
      }}
    >
      <Show when={typeof job()?.id === "string" ? (job()!.id as string) : undefined}>
        {(id) => <ComputeJobDetails id={id()} />}
      </Show>
      {/* The Modal plan travels under `compute` (ModalTool); compute_job carries it
          inside `compute_job`. Only the former renders here. */}
      <Show
        when={
          props.metadata.compute && typeof props.metadata.compute === "object"
            ? (props.metadata.compute as Record<string, unknown>)
            : undefined
        }
      >
        {(plan) => (
          <div data-component="tool-output" data-scrollable>
            <Markdown text={`\`\`\`json\n${JSON.stringify(plan(), null, 2)}\n\`\`\``} />
          </div>
        )}
      </Show>
      <Show when={typeof props.input.command === "string" ? props.input.command : undefined}>
        {(command) => (
          <div data-component="tool-output" data-scrollable>
            <pre>{command()}</pre>
          </div>
        )}
      </Show>
      <Show when={props.output}>
        <div data-component="tool-output" data-scrollable>
          <pre>{stripAnsi(props.output ?? "")}</pre>
        </div>
      </Show>
    </BasicTool>
  )
}

ToolRegistry.register({ name: "modal", render: (props) => <RemoteComputeTool {...props} /> })
ToolRegistry.register({ name: "compute_job", render: (props) => <RemoteComputeTool {...props} /> })

ToolRegistry.register({
  name: "read",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.offset) args.push("offset=" + props.input.offset)
    if (props.input.limit) args.push("limit=" + props.input.limit)
    const loaded = createMemo(() => {
      if (props.status !== "completed") return []
      const value = props.metadata.loaded
      if (!value || !Array.isArray(value)) return []
      return value.filter((p): p is string => typeof p === "string")
    })
    return (
      <>
        <BasicTool
          {...props}
          icon="glasses"
          trigger={{
            title: toolVerb(i18n, "read", props.status, "ui.tool.read"),
            subtitle: props.input.filePath ? getFilename(props.input.filePath) : "",
            args,
          }}
          onSubtitleClick={props.input.filePath ? () => data.openFile?.(props.input.filePath!) : undefined}
        />
        <For each={loaded()}>
          {(filepath) => (
            <div data-component="tool-loaded-file">
              <Icon name="enter" size="small" />
              <span>
                {i18n.t("ui.tool.loaded")} {relativizeProjectPaths(filepath, data.directory)}
              </span>
            </div>
          )}
        </For>
      </>
    )
  },
})

ToolRegistry.register({
  name: "skill",
  render(props) {
    const activity = () =>
      skillActivity({
        metadata: props.metadata,
        input: props.input,
        title: props.title,
        status: props.status,
        error: props.error,
      })
    return (
      <BasicTool {...props} icon="mcp" trigger={{ title: activity().title, subtitle: activity().subtitle }}>
        <Show when={loadedSkillName(props)}>
          <details data-slot="skill-load-receipt">
            <summary>Load details</summary>
            <pre>{JSON.stringify({ input: props.input, metadata: props.metadata }, null, 2)}</pre>
          </details>
        </Show>
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "list",
  render(props) {
    const i18n = useI18n()
    return (
      <BasicTool
        {...props}
        icon="bullet-list"
        trigger={{
          title: toolVerb(i18n, "list", props.status, "ui.tool.list"),
          subtitle: getSearchDirectory(props.input.path),
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "glob",
  render(props) {
    const i18n = useI18n()
    return (
      <BasicTool
        {...props}
        icon="magnifying-glass-menu"
        trigger={{
          title: toolVerb(i18n, "glob", props.status, "ui.tool.glob"),
          subtitle: getSearchDirectory(props.input.path),
          args: props.input.pattern ? ["pattern=" + props.input.pattern] : [],
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "grep",
  render(props) {
    const i18n = useI18n()
    const args: string[] = []
    if (props.input.pattern) args.push("pattern=" + props.input.pattern)
    if (props.input.include) args.push("include=" + props.input.include)
    return (
      <BasicTool
        {...props}
        icon="magnifying-glass-menu"
        trigger={{
          title: toolVerb(i18n, "grep", props.status, "ui.tool.grep"),
          subtitle: getSearchDirectory(props.input.path),
          args,
        }}
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({ name: "research_search", render: ResearchSearchTool })

ToolRegistry.register({
  name: "webfetch",
  render(props) {
    const i18n = useI18n()
    const data = useData()
    const downloaded = () => {
      const value = props.metadata.download
      return value && typeof value === "object" ? (value as { path?: unknown; autoOpen?: unknown }) : undefined
    }
    // Do not reopen persisted downloads on reload, but keep listening if the
    // completed metadata arrives one event after the terminal status.
    let opened = props.status === "completed"
    createEffect(() => {
      const status = props.status
      const download = downloaded()
      if (!opened && status === "completed" && download?.autoOpen === true && typeof download.path === "string") {
        opened = true
        data.openFile?.(download.path)
      }
    })
    return (
      <BasicTool
        {...props}
        icon="window-cursor"
        trigger={{
          title: downloaded() ? "Downloaded file" : toolVerb(i18n, "webfetch", props.status, "ui.tool.webfetch"),
          subtitle: typeof downloaded()?.path === "string" ? (downloaded()!.path as string) : props.input.url || "",
          args: props.input.format ? ["format=" + props.input.format] : [],
          action: (
            <div data-component="tool-action">
              <Icon name="square-arrow-top-right" size="small" />
            </div>
          ),
        }}
        onSubtitleClick={
          typeof downloaded()?.path === "string" ? () => data.openFile?.(downloaded()!.path as string) : undefined
        }
      >
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output" data-scrollable>
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "generate_image",
  render(props) {
    const data = useData()
    const dialog = useDialog()
    const route = () =>
      props.metadata.route === "gemini"
        ? "Connected Gemini account"
        : props.metadata.route === "openrouter"
          ? "Connected OpenRouter account"
          : undefined
    const filepath = () =>
      typeof props.metadata.filepath === "string"
        ? props.metadata.filepath
        : typeof props.input.output_path === "string"
          ? props.input.output_path
          : undefined
    const attachment = createMemo(() => {
      const filename = filepath() ? getFilename(filepath()!) : undefined
      return props.attachments?.find(
        (part) =>
          part.type === "file" &&
          part.mime.startsWith("image/") &&
          (!filename || !part.filename || part.filename === filename),
      )
    })
    const preview = createMemo(() => (attachment()?.url?.startsWith("data:image/") ? attachment() : undefined))
    const open = () => {
      const image = preview()
      if (image) {
        dialog.show(() => <ImagePreview src={image.url} alt={image.filename} />)
        return
      }
      const path = filepath()
      if (path) data.openFile?.(path)
    }
    const size = () => {
      const value = typeof props.metadata.size === "number" ? props.metadata.size : undefined
      if (value === undefined) return undefined
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`
      return `${(value / (1024 * 1024)).toFixed(1)} MB`
    }
    return (
      <BasicTool
        {...props}
        icon="photo"
        defaultOpen={true}
        trigger={{
          title:
            props.status === "error"
              ? "Image generation failed"
              : props.status === "completed"
                ? "Generated image"
                : "Generating image",
          subtitle: props.title || props.input.output_path || "generated-image.png",
          args: [props.metadata.model || props.input.model, route()].filter((value): value is string => !!value),
        }}
      >
        <Show when={props.status === "completed"}>
          <div data-component="generated-image-preview">
            <Show
              when={preview()}
              fallback={
                <div data-slot="generated-image-placeholder">
                  <Icon name="photo" size="small" />
                  <span>The image is saved to the workspace. Open the file to preview it.</span>
                </div>
              }
            >
              {(image) => (
                <button
                  type="button"
                  data-slot="generated-image-preview-button"
                  aria-label={`Preview ${image().filename ?? "generated image"}`}
                  onClick={open}
                >
                  <img src={image().url} alt={image().filename ?? "Generated image"} loading="lazy" />
                </button>
              )}
            </Show>
            <div data-slot="generated-image-meta">
              <span>{[props.metadata.model, size()].filter(Boolean).join(" · ")}</span>
              <Show when={preview() || filepath()}>
                <Button variant="secondary" size="small" icon={preview() ? "photo" : "folder"} onClick={open}>
                  Open image
                </Button>
              </Show>
            </div>
          </div>
        </Show>
        <Show when={props.output}>
          {(output) => (
            <div data-component="tool-output">
              <Markdown text={output()} />
            </div>
          )}
        </Show>
      </BasicTool>
    )
  },
})

type TaskBudget = {
  unit: "usd" | "tokens"
  limit: number
  spent: number
  pending: number
  remaining: number
  deadline: number
  stopReason?: string
}

function isTaskBudget(value: unknown): value is TaskBudget {
  if (!value || typeof value !== "object") return false
  const budget = value as Record<string, unknown>
  return (
    (budget.unit === "usd" || budget.unit === "tokens") &&
    ["limit", "spent", "pending", "remaining", "deadline"].every(
      (key) => typeof budget[key] === "number" && Number.isSafeInteger(budget[key]) && budget[key] >= 0,
    ) &&
    (budget.stopReason === undefined || typeof budget.stopReason === "string")
  )
}

const taskReasons = STOP_REASON_LABELS

/** "6:20 PM" today, "Dec 3, 6:20 PM" otherwise. */
function deadlineLabel(at: number, locale: string) {
  const when = new Date(at)
  const today = new Date().toDateString() === when.toDateString()
  return when.toLocaleString(
    locale,
    today
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  )
}

const announcedWallet = new Set<string>()

ToolRegistry.register({
  name: "task",
  render(props) {
    const data = useData()
    const i18n = useI18n()
    const childSessionId = () => props.metadata.sessionId as string | undefined
    const handoff = createMemo(() => parseTaskHandoff(props.output ?? props.error))
    const budget = createMemo(() => {
      const value: unknown = props.metadata.budget
      return isTaskBudget(value) ? value : undefined
    })
    const amount = (value: number) =>
      budget()?.unit === "usd" ? formatUsd(value / 1e9, i18n.locale()) : `${value.toLocaleString(i18n.locale())} tokens`
    const exact = (value: number) =>
      budget()?.unit === "usd" ? exactUsd(value / 1e9, i18n.locale()) : `${value.toLocaleString(i18n.locale())} tokens`
    const model = () => {
      const value: unknown = props.metadata.model
      if (!value || typeof value !== "object") return
      const record = value as Record<string, unknown>
      if (typeof record.providerID === "string" && typeof record.modelID === "string") {
        return `${record.providerID}/${record.modelID}`
      }
    }
    const worker = createMemo(() => workerView(props.metadata.worker))
    const [panel, setPanel] = createSignal<"stats" | "report" | undefined>()
    const panelId = createUniqueId()
    const report = () => (typeof props.metadata.handoff === "string" ? props.metadata.handoff.trim() : "")
    const findings = () =>
      report()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !/^[#*\s]*(?:Outcome:|Runtime:)/i.test(line))
        .join(" ")
        .replace(/\*\*|__|`/g, "")
        .replace(/(^|\s)[-*] /g, "$1")
        .replace(/^(.{0,220})(?:\s.*|$)/s, (all, head: string) => (all.length > head.length ? `${head}…` : head))
        .replace(/^(.{220}).+$/s, "$1…")
    const runtimeReason = () =>
      budget()?.stopReason ?? (typeof props.metadata.stopReason === "string" ? props.metadata.stopReason : undefined)
    const interrupted = () => {
      const value = runtimeReason()
      return !!value && Object.hasOwn(taskReasons, value)
    }
    // Limit and deadline stops can be continued by the user from the card.
    const resumable = () =>
      !live() && ["budget_limit", "token_limit", "deadline"].includes(runtimeReason() ?? "") && !!childSessionId()
    const reason = () => {
      const value = runtimeReason()
      if (!value || value === "completed") return undefined
      return taskReasons[value] ?? value.replaceAll("_", " ")
    }
    const child = () => {
      const id = childSessionId()
      return id ? data.store.session.find((session) => session.id === id) : undefined
    }
    const childBusy = () => {
      const id = childSessionId()
      const status = id ? data.store.session_status[id] : undefined
      return !!status && status.type !== "idle"
    }
    // A background dispatch settles at once while its worker keeps going; the
    // card follows the worker until the worker's outcome is on the part.
    const background = () =>
      props.status === "completed" && props.metadata.background === true && props.metadata.outcome === undefined
    const live = () => props.status === "running" || props.status === "pending" || (background() && childBusy())
    // A Wallet stretch costs the person money: say so once per stretch, when it is live.
    createEffect(() => {
      const id = childSessionId()
      const notice = id && live() ? walletNotice(id, props.metadata.worker) : undefined
      if (!notice || announcedWallet.has(notice.key)) return
      announcedWallet.add(notice.key)
      showToast({ variant: "default", icon: "alert-circle", title: notice.title, description: notice.description })
    })
    const now = useClock(() => live() && !!props.time?.start)
    const duration = () => {
      if (live() && props.time?.start) return elapsedLabel(now() - props.time.start)
      const recorded = props.metadata.durationMs as number | undefined
      // A worker whose outcome was never written back: the child's last
      // activity is the best end time; the dispatch call's own time is not.
      const finished = background() ? child()?.time?.updated : undefined
      const measured =
        finished !== undefined && props.time?.start
          ? finished - props.time.start
          : props.time?.end === undefined
            ? undefined
            : props.time.end - props.time.start
      return formatTaskDuration(recorded ?? measured)
    }
    // Phases come from the part state and the Task metadata the backend
    // recorded, never from the pending placeholder alone: a delegation that
    // fails before a child exists must not look like a worker in trouble.
    const phase = createMemo(() =>
      taskPhase({
        status: props.status,
        error: props.error,
        metadata: interrupted() ? { ...props.metadata, outcome: "partial" } : props.metadata,
        childBusy: childBusy(),
      }),
    )
    const outcome = () => taskOutcome(phase())
    const outcomeLabel = () => {
      if (interrupted() && props.status === "completed") return "Incomplete"
      switch (phase()) {
        case "preparing":
          return i18n.t("ui.tool.task.preparing")
        case "queued":
          return i18n.t("ui.tool.task.queued")
        case "running":
          return i18n.t("ui.tool.task.running")
        case "failed_to_start":
          return i18n.t("ui.tool.task.failedToStart")
        case "failed":
          return i18n.t("ui.tool.task.failed")
        case "partial":
          return i18n.t("ui.tool.task.partial")
        case "timed_out":
          return i18n.t("ui.tool.task.timedOut")
        case "cancelled":
          return i18n.t("ui.tool.status.cancelled")
        default:
          return Number(props.metadata.failedToolCalls) > 0
            ? i18n.t("ui.tool.task.completedWithErrors")
            : i18n.t("ui.tool.task.completed")
      }
    }
    const agentLabel = () =>
      i18n.t("ui.tool.agent", { type: sentenceCaseLabel(String(props.input.subagent_type || props.tool)) })
    // The backend mirrors the worker's tool calls onto the dispatch part; the
    // row names the one in flight so the reader knows what the worker is on
    // without opening it.
    const activity = () => {
      if (!live()) return
      const summary = props.metadata.summary as
        Array<{ tool?: string; state?: { status?: string; title?: string } }> | undefined
      const running = summary?.findLast((entry) => entry.state?.status === "running")
      if (!running) return
      const title = running.state?.title?.trim()
      return title || (running.tool ? sentenceCaseLabel(running.tool) : undefined)
    }

    const childPermission = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) return undefined
      const permissions = data.store.permission?.[sessionId] ?? []
      return permissions[0]
    })

    const childQuestion = createMemo(() => {
      const sessionId = childSessionId()
      if (!sessionId) return undefined
      const questions = data.store.question?.[sessionId] ?? []
      return questions[0]
    })

    const childRequest = createMemo(() => childPermission() ?? childQuestion())
    // A worker waiting on the user surfaces its request under the row; the
    // row itself opens the worker's session, where its work and handoff live.
    const attention = () => (childPermission() ? "permission" : childQuestion() ? "question" : undefined)
    const statusLabel = () =>
      attention() === "permission"
        ? i18n.t("ui.tool.task.needsApproval")
        : attention() === "question"
          ? i18n.t("ui.tool.task.hasQuestion")
          : outcomeLabel()

    const childToolPart = createMemo(() => {
      const request = childRequest()
      if (!request || !request.tool) return undefined
      const sessionId = childSessionId()
      if (!sessionId) return undefined
      // Find the tool part that owns the pending permission or question.
      const messages = data.store.message[sessionId] ?? []
      const message = findLast(messages, (m) => m.id === request.tool!.messageID)
      if (!message) return undefined
      const parts = data.store.part[message.id] ?? []
      for (const part of parts) {
        if (part.type === "tool" && (part as ToolPart).callID === request.tool!.callID) {
          return { part: part as ToolPart, message }
        }
      }

      return undefined
    })

    const respond = (response: PermissionReply, patterns?: string[]) => {
      const perm = childPermission()
      if (!perm || !data.respondToPermission) return
      data.respondToPermission({
        sessionID: perm.sessionID,
        permissionID: perm.id,
        response,
        patterns,
      })
    }

    const openAgent = () => {
      const sessionId = childSessionId()
      if (sessionId && data.navigateToSession) {
        data.navigateToSession(sessionId)
      }
    }

    const renderChildToolPart = () => {
      const toolData = childToolPart()
      if (!toolData) return null
      const { part } = toolData
      // @ts-expect-error
      const metadata = part.state?.metadata ?? {}
      const render = ToolRegistry.render(part.tool, metadata) ?? GenericTool
      const input = part.state?.input ?? {}
      return (
        <Dynamic
          component={render}
          input={input}
          tool={part.tool}
          metadata={metadata}
          // @ts-expect-error
          output={part.state.output}
          status={part.state.status}
          defaultOpen={true}
        />
      )
    }

    const canOpen = () => !!childSessionId() && !!data.navigateToSession
    return (
      <div
        data-component="tool-part-wrapper"
        data-permission={!!childPermission()}
        data-question={!!childQuestion()}
        data-request-permission={childPermission()?.permission}
      >
        <div
          data-component="delegation-card"
          data-worker={worker() ? "" : undefined}
          data-outcome={outcome()}
          data-phase={phase()}
          data-attention={attention()}
        >
          <button
            type="button"
            data-slot="delegation-summary"
            aria-label={`${statusLabel()}: ${String(props.input.description || agentLabel())} (${agentLabel()})`}
            disabled={!canOpen()}
            onClick={openAgent}
          >
            <span data-slot="delegation-mark" aria-hidden="true">
              <Show when={live() && !attention()} fallback={<Icon name="research" size="small" />}>
                <Spinner />
              </Show>
            </span>
            <span data-slot="delegation-heading">
              <span data-slot="delegation-title">{String(props.input.description || agentLabel())}</span>
              <span data-slot="delegation-subline">
                <span data-slot="delegation-status">{statusLabel()}</span>
                <Show when={!worker() && model()}>{(value) => <span>{value()}</span>}</Show>
                <Show when={worker()}>
                  {(view) => (
                    <>
                      <span data-slot="delegation-model" title={model()}>
                        {view().model}
                      </span>
                      <span data-slot="delegation-route" data-wallet={view().wallet ? "" : undefined}>
                        {view().wallet ? "Wallet · costs you" : view().route}
                      </span>
                    </>
                  )}
                </Show>
                <Show when={duration()}>{(value) => <span>{value()}</span>}</Show>
                <Show when={activity()}>{(value) => <span data-slot="delegation-activity">{value()}</span>}</Show>
              </span>
            </span>
            <span data-slot="delegation-summary-meta">
              <Show when={props.input.description && !worker()}>
                <span data-slot="delegation-agent">{agentLabel()}</span>
              </Show>
              <Show when={worker()}>
                {(view) => (
                  <span data-slot="delegation-side">
                    <span data-slot="delegation-agent">{view().role.replace(" worker", "")}</span>
                    <Show when={budget()}>
                      {(value) => (
                        <span
                          data-slot="delegation-budget"
                          title={`${exact(value().spent)} used of ${exact(value().limit)} · ${exact(value().remaining)} remaining`}
                        >
                          {amount(value().spent)} / {amount(value().limit)}
                        </span>
                      )}
                    </Show>
                  </span>
                )}
              </Show>
              <Show when={canOpen()}>
                <Icon name="chevron-right" size="small" />
              </Show>
            </span>
          </button>

          <Show
            when={
              (budget() || report() || interrupted() || worker()) &&
              !(worker() && live() && !worker()?.skipped && !worker()?.stretches.length)
            }
          >
            <div data-slot="delegation-report">
              <Show when={!worker() && budget()}>
                {(value) => (
                  <p
                    data-slot="delegation-budget"
                    title={`${exact(value().spent)} used of ${exact(value().limit)} · ${exact(value().remaining)} remaining`}
                  >
                    {amount(value().spent)} used of {amount(value().limit)} · {amount(value().remaining)} remaining
                  </p>
                )}
              </Show>
              <Show when={worker()?.skipped}>{(line) => <p data-slot="delegation-worker-skipped">{line()}</p>}</Show>
              <Show when={worker()}>
                {(view) => (
                  <>
                    <For each={view().stretches}>{(line) => <p data-slot="delegation-worker-stretch">{line}</p>}</For>
                    <Show when={view().reread}>{(line) => <p data-slot="delegation-worker-reread">{line()}</p>}</Show>
                  </>
                )}
              </Show>
              <Show when={reason()}>{(value) => <p data-slot="delegation-stop-reason">{value()}</p>}</Show>
              <Show when={resumable() && data.renderTaskActions && child()?.parentID}>
                {(parent) => (
                  <div data-slot="delegation-actions">
                    {data.renderTaskActions!({ sessionID: parent(), taskSessionID: childSessionId()! })}
                  </div>
                )}
              </Show>
              <Show when={findings()}>{(value) => <p data-slot="delegation-findings">{value()}</p>}</Show>
              <Show when={budget() || worker()?.reason || report()}>
                <div data-slot="delegation-tabs">
                  <Show when={report()}>
                    <button
                      type="button"
                      data-slot="delegation-tab"
                      data-tab="report"
                      aria-controls={`${panelId}-report`}
                      aria-expanded={panel() === "report"}
                      onClick={() => setPanel(panel() === "report" ? undefined : "report")}
                    >
                      Report
                    </button>
                  </Show>
                  <Show when={budget() || worker()?.reason}>
                    <button
                      type="button"
                      data-slot="delegation-tab"
                      data-tab="stats"
                      aria-controls={`${panelId}-stats`}
                      aria-expanded={panel() === "stats"}
                      onClick={() => setPanel(panel() === "stats" ? undefined : "stats")}
                    >
                      Stats
                    </button>
                  </Show>
                </div>
                <Show when={panel() === "stats"}>
                  <div id={`${panelId}-stats`} data-slot="delegation-panel" data-panel="stats">
                    <dl data-slot="delegation-stats">
                      <Show when={budget()}>
                        {(value) => (
                          <>
                            <dt>Spent</dt>
                            <dd>
                              {amount(value().spent)} used of {amount(value().limit)} · {amount(value().remaining)}{" "}
                              remaining
                            </dd>
                            <Show when={value().pending > 0}>
                              <dt>Pending</dt>
                              <dd>{amount(value().pending)}</dd>
                            </Show>
                            <dt>Deadline</dt>
                            <dd>{deadlineLabel(value().deadline, i18n.locale())}</dd>
                          </>
                        )}
                      </Show>
                      <Show when={worker()?.reason}>
                        {(why) => (
                          <>
                            <dt>Why</dt>
                            <dd>{why()}</dd>
                          </>
                        )}
                      </Show>
                    </dl>
                    <Show when={budget()}>
                      {(value) => (
                        <p data-slot="delegation-panel-note">
                          {value().unit === "usd"
                            ? "Allowance use, not a settled Wallet charge."
                            : "Model tokens, not account quota or cash charges."}{" "}
                          Calls are checked at dispatch boundaries; in-flight usage may exceed a reservation.
                        </p>
                      )}
                    </Show>
                  </div>
                </Show>
                <Show when={report() && panel() === "report"}>
                  <div id={`${panelId}-report`} data-slot="delegation-panel" data-panel="report">
                    <p data-slot="delegation-panel-note">
                      The worker's own account. Stats is what the runtime recorded.
                    </p>
                    <div data-slot="delegation-report-text">
                      <Markdown text={report().replace(/^\s*\**Outcome:[^\n]*\n+/i, "")} />
                    </div>
                  </div>
                </Show>
              </Show>
            </div>
          </Show>

          <Show when={attention()}>
            <div data-slot="delegation-body">
              <div data-slot="delegation-attention" data-kind={attention()}>
                <Show
                  when={childToolPart()}
                  fallback={
                    <div data-slot="delegation-attention-fallback">
                      <Icon name="research" size="small" />
                      <span>{String(props.input.description ?? agentLabel())}</span>
                    </div>
                  }
                >
                  {renderChildToolPart()}
                </Show>
                <Show when={childPermission()}>
                  <PermissionActions respond={respond} metadata={childPermission()?.metadata} />
                </Show>
                <Show when={childQuestion()}>{(request) => <QuestionPrompt request={request()} />}</Show>
              </div>
            </div>
          </Show>

          <Show when={handoff().outputs.length > 0}>
            <div data-slot="delegation-outputs">
              <For each={handoff().outputs}>
                {(file) => (
                  <button
                    type="button"
                    data-slot="delegation-output"
                    disabled={!file.artifactID || !data.openArtifact}
                    onClick={() => file.artifactID && data.openArtifact?.(file.artifactID)}
                  >
                    <Icon name="file" size="small" />
                    {file.filename}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    )
  },
})

ToolRegistry.register({
  name: "bash",
  render(props) {
    const i18n = useI18n()
    const command = () => String(props.input.command ?? props.metadata.command ?? "")
    const output = () => stripAnsi(stripBashMetadata(props.output ?? props.metadata.output))
    const transcript = () => [command() ? `$ ${command()}` : "", output()].filter(Boolean).join("\n\n")
    const [copy, setCopy] = createStore({ copied: false, error: false })
    const handleCopy = async () => {
      setCopy({ copied: false, error: false })
      if (!navigator.clipboard?.writeText) {
        setCopy("error", true)
        return
      }
      await navigator.clipboard.writeText(transcript()).then(
        () => setCopy("copied", true),
        () => setCopy("error", true),
      )
    }
    createEffect(() => {
      if (!copy.copied) return
      const timer = setTimeout(() => setCopy("copied", false), 2_000)
      onCleanup(() => clearTimeout(timer))
    })
    const subtitle = () => {
      if (typeof props.input.description === "string" && props.input.description.trim()) return props.input.description
      const command = typeof props.input.command === "string" ? props.input.command : ""
      return command.trim().split("\n")[0]?.slice(0, 80) || undefined
    }
    return (
      <BasicTool
        {...props}
        icon="console"
        trigger={{
          title: toolVerb(i18n, "bash", props.status, "ui.tool.shell"),
          subtitle: subtitle(),
        }}
      >
        <Show when={transcript()}>
          <div data-component="shell-output">
            <div data-slot="shell-output-actions">
              <IconButton
                icon={copy.copied ? "check" : "copy"}
                variant="ghost"
                onClick={handleCopy}
                aria-label={copy.copied ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
                title={copy.copied ? i18n.t("ui.message.copied") : i18n.t("ui.message.copy")}
              />
            </div>
            <Show when={copy.error}>
              <div data-slot="shell-output-copy-error" role="status" aria-live="polite">
                Could not copy. Select the command and output and copy it manually.
              </div>
            </Show>
            <div data-component="tool-output" data-scrollable>
              <pre>
                <code>{transcript()}</code>
              </pre>
            </div>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "edit",
  render(props) {
    const i18n = useI18n()
    const data = useData()
    const diffComponent = useDiffComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const filename = () => getFilename(props.input.filePath ?? "")
    const canOpen = () => !!(data.openFile && props.input.filePath)
    const bodyReady = () => !!(props.metadata.filediff?.path || props.input.filePath)
    return (
      <Show
        when={isToolDone(props.status) || bodyReady()}
        fallback={<ToolProgress label={i18n.t("ui.tool.running.edit")} subtitle={filename()} />}
      >
        <BasicTool
          {...props}
          icon="code-lines"
          trigger={
            <div data-component="edit-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">{i18n.t("ui.messagePart.title.edit")}</span>
                  <span
                    data-slot="message-part-title-filename"
                    classList={{ clickable: canOpen() }}
                    onClick={(e) => {
                      if (!canOpen()) return
                      e.stopPropagation()
                      data.openFile!(props.input.filePath!)
                    }}
                  >
                    {filename()}
                  </span>
                </div>
                <Show when={props.input.filePath?.includes("/")}>
                  <div data-slot="message-part-path">
                    <span data-slot="message-part-directory">{getDirectory(props.input.filePath!)}</span>
                  </div>
                </Show>
              </div>
              <div data-slot="message-part-actions">
                <Show when={toolChanges(props)}>{(changes) => <DiffChanges changes={changes()} />}</Show>
              </div>
            </div>
          }
        >
          <Show when={props.metadata.filediff?.path || props.input.filePath}>
            <div data-component="edit-content">
              <Dynamic
                component={diffComponent}
                before={{
                  name: props.metadata?.filediff?.file || props.input.filePath,
                  contents: props.metadata?.filediff?.before || props.input.oldString,
                }}
                after={{
                  name: props.metadata?.filediff?.file || props.input.filePath,
                  contents: props.metadata?.filediff?.after || props.input.newString,
                }}
              />
            </div>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </BasicTool>
      </Show>
    )
  },
})

ToolRegistry.register({
  name: "write",
  render(props) {
    const i18n = useI18n()
    const data = useData()
    const codeComponent = useCodeComponent()
    const diagnostics = createMemo(() => getDiagnostics(props.metadata.diagnostics, props.input.filePath))
    const filename = () => getFilename(props.input.filePath ?? "")
    const canOpen = () => !!(data.openFile && props.input.filePath)
    const bodyReady = () => !!props.input.content

    return (
      <Show
        when={isToolDone(props.status) || bodyReady()}
        fallback={<ToolProgress label={i18n.t("ui.tool.running.write")} subtitle={filename()} />}
      >
        <BasicTool
          {...props}
          icon="code-lines"
          trigger={
            <div data-component="write-trigger">
              <div data-slot="message-part-title-area">
                <div data-slot="message-part-title">
                  <span data-slot="message-part-title-text">{i18n.t("ui.messagePart.title.write")}</span>
                  <span
                    data-slot="message-part-title-filename"
                    classList={{ clickable: canOpen() }}
                    onClick={(e) => {
                      if (!canOpen()) return
                      e.stopPropagation()
                      data.openFile!(props.input.filePath!)
                    }}
                  >
                    {filename()}
                  </span>
                </div>
                <Show when={props.input.filePath?.includes("/")}>
                  <div data-slot="message-part-path">
                    <span data-slot="message-part-directory">{getDirectory(props.input.filePath!)}</span>
                  </div>
                </Show>
              </div>
              <div data-slot="message-part-actions">
                <Show when={toolChanges(props)}>{(changes) => <DiffChanges changes={changes()} />}</Show>
              </div>
            </div>
          }
        >
          <Show when={props.input.content}>
            <div data-component="write-content">
              <Dynamic
                component={codeComponent}
                file={{
                  name: props.input.filePath,
                  contents: props.input.content,
                  cacheKey: checksum(props.input.content),
                }}
                overflow="scroll"
              />
            </div>
          </Show>
          <DiagnosticsDisplay diagnostics={diagnostics()} />
        </BasicTool>
      </Show>
    )
  },
})

interface ApplyPatchFile {
  filePath: string
  relativePath: string
  type: "add" | "update" | "delete" | "move"
  diff: string
  before: string
  after: string
  additions: number
  deletions: number
  movePath?: string
}

ToolRegistry.register({
  name: "apply_patch",
  render(props) {
    const i18n = useI18n()
    const diffComponent = useDiffComponent()
    const files = createMemo(() => (props.metadata.files ?? []) as ApplyPatchFile[])

    const subtitle = createMemo(() => {
      const count = files().length
      if (count === 0) return ""
      return `${count} ${i18n.t(count > 1 ? "ui.common.file.other" : "ui.common.file.one")}`
    })

    return (
      <Show
        when={isToolDone(props.status) || files().length > 0}
        fallback={<ToolProgress label={i18n.t("ui.tool.running.patch")} subtitle={subtitle()} />}
      >
        <BasicTool
          {...props}
          icon="code-lines"
          trigger={{
            title: toolVerb(i18n, "apply_patch", props.status, "ui.tool.patch"),
            subtitle: subtitle(),
            action: <Show when={toolChanges(props)}>{(changes) => <DiffChanges changes={changes()} />}</Show>,
          }}
        >
          <Show when={files().length > 0}>
            <div data-component="apply-patch-files">
              <For each={files()}>
                {(file) => (
                  <div data-component="apply-patch-file">
                    <div data-slot="apply-patch-file-header">
                      <Switch>
                        <Match when={file.type === "delete"}>
                          <span data-slot="apply-patch-file-action" data-type="delete">
                            {i18n.t("ui.patch.action.deleted")}
                          </span>
                        </Match>
                        <Match when={file.type === "add"}>
                          <span data-slot="apply-patch-file-action" data-type="add">
                            {i18n.t("ui.patch.action.created")}
                          </span>
                        </Match>
                        <Match when={file.type === "move"}>
                          <span data-slot="apply-patch-file-action" data-type="move">
                            {i18n.t("ui.patch.action.moved")}
                          </span>
                        </Match>
                        <Match when={file.type === "update"}>
                          <span data-slot="apply-patch-file-action" data-type="update">
                            {i18n.t("ui.patch.action.patched")}
                          </span>
                        </Match>
                      </Switch>
                      <span data-slot="apply-patch-file-path">{file.relativePath}</span>
                      <Show when={file.type !== "delete"}>
                        <DiffChanges changes={{ additions: file.additions, deletions: file.deletions }} />
                      </Show>
                      <Show when={file.type === "delete"}>
                        <span data-slot="apply-patch-deletion-count">-{file.deletions}</span>
                      </Show>
                    </div>
                    <Show when={file.type !== "delete"}>
                      <div data-component="apply-patch-file-diff">
                        <Dynamic
                          component={diffComponent}
                          before={{ name: file.filePath, contents: file.before }}
                          after={{ name: file.filePath, contents: file.after }}
                        />
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </BasicTool>
      </Show>
    )
  },
})

ToolRegistry.register({
  name: "todowrite",
  render(props) {
    const i18n = useI18n()
    const todos = createMemo(() => {
      const meta = props.metadata?.todos
      if (Array.isArray(meta)) return meta

      const input = props.input.todos
      if (Array.isArray(input)) return input

      return []
    })

    const subtitle = createMemo(() => {
      const list = todos()
      if (list.length === 0) return ""
      return `${list.filter((t: Todo) => t.status === "completed").length}/${list.length}`
    })

    return (
      <BasicTool
        {...props}
        defaultOpen
        icon="checklist"
        trigger={{
          title: i18n.t("ui.tool.todos"),
          subtitle: subtitle(),
        }}
      >
        <Show when={todos().length}>
          <div data-component="todos">
            <For each={todos()}>
              {(todo: Todo) => (
                <Checkbox readOnly checked={todo.status === "completed"}>
                  <div data-slot="message-part-todo-content" data-completed={todo.status === "completed"}>
                    {todo.content}
                  </div>
                </Checkbox>
              )}
            </For>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "planwrite",
  render(props) {
    const todos = createMemo(() => {
      const meta = props.metadata?.todos
      if (Array.isArray(meta)) return meta
      return props.input?.todos ?? []
    })
    const subtitle = createMemo(() => {
      const list = todos()
      if (!list.length) return ""
      return `${list.filter((t: Todo) => t.status === "completed").length}/${list.length}`
    })
    return (
      <BasicTool
        {...props}
        icon="checklist"
        trigger={{
          title: "Plan updated",
          subtitle: subtitle(),
        }}
      />
    )
  },
})

ToolRegistry.register({
  name: "question",
  render(props) {
    const i18n = useI18n()
    const questions = createMemo(() => (props.input.questions ?? []) as QuestionInfo[])
    const answers = createMemo(() => (props.metadata.answers ?? []) as QuestionAnswer[])
    const completed = createMemo(() => answers().length > 0)

    // One question reads as "Question · <its header>"; several read as
    // "Questions · 3 questions". Answered, the count of answers follows.
    const title = createMemo(() =>
      questions().length === 1 ? i18n.t("ui.tool.question") : i18n.t("ui.tool.questions"),
    )
    const subtitle = createMemo(() => {
      const count = questions().length
      if (count === 0) return ""
      if (completed()) return i18n.t("ui.question.subtitle.answered", { count })
      if (count === 1) return questions()[0]?.header ?? ""
      return `${count} ${i18n.t("ui.common.question.other")}`
    })

    return (
      <BasicTool
        {...props}
        defaultOpen={completed()}
        icon="bubble-5"
        trigger={{
          title: title(),
          subtitle: subtitle(),
        }}
      >
        <Show when={completed()}>
          <div data-component="question-answers">
            <For each={questions()}>
              {(q, i) => {
                const answer = () => answers()[i()] ?? []
                return (
                  <div data-slot="question-answer-item">
                    <div data-slot="question-text">{q.question}</div>
                    <div data-slot="answer-text">{answer().join(", ") || i18n.t("ui.question.answer.none")}</div>
                  </div>
                )
              }}
            </For>
          </div>
        </Show>
      </BasicTool>
    )
  },
})

// --- Colab Plugin Tool Renderers ---

ToolRegistry.register({
  name: "colab_connect",
  render(props) {
    const connected = () => props.metadata?.connection?.state === "connected"
    const mode = () => props.metadata?.connection?.mode ?? props.input?.mode ?? "standard"
    const gpu = () => {
      if (props.output) {
        const match = props.output.match(/GPU:\s*(.+)/m)
        if (match) return match[1].trim()
      }
      return props.metadata?.connection?.gpu ?? ""
    }

    return (
      <BasicTool
        {...props}
        icon={connected() ? "link" : "circle-ban-sign"}
        trigger={{
          title: connected() ? "Colab Connected" : "Colab Connect",
          subtitle: connected()
            ? `${mode()} · ${gpu() || "GPU ready"}`
            : mode() === "enterprise"
              ? "Vertex AI"
              : "Bridge notebook",
        }}
      >
        <Show when={props.output}>
          <div data-component="tool-output" data-scrollable>
            <Markdown text={`\`\`\`\n${props.output}\n\`\`\``} />
          </div>
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "colab_execute",
  render(props) {
    const cellNum = () => props.metadata?.executionCount ?? "?"
    const status = () => props.metadata?.status ?? ""
    const code = () => props.input?.code ?? ""

    return (
      <BasicTool
        {...props}
        icon="console"
        trigger={{
          title: `Cell [${cellNum()}]`,
          subtitle: status() === "error" ? "Error" : code().split("\n")[0]?.slice(0, 80),
        }}
      >
        <div data-component="tool-output" data-scrollable>
          <Markdown
            text={`\`\`\`python\n${code()}\n\`\`\`${props.output ? "\n\n```\n" + stripAnsi(props.output) + "\n```" : ""}`}
          />
        </div>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "colab_status",
  render(props) {
    const state = () => props.metadata?.connection?.state ?? "unknown"
    return (
      <BasicTool
        {...props}
        icon="dot-grid"
        trigger={{
          title: "Colab Status",
          subtitle: state(),
        }}
      >
        <Show when={props.output}>
          <div data-component="tool-output" data-scrollable>
            <Markdown text={`\`\`\`\n${stripAnsi(props.output ?? "")}\n\`\`\``} />
          </div>
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "colab_finetune",
  render(props) {
    const workflow = () => (props.input?.workflow ?? "").toUpperCase()
    const model = () => props.input?.model ?? ""
    const failed = () => props.output?.includes("FAILED") ?? false
    const complete = () => props.output?.includes("COMPLETE") ?? false

    return (
      <BasicTool
        {...props}
        defaultOpen
        icon={failed() ? "circle-ban-sign" : complete() ? "circle-check" : "settings-gear"}
        trigger={{
          title: `Fine-tune ${workflow()}`,
          subtitle: model(),
        }}
      >
        <Show when={props.output}>
          <div data-component="tool-output" data-scrollable>
            <Markdown text={`\`\`\`\n${stripAnsi(props.output ?? "")}\n\`\`\``} />
          </div>
        </Show>
      </BasicTool>
    )
  },
})

ToolRegistry.register({
  name: "colab_notebook",
  render(props) {
    const workflow = () => props.input?.workflow ?? "notebook"
    const path = () => props.metadata?.path ?? props.output?.match(/generated:\s*(.+)/m)?.[1] ?? ""

    return (
      <BasicTool
        {...props}
        icon="code"
        trigger={{
          title: `Notebook: ${workflow()}`,
          subtitle: path() ? path().split("/").pop() : "",
        }}
      >
        <Show when={props.output}>
          <div data-component="tool-output" data-scrollable>
            <Markdown text={props.output ?? ""} />
          </div>
        </Show>
      </BasicTool>
    )
  },
})

// --- End Colab Plugin Tool Renderers ---

/** The card for a permission request that no tool call in the transcript owns,
 * such as the check that runs after a finished answer. */
export function PermissionPrompt(props: { request: PermissionRequest }) {
  const data = useData()
  const respond = (response: PermissionReply, patterns?: string[]) =>
    data.respondToPermission?.({
      sessionID: props.request.sessionID,
      permissionID: props.request.id,
      response,
      patterns,
    })
  // The card shortens a command and leaves the rest to the tool row above it.
  // There is no such row here, so everything that is approved is shown.
  const subject = () => {
    const shell = props.request.metadata?.shell as { command?: unknown } | undefined
    if (typeof shell?.command === "string" && shell.command.trim()) return shell.command
    return [props.request.permission, ...props.request.patterns].join("\n")
  }
  return (
    <div
      data-component="tool-part-wrapper"
      data-permission="true"
      data-session-id={props.request.sessionID}
      data-request-permission={props.request.permission}
    >
      <div data-component="shell-output">
        <div data-component="tool-output" data-scrollable>
          <pre>
            <code>{subject()}</code>
          </pre>
        </div>
      </div>
      <PermissionActions respond={respond} metadata={props.request.metadata} commandShown />
    </div>
  )
}

export function QuestionPrompt(props: { request: QuestionRequest }) {
  const data = useData()
  const i18n = useI18n()
  const questions = createMemo(() => props.request.questions)
  const single = createMemo(() => questions().length === 1 && questions()[0]?.multiple !== true)

  const [store, setStore] = createStore({
    tab: 0,
    answers: [] as QuestionAnswer[],
    custom: [] as string[],
    editing: false,
  })

  const question = createMemo(() => questions()[store.tab])
  // A question that asks for a login or token is a credential request: point
  // at the encrypted store instead of letting a secret land in the chat.
  const credential = createMemo(
    () =>
      !!data.openCredentials &&
      /\b(credentials?|tokens?|api\s*keys?|log\s*in|login|sign\s*in|gh auth|hf auth|hugging\s*face|github)\b/i.test(
        `${question()?.header ?? ""} ${question()?.question ?? ""}`,
      ),
  )
  const confirm = createMemo(() => !single() && store.tab === questions().length)
  const options = createMemo(() => question()?.options ?? [])
  const input = createMemo(() => store.custom[store.tab] ?? "")
  const multi = createMemo(() => question()?.multiple === true)
  const customPicked = createMemo(() => {
    const value = input()
    if (!value) return false
    return store.answers[store.tab]?.includes(value) ?? false
  })

  function submit() {
    const answers = questions().map((_, i) => store.answers[i] ?? [])
    data.replyToQuestion?.({
      requestID: props.request.id,
      answers,
    })
  }

  function reject() {
    data.rejectQuestion?.({
      requestID: props.request.id,
    })
  }

  function pick(answer: string, custom: boolean = false) {
    const answers = [...store.answers]
    answers[store.tab] = [answer]
    setStore("answers", answers)
    if (custom) {
      const inputs = [...store.custom]
      inputs[store.tab] = answer
      setStore("custom", inputs)
    }
    if (single()) {
      data.replyToQuestion?.({
        requestID: props.request.id,
        answers: [[answer]],
      })
      return
    }
    setStore("tab", store.tab + 1)
  }

  function toggle(answer: string) {
    const existing = store.answers[store.tab] ?? []
    const next = [...existing]
    const index = next.indexOf(answer)
    if (index === -1) next.push(answer)
    if (index !== -1) next.splice(index, 1)
    const answers = [...store.answers]
    answers[store.tab] = next
    setStore("answers", answers)
  }

  function selectTab(index: number) {
    setStore("tab", index)
    setStore("editing", false)
  }

  function selectOption(optIndex: number) {
    if (optIndex === options().length) {
      setStore("editing", true)
      return
    }
    const opt = options()[optIndex]
    if (!opt) return
    if (multi()) {
      toggle(opt.label)
      return
    }
    pick(opt.label)
  }

  function handleCustomSubmit(e: Event) {
    e.preventDefault()
    const value = input().trim()
    if (!value) {
      setStore("editing", false)
      return
    }
    if (multi()) {
      const existing = store.answers[store.tab] ?? []
      const next = [...existing]
      if (!next.includes(value)) next.push(value)
      const answers = [...store.answers]
      answers[store.tab] = next
      setStore("answers", answers)
      setStore("editing", false)
      return
    }
    pick(value, true)
    setStore("editing", false)
  }

  return (
    <div
      data-component="request-card"
      data-kind="question"
      aria-label={`${i18n.t("ui.question.eyebrow")}: ${question()?.header ?? ""}`}
    >
      <div data-slot="request-head">
        <Icon name="help" size="small" />
        <div data-slot="request-copy">
          <span data-slot="request-eyebrow">{i18n.t("ui.question.eyebrow")}</span>
          <Show when={single() && question()?.header}>
            {(header) => <strong data-slot="request-title">{header()}</strong>}
          </Show>
        </div>
      </div>
      <Show when={!single()}>
        <div data-slot="question-tabs">
          <For each={questions()}>
            {(q, index) => {
              const active = () => index() === store.tab
              const answered = () => (store.answers[index()]?.length ?? 0) > 0
              return (
                <button
                  data-slot="question-tab"
                  data-active={active()}
                  data-answered={answered()}
                  onClick={() => selectTab(index())}
                >
                  {q.header}
                </button>
              )
            }}
          </For>
          <button data-slot="question-tab" data-active={confirm()} onClick={() => selectTab(questions().length)}>
            {i18n.t("ui.common.confirm")}
          </button>
        </div>
      </Show>

      <Show when={!confirm()}>
        <div data-slot="question-content">
          <div data-slot="question-text">
            {question()?.question}
            {multi() ? " " + i18n.t("ui.question.multiHint") : ""}
          </div>
          <Show when={credential()}>
            <div data-slot="question-credential">
              <span>{i18n.t("ui.question.credentialHint")}</span>
              <button type="button" onClick={() => data.openCredentials?.()}>
                {i18n.t("ui.question.openCredentials")}
              </button>
            </div>
          </Show>
          <div
            data-slot="question-options"
            role={multi() ? "group" : "radiogroup"}
            data-multiple={multi() ? "true" : undefined}
          >
            <For each={options()}>
              {(opt, i) => {
                const picked = () => store.answers[store.tab]?.includes(opt.label) ?? false
                // The model marks its recommendation in the label itself; show
                // it as a quiet tag and keep the full label as the answer.
                const recommended = () => /\s*\(recommended\)\s*$/i.test(opt.label)
                const shown = () => opt.label.replace(/\s*\(recommended\)\s*$/i, "")
                return (
                  <button
                    type="button"
                    data-slot="question-option"
                    data-picked={picked()}
                    role={multi() ? "checkbox" : "radio"}
                    aria-checked={picked()}
                    onClick={() => selectOption(i())}
                  >
                    <span data-slot="option-mark" aria-hidden="true" />
                    <span data-slot="option-copy">
                      <span data-slot="option-label">
                        {shown()}
                        <Show when={recommended()}>
                          <span data-slot="option-tag">{i18n.t("ui.question.recommended")}</span>
                        </Show>
                      </span>
                      <Show when={opt.description}>
                        <span data-slot="option-description">{opt.description}</span>
                      </Show>
                    </span>
                  </button>
                )
              }}
            </For>
            <Show when={question()?.custom !== false}>
              <button
                type="button"
                data-slot="question-option"
                data-custom="true"
                data-picked={customPicked()}
                role={multi() ? "checkbox" : "radio"}
                aria-checked={customPicked()}
                onClick={() => selectOption(options().length)}
              >
                <span data-slot="option-mark" aria-hidden="true" />
                <span data-slot="option-copy">
                  <span data-slot="option-label">{i18n.t("ui.messagePart.option.typeOwnAnswer")}</span>
                  <Show when={!store.editing && input()}>
                    <span data-slot="option-description">{input()}</span>
                  </Show>
                </span>
              </button>
              <Show when={store.editing}>
                <form data-slot="custom-input-form" onSubmit={handleCustomSubmit}>
                  <input
                    ref={(el) => setTimeout(() => el.focus(), 0)}
                    type="text"
                    data-slot="custom-input"
                    placeholder={i18n.t("ui.question.custom.placeholder")}
                    value={input()}
                    onInput={(e) => {
                      const inputs = [...store.custom]
                      inputs[store.tab] = e.currentTarget.value
                      setStore("custom", inputs)
                    }}
                  />
                  <Button type="submit" variant="primary" size="small">
                    {multi() ? i18n.t("ui.common.add") : i18n.t("ui.common.submit")}
                  </Button>
                  <Button type="button" variant="ghost" size="small" onClick={() => setStore("editing", false)}>
                    {i18n.t("ui.common.cancel")}
                  </Button>
                </form>
              </Show>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={confirm()}>
        <div data-slot="question-review">
          <div data-slot="review-title">{i18n.t("ui.messagePart.review.title")}</div>
          <For each={questions()}>
            {(q, index) => {
              const value = () => store.answers[index()]?.join(", ") ?? ""
              const answered = () => Boolean(value())
              return (
                <div data-slot="review-item">
                  <span data-slot="review-label">{q.question}</span>
                  <span data-slot="review-value" data-answered={answered()}>
                    {answered() ? value() : i18n.t("ui.question.review.notAnswered")}
                  </span>
                </div>
              )
            }}
          </For>
        </div>
      </Show>

      <div data-slot="question-actions">
        <Button variant="ghost" size="small" onClick={reject}>
          {i18n.t("ui.common.dismiss")}
        </Button>
        <Show when={!single()}>
          <Show when={confirm()}>
            <Button variant="primary" size="small" onClick={submit}>
              {i18n.t("ui.common.submit")}
            </Button>
          </Show>
          <Show when={!confirm() && multi()}>
            <Button
              variant="secondary"
              size="small"
              onClick={() => selectTab(store.tab + 1)}
              disabled={(store.answers[store.tab]?.length ?? 0) === 0}
            >
              {i18n.t("ui.common.next")}
            </Button>
          </Show>
        </Show>
      </div>
    </div>
  )
}
