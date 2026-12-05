// Pages the person opened themselves in a conversation's website tabs count
// as approved for that conversation's agent: reading, extracting, capturing
// and acting on them do not ask. Only https origins, without credentials;
// forms, downloads, uploads and insecure http still ask as before. Kept for
// the conversation's life in this app run; the sidecar also records each one
// in the conversation's approvals when a command reports it.

/**
 * @param {{ personNavigation: (contents: any, sessionID: string) => boolean }} options
 */
export function createPersonSites({ personNavigation }) {
  /** sessionID -> https origins the person opened in its tabs, in order. */
  const sites = new Map()

  function originOf(url) {
    const parsed = URL.parse(String(url ?? ""))
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) return
    return parsed.origin
  }

  /** A main-frame load committed in one of the conversation's tabs. */
  function committed(sessionID, contents, url) {
    if (typeof sessionID !== "string" || !personNavigation(contents, sessionID)) return
    const origin = originOf(url)
    if (!origin) return
    let set = sites.get(sessionID)
    if (!set) sites.set(sessionID, (set = new Set()))
    set.add(origin)
  }

  /** The origins the person opened in the conversation's tabs. */
  function of(sessionID) {
    return [...(sites.get(sessionID) ?? [])]
  }

  /** A command's site lists with the person's origins added (the same lists when there are none). */
  function merge(sessionID, lists) {
    const own = of(sessionID)
    if (!lists || !Array.isArray(lists.origins) || own.length === 0) return lists
    const origins = [...lists.origins]
    for (const origin of own) if (!origins.includes(origin)) origins.push(origin)
    return { ...lists, origins }
  }

  function forget(sessionID) {
    sites.delete(sessionID)
  }

  return { committed, of, merge, forget }
}
