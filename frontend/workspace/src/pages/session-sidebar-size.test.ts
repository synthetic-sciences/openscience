import { expect, test } from "bun:test"
import { SIDEBAR_WIDTH, clampSidebarWidth, readSidebar, saveSidebar } from "./session-sidebar-size"

test("session sidebar width stays within a readable desktop range", () => {
  expect(SIDEBAR_WIDTH.collapsed).toBe(56)
  expect(clampSidebarWidth(120)).toBe(SIDEBAR_WIDTH.min)
  expect(clampSidebarWidth(257.6)).toBe(258)
  expect(clampSidebarWidth(640)).toBe(SIDEBAR_WIDTH.max)
})

test("project rails inherit the old sidebar layout until resized or collapsed independently", () => {
  const values = new Map([
    ["openscience-session-sidebar-v1", "collapsed"],
    ["openscience-session-sidebar-width-v1", "251"],
  ])
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  }
  expect(readSidebar("a", storage)).toEqual({ width: 251, collapsed: true })
  saveSidebar("a", { width: 272, collapsed: false }, storage)
  expect(readSidebar("b", storage)).toEqual({ width: 251, collapsed: true })
  saveSidebar("b", { width: 543, collapsed: true }, storage)
  expect(readSidebar("a", storage)).toEqual({ width: 272, collapsed: false })
  expect(readSidebar("b", storage)).toEqual({ width: 320, collapsed: true })
})

test("corrupt or blocked storage leaves the sidebar usable", () => {
  for (const storage of [
    { getItem: () => "not JSON" },
    {
      getItem: () => {
        throw new Error("blocked")
      },
    },
  ]) {
    expect(readSidebar("scope", storage)).toEqual({ width: SIDEBAR_WIDTH.initial, collapsed: false })
  }
})
