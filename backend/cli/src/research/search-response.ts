import type z from "zod"

const BODY_LIMIT = 2 * 1024 * 1024

export async function readSearchResponse<T extends z.ZodType>(
  response: globalThis.Response,
  signal: AbortSignal,
  provider: string,
  schema: T,
): Promise<z.output<T>> {
  if (Number(response.headers.get("content-length")) > BODY_LIMIT) {
    await response.body?.cancel()
    throw new Error(`${provider} search response exceeded the 2 MB safety limit`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error(`${provider} returned an empty search response`)
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener("abort", abort, { once: true })
  const chunks: Uint8Array[] = []
  const state = { bytes: 0 }
  try {
    while (true) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      state.bytes += chunk.value.byteLength
      if (state.bytes > BODY_LIMIT) throw new Error(`${provider} search response exceeded the 2 MB safety limit`)
      chunks.push(chunk.value)
    }
    const raw = await new globalThis.Response(Buffer.concat(chunks)).json().catch(() => undefined)
    const parsed = schema.safeParse(raw)
    if (!parsed.success) throw new Error(`${provider} returned an invalid search response`)
    return parsed.data
  } finally {
    signal.removeEventListener("abort", abort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
