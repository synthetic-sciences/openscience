import type { VisualState } from "./visual/bridge"

// Use the shell's public-page classification. It covers signed-in sibling
// hosts and login paths as well as pages whose address must stay private.
export function browserTabTitle(state: VisualState, projectID?: string) {
  if (state.view !== "web" || state.shownElsewhere || state.web.handover || state.web.waiting) return
  const project = state.web.library?.projectID
  if (project && project !== projectID) return
  const tab = state.web.tabs.find((item) => item.id === state.web.active)
  if (!tab?.loaded || !tab.saveable || tab.signedIn || tab.loading || tab.loadError) return
  if (!/^https:\/\//i.test(tab.url) || /[?#@]/.test(tab.url)) return
  // Some pages put the entire URL in document.title. Never copy an address
  // or directional override into workspace chrome.
  const title = tab.title
    .slice(0, 1024)
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
  if (!title || /\b(?:https?|file|data):/i.test(title)) return
  const characters = Array.from(title)
  return characters.length > 140 ? characters.slice(0, 139).join("") + "…" : title
}
