import { expect, test } from "bun:test"
import { findSettings } from "./finder"
import { findPanel, type SettingsPanelId } from "./registry"

const locate = (query: string) => findSettings(query, (id: SettingsPanelId) => findPanel(id).title)
test("intent searches resolve to the control and its owner", () => {
  expect(locate("worker model")[0]).toMatchObject({ id: "general", anchor: "subagent-defaults" })
  expect(locate("wallet")[0]).toMatchObject({ id: "ace", anchor: "funding-workspace" })
  expect(locate("Parallel key")[0]).toMatchObject({ id: "credentials", anchor: "parallel-credential" })
  expect(locate("Firecrawl key")[0]).toMatchObject({ id: "credentials", anchor: "firecrawl-credential" })
  expect(locate("web search")[0]).toMatchObject({ id: "models", anchor: "research-search" })
  expect(locate("TRACE   sharing")[0]).toMatchObject({ id: "permissions", anchor: "trace-sharing" })
  expect(locate("working folder")[0]).toMatchObject({ id: "workspaces", anchor: "project-folders" })
  expect(locate("GPU")[0]).toMatchObject({ id: "compute", anchor: "compute-gpu" })
  expect(locate("no such setting")).toEqual([])
  expect(locate("  ")).toEqual([])
})
