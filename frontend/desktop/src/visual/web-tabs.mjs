// Pure limits for website tabs: at most MAX_WEB_TABS per conversation (a new
// one closes the least recently used tab not on screen, else the least
// recently used one, never the opener of a pop-up), and a tab idle off
// screen for WEB_IDLE_MS unloads (it keeps its place in the list and reloads
// when shown or driven). Each conversation gets its own page policy
// (policy.mjs), so one conversation's tabs never count against another's.
// No "electron" import: the module is tested from bun.
import { createPagePolicy } from "./policy.mjs"

export const MAX_WEB_TABS = 6
export const WEB_IDLE_MS = 15 * 60_000

// Stands for the tab about to be opened while admit() asks the page policy
// what goes: it is on screen, so it is never the one named.
const NEW_TAB = Symbol("new tab")

/**
 * @param {{ now?: () => number, max?: number, idleMs?: number }} [options]
 */
export function createTabPolicy({ now = Date.now, max = MAX_WEB_TABS, idleMs = WEB_IDLE_MS } = {}) {
  // sessionID -> { policy, tabs: Map<tabId, onScreen> in recency order,
  // unloaded: Set<tabId> (reported by unloads(), not used since) }
  const conversations = new Map()

  function conversation(sessionID) {
    let entry = conversations.get(sessionID)
    if (!entry) {
      entry = { policy: createPagePolicy({ now, idleMs, max }), tabs: new Map(), unloaded: new Set() }
      conversations.set(sessionID, entry)
    }
    return entry
  }

  function touch(sessionID, tabId, { onScreen }) {
    const entry = conversation(sessionID)
    entry.tabs.delete(tabId)
    entry.tabs.set(tabId, onScreen)
    entry.unloaded.delete(tabId)
    entry.policy.touch(tabId, { onScreen })
  }

  return {
    /**
     * Before a new tab: which tab must close to make room. `keep` (the opener
     * of a pop-up) counts as used now and is never named; when no other tab
     * can go, the new tab is refused.
     * @param {string} sessionID
     * @param {string} [keep]
     * @returns {{ evict?: string, refuse?: true }}
     */
    admit(sessionID, keep) {
      const entry = conversations.get(sessionID)
      if (keep !== undefined && entry?.tabs.has(keep)) touch(sessionID, keep, { onScreen: entry.tabs.get(keep) })
      if (!entry || entry.tabs.size < max) return {}
      // With the new tab counted, the policy names idle tabs first, then the
      // least recently used beyond `max`, all off screen and in recency order:
      // either way its first name is the least recently used tab not on screen.
      // `keep`, the new tab and tabs on screen are held on screen meanwhile.
      const onScreen = entry.tabs.get(keep)
      if (keep !== undefined) entry.policy.touch(keep, { onScreen: true })
      entry.policy.touch(NEW_TAB, { onScreen: true })
      let [evict] = entry.policy.evictions()
      entry.policy.forget(NEW_TAB)
      if (keep !== undefined && entry.tabs.has(keep)) entry.policy.touch(keep, { onScreen })
      // Six is a hard limit: with every other tab on screen, the least recently used goes.
      if (evict === undefined) evict = [...entry.tabs.keys()].find((tabId) => tabId !== keep)
      return evict === undefined ? { refuse: true } : { evict }
    },

    touch,

    remove(sessionID, tabId) {
      const entry = conversations.get(sessionID)
      if (!entry) return
      entry.tabs.delete(tabId)
      entry.unloaded.delete(tabId)
      entry.policy.forget(tabId)
      if (entry.tabs.size === 0) conversations.delete(sessionID)
    },

    /** Tabs idle off screen for `idleMs`, each named once until it is used again. */
    unloads() {
      const out = []
      for (const [sessionID, entry] of conversations) {
        for (const tabId of entry.policy.evictions()) {
          if (entry.unloaded.has(tabId)) continue
          entry.unloaded.add(tabId)
          out.push({ sessionID, tabId })
        }
      }
      return out
    },
  }
}
