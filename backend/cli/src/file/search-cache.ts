export function createSearchCache<T>(input: {
  scan: (signal: AbortSignal) => Promise<T>
  maxAgeMs: number
  now?: () => number
  onError?: (error: unknown) => void
}) {
  const now = input.now ?? Date.now
  let value: T | undefined
  let pending: { controller: AbortController; result: Promise<T>; readers: number } | undefined
  let refreshedAt = 0
  let invalidation = 0

  const refresh = () => {
    if (pending && !pending.controller.signal.aborted) return pending
    const generation = invalidation
    const controller = new AbortController()
    const result = input
      .scan(controller.signal)
      .then((next) => {
        controller.signal.throwIfAborted()
        value = next
        refreshedAt = now()
        if (invalidation === generation) invalidation = 0
        return next
      })
      .finally(() => {
        if (pending?.controller === controller) pending = undefined
      })
    pending = { controller, result, readers: 0 }
    return pending
  }

  const read = async (signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (value !== undefined) {
      if (invalidation || now() - refreshedAt >= input.maxAgeMs)
        void refresh().result.catch(input.onError ?? (() => {}))
      return value
    }

    const job = refresh()
    job.readers++
    if (!signal) return job.result.finally(() => job.readers--)
    const aborted = Promise.withResolvers<never>()
    const abort = () => aborted.reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      return await Promise.race([job.result, aborted.promise])
    } finally {
      signal.removeEventListener("abort", abort)
      if (--job.readers === 0 && signal.aborted) job.controller.abort(signal.reason)
    }
  }

  return {
    read,
    prime: () => void refresh().result.catch(input.onError ?? (() => {})),
    invalidate: () => {
      invalidation++
    },
  }
}
