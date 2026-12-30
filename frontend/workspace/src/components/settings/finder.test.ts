import { expect, test } from "bun:test"
import { findSettings } from "./finder"
import { findPanel, type SettingsPanelId } from "./registry"

const locate = (query: string) => findSettings(query, (id: SettingsPanelId) => findPanel(id).title)
test("intent searches resolve to the control and its owner", () => {
  expect(locate("worker model")[0]).toMatchObject({ id: "subagents", anchor: "subagent-defaults" })
  expect(locate("bounded runs")[0]).toMatchObject({ id: "subagents", anchor: "subagent-limits" })
  expect(locate("messages between agents")[0]).toMatchObject({ id: "subagents", anchor: "agent-messages" })
  expect(locate("wallet")[0]).toMatchObject({ id: "ace", anchor: "funding-workspace" })
  expect(locate("NVIDIA key")[0]).toMatchObject({ id: "credentials", anchor: "nvidia-credential" })
  expect(locate("Exa key")[0]).toMatchObject({ id: "credentials", anchor: "exa-credential" })
  expect(locate("Firecrawl key")[0]).toMatchObject({ id: "credentials", anchor: "firecrawl-credential" })
  expect(locate("web search")[0]).toMatchObject({ id: "models", anchor: "research-search", label: "Web search" })
  expect(findSettings("网页搜索", (id) => id, "网页搜索")[0]).toMatchObject({
    anchor: "research-search",
    label: "网页搜索",
  })
  expect(locate("TRACE   sharing")[0]).toMatchObject({ id: "permissions", anchor: "trace-sharing" })
  expect(locate("working folder")[0]).toMatchObject({ id: "workspaces", anchor: "project-folders" })
  expect(locate("GPU")[0]).toMatchObject({ id: "compute", anchor: "compute-gpu" })
  expect(locate("no such setting")).toEqual([])
  expect(locate("  ")).toEqual([])
})

test("appearance, audio and release queries locate the corresponding General sections", () => {
  expect(locate("dark mode")[0]).toMatchObject({ id: "general", anchor: "appearance" })
  expect(locate("language")[0]).toMatchObject({ id: "general", anchor: "appearance" })
  expect(locate("Response ready")[0]?.anchor).toBe("notifications")
  expect(locate("Show names in alerts")[0]?.anchor).toBe("notifications")
  expect(locate("Approvals and questions")[0]?.anchor).toBe("notifications")
  expect(locate("Permission requests")[0]?.anchor).toBe("sounds")
  expect(locate("Subagents")[0]?.id).toBe("subagents")
  expect(locate("Cloud sandboxes")[0]).toMatchObject({ id: "compute", anchor: "compute-sandboxes" })
  expect(locate("lock screen")[0]).toMatchObject({ id: "general", anchor: "notifications" })
  expect(locate("notifications")[0]).toMatchObject({ id: "general", anchor: "notifications" })
  expect(locate("volume")[0]).toMatchObject({ id: "general", anchor: "sounds" })
  expect(locate("release notes")[0]).toMatchObject({ id: "general", anchor: "updates" })
})

test("terms used in the workspace find their settings panels", () => {
  expect(locate("MCP")[0]?.id).toBe("connectors")
  expect(locate("spending")[0]?.id).toBe("usage")
  expect(locate("data directory")[0]?.id).toBe("storage")
  expect(locate("research sites")[0]?.id).toBe("browser")
  expect(locate("browser profile")[0]?.id).toBe("browser")
})

test("profile queries distinguish ChatGPT sign-in and Anthropic keys from other provider keys", () => {
  expect(locate("ChatGPT")[0]).toMatchObject({ id: "models", anchor: "chatgpt-accounts" })
  expect(locate("Codex sign in")[0]).toMatchObject({ id: "models", anchor: "chatgpt-accounts" })
  expect(locate("Claude key")[0]).toMatchObject({ id: "models", anchor: "anthropic-keys" })
  expect(locate("Anthropic endpoint")[0]).toMatchObject({ id: "models", anchor: "anthropic-keys" })
  expect(locate("API keys")[0]).toMatchObject({ id: "models", anchor: "provider-api-keys" })
})

test("exact section names rank above matching nested controls", () => {
  expect(locate(" Compute ")[0]).toMatchObject({ id: "compute", label: "Compute" })
  expect(locate("Compute runtimes")[0]?.anchor).toBe("compute-runtimes")
})
