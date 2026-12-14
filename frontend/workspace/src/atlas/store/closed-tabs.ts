import { createSignal } from "solid-js"
import type { WorkTab } from "./ui"

type ClosedTab = { index: number } & (WorkTab | { kind: "session"; id: string })
type Scope = { url: string; scope: string }

// Only the target and its position live in window memory. Never restore a
// discarded editor buffer, submit a message or rerun a finished command.
export function createClosedTabs() {
  const [entries, set] = createSignal<Array<{ url: string; scope: string; tab: ClosedTab }>>([])
  const matches = (owner: Scope, entry: Scope) => owner.url === entry.url && owner.scope === entry.scope
  return {
    remember(owner: Scope, tab: ClosedTab) {
      if (tab.index < 0) return
      set((items) =>
        [
          { url: owner.url, scope: owner.scope, tab },
          ...items.filter((item) => !matches(owner, item) || item.tab.kind !== tab.kind || item.tab.id !== tab.id),
        ].slice(0, 20),
      )
    },
    next(owner: Scope, eligible: (tab: ClosedTab) => boolean) {
      return entries().find((item) => matches(owner, item) && eligible(item.tab))?.tab
    },
    forget(tab: ClosedTab) {
      set((items) => items.filter((item) => item.tab !== tab))
    },
  }
}

export const closedTabs = createClosedTabs()
