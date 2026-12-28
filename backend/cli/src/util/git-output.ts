import { ProcessOutput } from "./process-output"
import { withoutControlPlane } from "./control-plane-env"

export namespace GitOutput {
  export const MAX_BYTES = 64 * 1024
  export const TIMEOUT_MS = 10_000

  export interface Options {
    maxBytes?: number
    timeoutMs?: number
    signal?: AbortSignal
  }

  export interface SyncResult {
    bytes: Buffer
    code: number | null
    stopped: boolean
    truncated: boolean
  }

  const limits = (options: Options) => {
    const maxBytes = options.maxBytes ?? MAX_BYTES
    const timeoutMs = options.timeoutMs ?? TIMEOUT_MS
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Git output maxBytes must be positive")
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Git timeoutMs must be positive")
    return { maxBytes, timeoutMs }
  }

  // Git runs in project folders whose own config (core.fsmonitor, hooks)
  // may run commands: never with the desktop shell's tokens.
  const env = () => ({
    ...withoutControlPlane(process.env),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    GIT_TERMINAL_PROMPT: "0",
  })

  export async function run(args: string[], cwd: string, options: Options = {}) {
    const limit = limits(options)
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      env: env(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    return ProcessOutput.collect(proc, {
      maxBytes: limit.maxBytes,
      timeoutMs: limit.timeoutMs,
      signal: options.signal,
    })
  }

  /** The full output, however large. Use this and not Bun's `$` when the output
   * grows with the project: on Bun 1.3 a `$` call never ends once a program has
   * written more than about 130 KB. */
  export async function all(args: string[], cwd: string) {
    try {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        env: withoutControlPlane(process.env),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).arrayBuffer(),
        proc.exited,
      ])
      return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }
    } catch (error) {
      // No git, or no such folder: a failure like any other, for the caller to report.
      return { exitCode: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(String(error)) }
    }
  }

  export async function text(args: string[], cwd: string, options: Options = {}): Promise<string | undefined> {
    const result = await run(args, cwd, options).catch(() => undefined)
    if (!result || result.code !== 0 || result.timedOut || result.truncated) return
    return result.bytes.toString().trim()
  }

  export function runSync(args: string[], cwd: string, options: Options = {}): SyncResult {
    const limit = limits(options)
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      env: env(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      maxBuffer: limit.maxBytes,
      timeout: limit.timeoutMs,
    })
    return {
      bytes: Buffer.from(proc.stdout.subarray(0, limit.maxBytes)),
      code: proc.exitCode,
      stopped: !!proc.signalCode,
      truncated: proc.stdout.byteLength > limit.maxBytes,
    }
  }

  export function textSync(args: string[], cwd: string, options: Options = {}): string | undefined {
    try {
      const result = runSync(args, cwd, options)
      if (result.code !== 0 || result.stopped || result.truncated) return
      return result.bytes.toString().trim()
    } catch {
      return
    }
  }
}
