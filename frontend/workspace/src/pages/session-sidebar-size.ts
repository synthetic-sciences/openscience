import { storageKey } from "@/config/base-path"

export const SIDEBAR_WIDTH = { min: 208, max: 320, initial: 232, collapsed: 56 } as const

export function clampSidebarWidth(value: number) {
  return Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(value)))
}

function sidebarKey(scope: string) {
  return storageKey("openscience-session-sidebar-v2:" + encodeURIComponent(scope))
}

export function readSidebar(scope: string, storage?: Pick<Storage, "getItem">) {
  const fallback = { width: SIDEBAR_WIDTH.initial, collapsed: false }
  try {
    const store = storage ?? localStorage
    const saved = store.getItem(sidebarKey(scope))
    if (saved === null) {
      const width = Number.parseFloat(store.getItem("openscience-session-sidebar-width-v1") ?? "")
      return {
        width: Number.isFinite(width) ? clampSidebarWidth(width) : SIDEBAR_WIDTH.initial,
        collapsed: store.getItem("openscience-session-sidebar-v1") === "collapsed",
      }
    }
    const data: unknown = JSON.parse(saved)
    if (!data || typeof data !== "object") return fallback
    return {
      width:
        "width" in data && typeof data.width === "number" && Number.isFinite(data.width)
          ? clampSidebarWidth(data.width)
          : SIDEBAR_WIDTH.initial,
      collapsed: "collapsed" in data && data.collapsed === true,
    }
  } catch {
    return fallback
  }
}

export function saveSidebar(
  scope: string,
  value: { width: number; collapsed: boolean },
  storage?: Pick<Storage, "setItem">,
) {
  try {
    const store = storage ?? localStorage
    store.setItem(
      sidebarKey(scope),
      JSON.stringify({ width: clampSidebarWidth(value.width), collapsed: value.collapsed }),
    )
  } catch {}
}
