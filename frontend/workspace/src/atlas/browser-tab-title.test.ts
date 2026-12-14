import { expect, test } from "bun:test"
import { browserTabTitle } from "./browser-tab-title"
import type { VisualState, WebTab } from "./visual/bridge"

function state(tab: Partial<WebTab> = {}): VisualState {
  return {
    sessionID: "session",
    control: "person",
    shownElsewhere: false,
    persistent: false,
    tabs: [],
    view: "web",
    web: {
      active: "w1",
      tabs: [
        {
          id: "w1",
          title: "A public paper",
          url: "https://journal.example/article",
          signedIn: false,
          loaded: true,
          saveable: true,
          canGoBack: false,
          canGoForward: false,
          ...tab,
        },
      ],
    },
  }
}

test("only the active public website can name the outer Browser tab", () => {
  const current = state()
  current.web.tabs.push({ ...current.web.tabs[0], id: "w2", title: "Other paper" })
  expect(browserTabTitle(current)).toBe("A public paper")
  current.web.active = "w2"
  expect(browserTabTitle(current)).toBe("Other paper")
  current.web.active = "missing"
  expect(browserTabTitle(current)).toBeUndefined()
  for (const tab of [
    { loading: true },
    { loaded: false },
    { loadError: "Failed" },
    { signedIn: true },
    { saveable: false },
    { saveable: undefined },
    { url: "about:blank" },
    { url: "https://paper.example/?code=value" },
    { title: "https://paper.example/private" },
  ]) {
    expect(browserTabTitle(state(tab))).toBeUndefined()
  }
  expect(browserTabTitle({ ...state(), shownElsewhere: true })).toBeUndefined()
  expect(browserTabTitle({ ...state(), view: "visual" })).toBeUndefined()
  const guarded = state()
  guarded.web.library = { projectID: "first", bookmarks: [], tabs: [], tabsLocked: false, projectLocked: false }
  expect(browserTabTitle(guarded, "other")).toBeUndefined()
  guarded.web.handover = true
  expect(browserTabTitle(guarded, "first")).toBeUndefined()
})

test("the title stays a short single line, without bidi controls or pasted addresses", () => {
  expect(browserTabTitle(state({ title: "  Review\n\u202E notes" }))).toBe("Review notes")
  expect(browserTabTitle(state({ title: "Metadata: an overview" }))).toBe("Metadata: an overview")
  const title = browserTabTitle(state({ title: "🌐".repeat(200) }))
  expect(title).toBe("🌐".repeat(139) + "…")
})
