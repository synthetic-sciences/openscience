import { Instance } from "@/project/instance"
import { Storage } from "@/storage/storage"

/** The key providers use to route and cache a conversation. A session uses
 * its own id; a fork keeps the key of the conversation it copied, so its
 * first request is served from the cache the original wrote. This module
 * imports neither the session module nor the model call, so both of those
 * and provider plugins can use it. */
export namespace SessionCacheKey {
  /** The stored session record, at the path the session module writes. */
  export function record(sessionID: string) {
    return ["session", Instance.project.id, sessionID]
  }

  export function of(session: { id: string; cacheKey?: string }) {
    return session.cacheKey || session.id
  }

  /** The key for a session; its own id when the record or key is missing. */
  export async function read(sessionID: string) {
    const info = await Storage.read<{ cacheKey?: unknown }>(record(sessionID)).catch(() => undefined)
    return of({ id: sessionID, cacheKey: typeof info?.cacheKey === "string" ? info.cacheKey : undefined })
  }
}
