import type { JSX } from "solid-js"
import type {
  Message,
  Session,
  Part,
  FileDiff,
  SessionStatus,
  SessionRequestProgress,
  PermissionRequest,
  QuestionRequest,
  QuestionAnswer,
} from "@synsci/sdk/v2"
import { createSimpleContext } from "./helper"
import { PreloadMultiFileDiffResult } from "@pierre/diffs/ssr"

type Data = {
  session: Session[]
  session_status: {
    [sessionID: string]: SessionStatus
  }
  // Live provider request phase per session. Optional: older backends never
  // publish it and the status line falls back to its generic copy.
  session_progress?: {
    [sessionID: string]: SessionRequestProgress
  }
  session_diff: {
    [sessionID: string]: FileDiff[]
  }
  session_diff_preload?: {
    [sessionID: string]: PreloadMultiFileDiffResult<any>[]
  }
  permission?: {
    [sessionID: string]: PermissionRequest[]
  }
  question?: {
    [sessionID: string]: QuestionRequest[]
  }
  message: {
    [sessionID: string]: Message[]
  }
  part: {
    [messageID: string]: Part[]
  }
}

export type PermissionRespondFn = (input: {
  sessionID: string
  permissionID: string
  response: "once" | "turn" | "session" | "project" | "always" | "block" | "reject"
  /** What an approval grants, when the card offers a choice (a subset of the request's `always`). */
  patterns?: string[]
}) => void

export type QuestionReplyFn = (input: { requestID: string; answers: QuestionAnswer[] }) => void

export type QuestionRejectFn = (input: { requestID: string }) => void

export type NavigateToSessionFn = (sessionID: string) => void

/** Explicit save: register a written file as a durable Result. */
export type SaveArtifactFn = (path: string) => Promise<void>

/** Open a durable saved artifact version in the contextual Files surface. */
export type OpenArtifactFn = (id: string) => void

export type ComputeJobDetails = {
  id: string
  name: string
  status: string
  command: string
  completed_at?: string
  exit_code?: number | null
  error?: string
  capture_error?: string
  cleanup_error?: string
  lifecycle?: { delivery: string; resource: string; recoverable: boolean }
  artifacts?: { path: string; artifact_id?: string }[]
}

export const { use: useData, provider: DataProvider } = createSimpleContext({
  name: "Data",
  init: (props: {
    data: Data
    directory: string
    onPermissionRespond?: PermissionRespondFn
    onQuestionReply?: QuestionReplyFn
    onQuestionReject?: QuestionRejectFn
    onNavigateToSession?: NavigateToSessionFn
    onOpenFile?: (path: string) => void
    onOpenAttachment?: (file: { filename?: string; mime: string; url: string }) => boolean
    onOpenArtifact?: OpenArtifactFn
    onSaveArtifact?: SaveArtifactFn
    onLoadComputeJob?: (id: string) => Promise<ComputeJobDetails | undefined>
    onResolveFileReceipts?: (sessionID: string, paths: readonly string[]) => Promise<string[]>
    /** Open the host's credential settings; question cards that ask for a login offer it. */
    onOpenCredentials?: () => void
    /** Send a turn's user message again as a new request, after a provider stopped answering. */
    onResendTurn?: (input: { sessionID: string; messageID: string }) => void
    /** Continue actions for a worker that stopped at a runtime limit, shown on its Task card. */
    renderTaskActions?: (input: { sessionID: string; taskSessionID: string }) => JSX.Element
  }) => {
    return {
      get store() {
        return props.data
      },
      get directory() {
        return props.directory
      },
      respondToPermission: props.onPermissionRespond,
      replyToQuestion: props.onQuestionReply,
      rejectQuestion: props.onQuestionReject,
      navigateToSession: props.onNavigateToSession,
      openFile: props.onOpenFile,
      openAttachment: props.onOpenAttachment,
      openArtifact: props.onOpenArtifact,
      saveArtifact: props.onSaveArtifact,
      loadComputeJob: props.onLoadComputeJob,
      renderTaskActions: props.renderTaskActions,
      resolveFileReceipts: props.onResolveFileReceipts,
      openCredentials: props.onOpenCredentials,
      resendTurn: props.onResendTurn,
    }
  },
})
