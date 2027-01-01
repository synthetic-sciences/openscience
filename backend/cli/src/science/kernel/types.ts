import { SANDBOX_BACKENDS } from "@/sandbox/backend"
import z from "zod"

/**
 * Generalized persistent-kernel interface.
 *
 * Abstracts the pattern proven in `tool/biology/notebook.ts` (a long-lived
 * Python process that executes cells and returns results) so the kernel agent
 * can add multiple language backends — python, R, and beyond — behind ONE
 * uniform contract with Jupyter-style MIME-bundle results.
 *
 * A `KernelManager` owns per-session kernel lifecycles; a `Kernel` is a single
 * persistent interpreter process whose namespace survives across `execute`
 * calls.
 */

export type KernelLanguage = "python" | "r" | (string & {})

export const AtlasEnvironment = {
  access: "host_broker",
  credentials: "withheld",
  sources: "source_ids_only",
} as const

export const KernelEnvironment = z.object({
  cwd: z.string(),
  interpreter: z.object({
    name: z.string(),
    binary: z.string(),
    version: z.string().optional(),
  }),
  atlas: z.object({
    access: z.literal(AtlasEnvironment.access),
    credentials: z.literal(AtlasEnvironment.credentials),
    sources: z.literal(AtlasEnvironment.sources),
  }),
  sandbox: z.object({
    requested: z.boolean(),
    enforced: z.boolean(),
    backend: z.enum(SANDBOX_BACKENDS),
    network: z.enum(["allow", "deny", "allowlist"]),
    platform: z.string(),
    available: z.boolean(),
    tool: z.string().optional(),
    reason: z.string().optional(),
    warning: z.string().optional(),
  }),
})
export type KernelEnvironment = z.infer<typeof KernelEnvironment>

/**
 * A Jupyter-style MIME bundle: keys are MIME types, values are the encoded
 * representation (text/plain, text/html, image/png as base64, application/json,
 * application/vnd.plotly.v1+json, etc.). Renderers pick the richest key they
 * understand.
 */
export type MimeBundle = Record<string, string>

/** One output emitted during execution (stream text or a rich display value). */
export interface KernelOutput {
  type: "stream" | "display" | "result" | "error"
  /** For stream outputs: "stdout" | "stderr". */
  name?: "stdout" | "stderr"
  /** For display/result outputs: the MIME bundle. */
  data?: MimeBundle
  /** For error outputs: name + message + traceback. */
  error?: { name: string; message: string; traceback?: string[] }
}

/** Result of executing a single cell. */
export interface ExecuteResult {
  /** True if the cell completed without an uncaught exception. */
  ok: boolean
  /** Ordered outputs (stream chunks, rich displays, final value, errors). */
  outputs: KernelOutput[]
  /** Convenience: concatenated stdout. */
  stdout: string
  /** Convenience: concatenated stderr. */
  stderr: string
  /** Monotonic execution counter within the kernel. */
  executionCount?: number
  /** Local content-addressed record for this execution and its outputs. */
  provenanceID?: string
  /** Session-workspace files created or changed by this execution. */
  files?: string[]
}

export interface ExecuteOptions {
  /** Per-cell timeout in ms. */
  timeout?: number
  /** Abort signal wired from the tool context. */
  signal?: AbortSignal
  /** Whether to capture rich (MIME) display outputs. Default true. */
  rich?: boolean
  /** Message, tool call, and human-facing cell identity used for lineage/UI. */
  origin?: {
    messageID?: string
    callID?: string
    title?: string
    source?: string
    /** Who asked for the run. Never inferred from a missing message id. */
    actor?: "person" | "agent" | "unattributed"
    /** Notebook path the run belongs to, when it was run from a notebook. */
    notebook?: string
    /** `id:<nbformat id>` or `pos:<code-cell ordinal>`. */
    cellKey?: string
    cellPosition?: number
  }
  /** Internal lifecycle hook fired when a queued cell actually starts. */
  onStart?: () => void | Promise<void>
  /**
   * Internal hook for kernels that report a variable snapshot after every run
   * (`Kernel.snapshots`): called once, after the result has been returned,
   * with the snapshot taken right after this run, or undefined when it was
   * skipped (more input waiting, time cap, kernel gone).
   */
  onVariables?: (vars: Record<string, string> | undefined) => void
}

/** Sandbox policy captured by ExecutionAuthority at the final spawn boundary.
 * Kernel managers consume this snapshot instead of re-reading mutable config. */
export interface KernelSandboxPolicy {
  readonly enabled: boolean
  readonly network: "allow" | "deny" | "allowlist"
  readonly allowWrite: readonly string[]
  readonly onUnavailable: "warn" | "error" | "allow"
}

export interface KernelStartOptions {
  /** Owning session, used to assemble its durable filesystem grants. */
  sessionID?: string
  /** Working directory for the interpreter process. */
  cwd?: string
  /** Extra environment variables. */
  env?: Record<string, string>
  /** Resolver-owned package directories required for interpreter imports.
   * These are derived runtime paths, never arbitrary caller PYTHONPATH. */
  extraReadable?: string[]
  /** Narrow writable roots granted only to this process incarnation. Used for
   * explicitly approved package/environment mutations, never normal code. */
  extraWritable?: string[]
  /** Narrow network override for an explicitly approved process incarnation.
   * Package mutations may contact package repositories even when ordinary
   * analysis runtimes inherit a deny-by-default project policy. */
  sandboxNetwork?: "allow" | "deny"
  /** Internal immutable sandbox snapshot authorized for this exact spawn.
   * Registry-owned: callers cannot override the final authority decision. */
  sandboxPolicy?: KernelSandboxPolicy
  /** Immutable filesystem roots captured with the final execution-authority
   * decision. Registry-owned: managers must not rebuild a narrower or newer
   * grant set after the spawn boundary has been authorized. */
  authorizedReadable?: readonly string[]
  authorizedWritable?: readonly string[]
  /** Interpreter binary override (e.g. a specific python/Rscript path). */
  binary?: string
  /** Stable user-facing name for the selected interpreter environment. */
  environmentName?: string
  /** Internal durable process ownership allocated by the registry before the
   * interpreter is spawned. Kernel managers should register it immediately
   * after spawn and before waiting for the ready handshake. */
  processOwnership?: {
    id: string
    projectID: string
    sessionID: string
    authorityGeneration: string
    /** Exact backend owner used by Linux's pre-exec subreaper gate. */
    linuxOwner?: { pid: number; identity: string }
  }
}

export interface KernelProcess {
  /** OS process identifier for this exact live incarnation. */
  pid: number
  /** Host timestamp captured when this process was spawned. */
  startedAt: number
  /** Platform process-start token used to guard against PID reuse when available. */
  token?: string
  /** Synced durable ownership record for this process group. */
  ownershipID?: string
}

/** A single persistent interpreter process. State persists across executes. */
export interface Kernel {
  readonly id: string
  readonly language: KernelLanguage
  /** The actual working directory and sandbox policy applied to this process. */
  readonly environment?: KernelEnvironment
  /** True once the process is up and the ready handshake has completed. */
  readonly ready: boolean
  /** Identity of the exact child process, including a PID-reuse guard where supported. */
  readonly process?: KernelProcess
  /** True when the process exited without an intentional lifecycle operation. */
  readonly crashed?: boolean
  /** True while this kernel is executing or has work waiting. */
  readonly busy?: boolean
  /** Number of executions waiting behind the currently-running cell. */
  readonly queueDepth?: number
  /** Start the underlying process and block until ready. */
  start(opts?: KernelStartOptions): Promise<void>
  /** Execute a code cell; namespace/imports/state persist to the next call. */
  execute(code: string, opts?: ExecuteOptions): Promise<ExecuteResult>
  /** Interrupt the currently-running cell without killing the kernel, if supported. */
  interrupt?(): Promise<boolean>
  /** True when every run reports its variable snapshot through `ExecuteOptions.onVariables`. */
  readonly snapshots?: boolean
  /**
   * Summary of the user's variables (name → short type/shape descriptor,
   * never values). Undefined when busy, past the time cap, or incomplete. Must
   * not change the execution count or add names to the user's namespace, and
   * avoids user code: only metadata of known types is read (see each
   * language's inspector for what that covers).
   */
  inspect?(opts?: { timeoutMs?: number }): Promise<Record<string, string> | undefined>
  /** Terminate the process and release resources. */
  shutdown(): Promise<void>
}

/** Factory + lifecycle owner. One manager per language backend implementation. */
export interface KernelManager {
  readonly language: KernelLanguage
  /** Get-or-create the persistent kernel for a session key. */
  get(sessionID: string, opts?: KernelStartOptions): Promise<Kernel>
  /** Shut down and forget a session's kernel. */
  release(sessionID: string): Promise<void>
  /** Whether a kernel process for this key is ready. */
  active?(sessionID: string): boolean
  /** Shut down every kernel this manager owns. */
  shutdownAll(): Promise<void>
}
