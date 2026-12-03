// What one conversation's browsing has made true for its other tools: the
// hosts refused in it (web fetch refuses them too) and whether the agent has
// read a page on a site where the person is signed in (web fetch then asks
// before reaching an unlisted host). In memory, per session; cleared when
// the session is deleted.
export namespace BrowserGuard {
  const REFRAIN =
    "Do not try to reach the same result another way (not via web fetch, the terminal, another tab or another tool); explain what you couldn't do and ask."

  /** The refusal text returned to the agent, verbatim. */
  export const Refusal = {
    denied: `The person refused this. ${REFRAIN}`,
    blocked: `This site is blocked; the person can undo that in Settings > Browser. ${REFRAIN}`,
    unanswered: `Nobody answered in time, so this was refused (not answered). ${REFRAIN}`,
    control: `The person has control of the browser. ${REFRAIN} Carry on with other work; you will be told when they hand it back.`,
    password: "Typing into a password field is refused. Use the handover action so the person signs in.",
    handover:
      "Not signed in yet: the person did not hand the browser back within 10 minutes. Carry on without this site.",
    google: "Google refused the sign-in in this browser; try signing in with email or through your institution.",
  } as const

  type Entry = { refused: Set<string>; signedIn: boolean }
  const sessions = new Map<string, Entry>()

  function entry(sessionID: string): Entry {
    const existing = sessions.get(sessionID)
    if (existing) return existing
    const created: Entry = { refused: new Set(), signedIn: false }
    sessions.set(sessionID, created)
    return created
  }

  function canonical(host: string) {
    const name = host.toLowerCase()
    return name.endsWith(".") ? name.slice(0, -1) : name
  }

  export function refuse(sessionID: string, host: string) {
    entry(sessionID).refused.add(canonical(host))
  }

  export function refused(sessionID: string, host: string): boolean {
    return sessions.get(sessionID)?.refused.has(canonical(host)) ?? false
  }

  export function markSignedInRead(sessionID: string) {
    entry(sessionID).signedIn = true
  }

  export function signedInRead(sessionID: string): boolean {
    return sessions.get(sessionID)?.signedIn ?? false
  }

  export function clear(sessionID: string) {
    sessions.delete(sessionID)
  }
}
