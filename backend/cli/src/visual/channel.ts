import z from "zod"
import { RunPaths } from "../sandbox/run-paths"

/** Client for the desktop shell's visual channel (the other side of the wire is
 * frontend/desktop/src/visual/channel.mjs). */
export namespace VisualChannel {
  export type Action =
    | "open"
    | "capture"
    | "frames"
    | "act"
    | "inspect"
    | "record"
    | "figure"
    | "visual_link"
    | "browser_open"
    | "browser_read"
    | "browser_extract"
    | "browser_act"
    | "browser_capture"
    | "browser_back"
    | "browser_forward"
    | "browser_reload"
    | "browser_tabs"
    | "browser_download"
    | "browser_upload"
    | "browser_confirm"
    | "browser_handover"
  export type Image = { mime: string; data: string; label?: string }
  export type Reply =
    { kind: "ok"; result: Record<string, unknown>; images: Image[] } | { kind: "refused" } | { kind: "queued" }

  const Ok = z.object({
    ok: z.literal(true),
    result: z.record(z.string(), z.unknown()).default({}),
    images: z.array(z.object({ mime: z.string(), data: z.string(), label: z.string().optional() })).default([]),
  })

  /** An older desktop channel provides the full Linux contract. */
  export function websitesOnly() {
    return process.env.OPENSCIENCE_DESKTOP_VISUAL_MODE === "web"
  }

  /** Not in a run with path rules: the shell is another process, which opens
   * and writes project files without knowing them. */
  export function available() {
    return (
      !RunPaths.active() &&
      !!process.env.OPENSCIENCE_DESKTOP_VISUAL_URL &&
      /^[0-9a-f]{64}$/.test(process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN ?? "")
    )
  }

  /**
   * Whether the shell still answers on its channel: any HTTP reply is "up".
   * A refused connection (the shell quit, or restarted on another port) is
   * "refused"; anything else that fails (a dropped connection, a shell too
   * busy to reply in time) is "failed", which alone does not mean it is gone.
   */
  export async function probe(): Promise<"up" | "refused" | "failed"> {
    if (!available()) return "refused"
    try {
      const response = await fetch(`${process.env.OPENSCIENCE_DESKTOP_VISUAL_URL}/command`, {
        method: "GET",
        headers: { Authorization: `Bearer ${process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN}` },
        signal: AbortSignal.timeout(5_000),
      })
      await response.body?.cancel().catch(() => {})
      return "up"
    } catch (error) {
      return refusedConnection(error) ? "refused" : "failed"
    }
  }

  // Bun names a refused connection ConnectionRefused; Node's fetch ECONNREFUSED on its cause.
  function refusedConnection(error: unknown) {
    const codes = [error, (error as { cause?: unknown } | null)?.cause].map(
      (value) => (value as { code?: unknown } | null)?.code,
    )
    return codes.some((code) => code === "ConnectionRefused" || code === "ECONNREFUSED")
  }

  export async function send(
    input: { sessionID: string; directory: string; action: Action; args: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<Reply> {
    if (!available()) throw new Error("The visual engine is unavailable")
    const timeout = AbortSignal.timeout(90_000)
    const response = await fetch(`${process.env.OPENSCIENCE_DESKTOP_VISUAL_URL}/command`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENSCIENCE_DESKTOP_VISUAL_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch((error) => {
      // The call's own abort stays as it is; the rest is told plainly.
      if (signal?.aborted) throw error
      if (timeout.aborted) throw new Error("The visual engine did not answer in time", { cause: error })
      throw new Error("The visual engine is unavailable (the desktop app may have closed)", { cause: error })
    })
    const body: unknown = await response.json().catch(() => undefined)
    if (body === undefined) throw new Error(`The visual engine sent an unreadable reply (${response.status})`)
    const record = typeof body === "object" && body ? (body as Record<string, unknown>) : {}
    if (response.status === 409 && record.refused === "person") return { kind: "refused" }
    if (response.status === 202 && record.queued === true) return { kind: "queued" }
    if (response.status === 400 || response.status === 500) {
      throw new Error(typeof record.error === "string" ? record.error : `The visual engine failed (${response.status})`)
    }
    const ok = response.status === 200 ? Ok.safeParse(body) : undefined
    if (!ok?.success) throw new Error(`The visual engine sent an unexpected reply (${response.status})`)
    return { kind: "ok", result: ok.data.result, images: ok.data.images }
  }
}
