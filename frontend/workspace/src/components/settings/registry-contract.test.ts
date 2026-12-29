import { describe, expect, test } from "bun:test"
import { SETTINGS_PANELS, SETTINGS_PANEL_IDS, SETTINGS_SECTIONS } from "./registry"

const root = new URL("./", import.meta.url)
const modules: Record<(typeof SETTINGS_PANEL_IDS)[number], string> = {
  general: "General",
  workspaces: "Workspaces",
  ace: "Ace",
  usage: "Usage",
  models: "Models",
  "local-models": "LocalModels",
  subagents: "SubagentsPanel",
  skills: "Skills",
  "scientific-tools": "ScientificTools",
  connectors: "Connectors",
  compute: "Compute",
  network: "Network",
  browser: "Browser",
  permissions: "Permissions",
  sandbox: "Sandbox",
  credentials: "Credentials",
  storage: "Storage",
}

describe("settings registry source contract", () => {
  test("enumerates every reachable panel once and in rail order", () => {
    expect(SETTINGS_PANELS.map((panel) => panel.id)).toEqual([...SETTINGS_PANEL_IDS])
    expect(new Set(SETTINGS_PANELS.map((panel) => panel.id)).size).toBe(SETTINGS_PANEL_IDS.length)

    for (const section of SETTINGS_SECTIONS) {
      expect(
        SETTINGS_PANELS.some((panel) => panel.section === section.id),
        section.id,
      ).toBe(true)
    }
  })

  test("keeps every destination visible in the grouped rail", () => {
    expect(SETTINGS_PANELS.map((panel) => panel.title)).toEqual([
      "General",
      "Workspaces",
      "Ace",
      "Usage",
      "Models",
      "Local models",
      "Skills",
      "Tools",
      "Connectors",
      "Credentials",
      "Compute",
      "Permissions",
      "Network",
      "Browser",
      "Sandbox",
      "Subagents",
      "Storage",
    ])
    expect(SETTINGS_SECTIONS.map((section) => section.label)).toEqual(["Account", "Models", "Research", "System"])
    expect(SETTINGS_PANELS.every((panel) => "parent" in panel === false)).toBe(true)
  })

  test("keeps every panel inside the shared settings frame", async () => {
    for (const id of SETTINGS_PANEL_IDS) {
      const source = await Bun.file(new URL(`${modules[id]}.tsx`, root)).text()
      if (id === "skills") {
        expect(source, id).toContain("<SkillsFrame>")
        continue
      }
      expect(source, id).toContain("<PanelScroll>")
      expect(source, id).toContain("<PanelHeader")
      expect(source, id).toContain("<PanelBody>")
    }
  })

  test("keeps nested model, ace and general surfaces in the audited source set", async () => {
    const models = await Bun.file(new URL("Models.tsx", root)).text()
    const ace = await Bun.file(new URL("Ace.tsx", root)).text()
    const general = await Bun.file(new URL("General.tsx", root)).text()
    const permissions = await Bun.file(new URL("Permissions.tsx", root)).text()

    // Money and identity live on Ace; Models keeps connections and preferences.
    expect(ace).toContain("<ManagedInference")
    expect(ace).toContain('title="Account"')
    expect(ace).toContain('"/account/login-browser"')
    expect(models).not.toContain("ManagedInference")
    expect(models).toContain("<CodexConnection")
    expect(models).toContain("<ProviderKeys")
    expect(general).toContain("<AppearanceSections")
    expect(general).not.toContain("<Subagents")
    expect(general).not.toContain('"/account/login-browser"')
    // Trace sharing is a consent control, so it sits with the permissions.
    expect(permissions).toContain("<UsageLogging")
    expect(general).not.toContain("<UsageLogging")
    expect(general).not.toContain('title="Navigation"')
    expect(general).not.toContain('title="Gateway"')
    expect(general).not.toContain('title="Trace"')
    expect(general).not.toContain("atlas_enabled")
    expect(general).not.toContain("show_trace")
  })

  test("the registry contract includes the browser panel after network", () => {
    const ids = SETTINGS_PANELS.map((panel) => panel.id)
    expect(ids.indexOf("browser")).toBe(ids.indexOf("network") + 1)
    const panel = SETTINGS_PANELS.find((p) => p.id === "browser")!
    expect(panel.section).toBe(SETTINGS_PANELS.find((p) => p.id === "network")!.section)
    expect(panel.title).toBe("Browser")
    expect(SETTINGS_PANELS.filter((p) => p.icon === panel.icon)).toHaveLength(1)
  })

  test("keeps specialist and memory implementations unavailable from the settings surface", () => {
    expect(SETTINGS_PANEL_IDS).not.toContain("specialists" as never)
    expect(SETTINGS_PANEL_IDS).not.toContain("memory" as never)
    expect(SETTINGS_PANELS.map((panel) => panel.title)).not.toContain("Specialists")
    expect(SETTINGS_PANELS.map((panel) => panel.title)).not.toContain("Memory")
  })

  test("keeps research controls in the composer instead of duplicating a settings destination", () => {
    expect(SETTINGS_PANEL_IDS).not.toContain("research-tools" as never)
    expect(SETTINGS_PANELS.map((panel) => panel.title)).not.toContain("Research tools")
  })
})
