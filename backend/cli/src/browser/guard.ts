import { Network } from "@/settings/network"

// What one conversation's browsing has made true for its other tools: the
// hosts refused in it (web fetch refuses them too) and whether the agent has
// read a page on a site where the person is signed in (web fetch then asks
// before reaching an unlisted host). A conversation is the root session:
// workers started with `task` share their lead's state, so every call takes
// any session ID and resolves the root itself. In memory; cleared when the
// root session is deleted.
export namespace BrowserGuard {
  const REFRAIN =
    "Do not try to reach the same result another way (not via web fetch, the terminal, another tab or another tool); explain what you couldn't do and ask."

  /** The refusal text returned to the agent, verbatim. */
  export const Refusal = {
    denied: `The person refused this. ${REFRAIN}`,
    blocked: `This site is blocked; the person can undo that in Customize → Browser. ${REFRAIN}`,
    unanswered: `Nobody answered in time, so this was refused (not answered). ${REFRAIN}`,
    control: `The person has control of the browser. ${REFRAIN} Carry on with other work; you will be told when they hand it back.`,
    password: "Typing into a password field is refused. Use the handover action so the person signs in.",
    handover:
      "Not signed in yet: the person did not hand the browser back within 10 minutes. Carry on without this site.",
    google: "Google refused the sign-in in this browser; try signing in with email or through your institution.",
  } as const

  type Entry = { refused: Set<string>; signedIn: boolean }
  const sessions = new Map<string, Entry>()
  // A session's parent never changes, so a resolved root is kept.
  const roots = new Map<string, string>()

  /** The conversation a session belongs to: its top-level ancestor. A session
   * that cannot be read (unknown ID, no project) is its own root. */
  export async function root(sessionID: string): Promise<string> {
    const known = roots.get(sessionID)
    if (known) return known
    // Imported on use: the session module reaches the harness units that import this one.
    const { Session } = await import("@/session")
    const info = await Session.get(sessionID).catch(() => undefined)
    if (!info) return sessionID
    const result = info.parentID ? await root(info.parentID) : sessionID
    roots.set(sessionID, result)
    return result
  }

  async function entry(sessionID: string): Promise<Entry> {
    const id = await root(sessionID)
    const existing = sessions.get(id)
    if (existing) return existing
    const created: Entry = { refused: new Set(), signedIn: false }
    sessions.set(id, created)
    return created
  }

  async function lookup(sessionID: string) {
    return sessions.get(await root(sessionID))
  }

  function canonical(host: string) {
    try {
      return Network.canonicalDomain(host)
    } catch {
      const name = host.toLowerCase()
      return name.endsWith(".") ? name.slice(0, -1) : name
    }
  }

  export async function refuse(sessionID: string, host: string) {
    ;(await entry(sessionID)).refused.add(canonical(host))
  }

  export async function refused(sessionID: string, host: string): Promise<boolean> {
    return (await lookup(sessionID))?.refused.has(canonical(host)) ?? false
  }

  export async function markSignedInRead(sessionID: string) {
    ;(await entry(sessionID)).signedIn = true
  }

  export async function signedInRead(sessionID: string): Promise<boolean> {
    return (await lookup(sessionID))?.signedIn ?? false
  }

  /** Forget a deleted session. Only a root holds state; a deleted worker
   * leaves its conversation's guard in place. */
  export function clear(sessionID: string) {
    sessions.delete(sessionID)
    for (const [id, owner] of roots) if (id === sessionID || owner === sessionID) roots.delete(id)
  }
}
