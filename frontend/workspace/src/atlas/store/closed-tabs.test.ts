import { test, expect } from "bun:test"
import { createClosedTabs } from "./closed-tabs"

test("reopen crosses tab strips in closing order and skips open or unavailable targets", () => {
  const tabs = createClosedTabs()
  const owner = { url: "local", scope: "project-a" }
  tabs.remember(owner, { kind: "session", id: "a", index: 0 })
  tabs.remember(owner, { kind: "view", id: "view:files", context: "files", index: 0 })
  tabs.remember(owner, { kind: "session", id: "b", index: 1 })
  tabs.remember({ ...owner, url: "elsewhere" }, { kind: "session", id: "c", index: 1 })
  tabs.remember({ ...owner, scope: "project-b" }, { kind: "session", id: "d", index: 1 })
  expect(tabs.next(owner, () => true)?.id).toBe("b")
  const files = tabs.next(owner, (tab) => tab.id !== "b")!
  expect(files.id).toBe("view:files")
  tabs.forget(files)
  expect(tabs.next(owner, (tab) => tab.id !== "b")?.id).toBe("a")
  expect(tabs.next({ ...owner, url: "elsewhere" }, () => true)?.id).toBe("c")
})

test("the history is bounded and keeps only the latest position of a closed tab", () => {
  const tabs = createClosedTabs()
  const owner = { url: "local", scope: "p" }
  for (let index = 0; index <= 20; index++) tabs.remember(owner, { kind: "session", id: String(index), index })
  expect(tabs.next(owner, (tab) => tab.id === "0")).toBeUndefined()
  tabs.remember(owner, { kind: "session", id: "7", index: 0 })
  const latest = tabs.next(owner, () => true)!
  expect(latest).toEqual({ kind: "session", id: "7", index: 0 })
  tabs.forget(latest)
  expect(tabs.next(owner, (tab) => tab.id === "7")).toBeUndefined()
})
