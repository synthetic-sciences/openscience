import { lazy, type Component } from "solid-js"
import type { IconProps } from "@synsci/ui/icon"

// ── Panel contract ──────────────────────────────────────────────────────────
//
// Every settings panel is a lazily-loaded SolidJS component keyed by a stable
// `id`. The shell preloads the default panel before the dialog opens, warms
// likely destinations during idle or navigation intent, and retains panels
// after their first visit. Panel authors own exactly one file —
// `components/settings/<Panel>.tsx`
// — and `export default` a `Component`. The shell (dialog-settings.tsx) renders
// the header (back/forward + title + expand/close) and the left rail from this
// registry; the panel component only renders its own scrollable body.
//
// To add real behaviour a panel either:
//   • calls an existing local-server endpoint via the SDK (`useSDK().client.*`
//     or `useGlobalSDK().client.*`), or
//   • ships a NEW minimal backend route at
//     `backend/cli/src/server/routes/settings/<name>.ts` (export a Hono route;
//     mount it in `backend/cli/src/server/server.ts`) that persists to a JSON
//     config store — so the control does something real.
//
// HARD RULE: no dead buttons. A panel either wires to a real backend or omits
// the control. Placeholder panels below ship with zero interactive controls.

export type SettingsSection = "inference" | "capabilities" | "runtime" | "app"

// Source contract for every reachable Settings destination. Keep this list in
// rail order; the registry contract test verifies that no panel can be added,
// removed, or left without the shared layout audit silently.
export const SETTINGS_PANEL_IDS = [
  "general",
  "workspaces",
  "ace",
  "usage",
  "models",
  "local-models",
  "subagents",
  "skills",
  "scientific-tools",
  "connectors",
  "credentials",
  "compute",
  "permissions",
  "network",
  "browser",
  "sandbox",
  "storage",
] as const

export type SettingsPanelId = (typeof SETTINGS_PANEL_IDS)[number]

export interface SettingsPanel {
  /** Stable key used for routing/history. */
  id: SettingsPanelId
  /** Title shown in the shell header + rail label. */
  title: string
  /** Icon name from `@synsci/ui/icon`. */
  icon: IconProps["name"]
  /** Which rail group the row lives under. */
  section: SettingsSection
  /** Lazily-loaded panel body (default export of the file). */
  component: Component & { preload?: () => Promise<unknown> }
}

// Order here is the render order in the rail (top→bottom within each group).
// The rail renders groups as spacing, not labels; the labels name the groups
// for assistive technology.
export const SETTINGS_PANELS: SettingsPanel[] = [
  // ── Account ──
  {
    id: "general",
    title: "General",
    icon: "sliders",
    section: "app",
    component: lazy(() => import("./General")),
  },
  {
    id: "workspaces",
    title: "Workspaces",
    icon: "folder",
    section: "app",
    component: lazy(() => import("./Workspaces")),
  },
  {
    id: "ace",
    title: "Ace",
    icon: "sparkles",
    section: "app",
    component: lazy(() => import("./Ace")),
  },
  {
    id: "usage",
    title: "Usage",
    icon: "activity",
    section: "app",
    component: lazy(() => import("./Usage")),
  },
  // ── Inference ──
  {
    id: "models",
    title: "Models",
    icon: "models",
    section: "inference",
    component: lazy(() => import("./Models")),
  },
  {
    id: "local-models",
    title: "Local models",
    icon: "hard-drive",
    section: "inference",
    component: lazy(() => import("./LocalModels")),
  },
  {
    id: "subagents",
    title: "Subagents",
    icon: "network",
    section: "inference",
    component: lazy(() => import("./SubagentsPanel")),
  },
  // ── Capabilities ──
  {
    id: "skills",
    title: "Skills",
    icon: "book-open",
    section: "capabilities",
    component: lazy(() => import("./Skills")),
  },
  {
    id: "scientific-tools",
    title: "Tools",
    icon: "flask",
    section: "capabilities",
    component: lazy(() => import("./ScientificTools")),
  },
  {
    id: "connectors",
    title: "Connectors",
    icon: "mcp",
    section: "capabilities",
    component: lazy(() => import("./Connectors")),
  },
  {
    id: "credentials",
    title: "Credentials",
    icon: "providers",
    section: "capabilities",
    component: lazy(() => import("./Credentials")),
  },
  // ── Runtime ──
  {
    id: "compute",
    title: "Compute",
    icon: "server",
    section: "runtime",
    component: lazy(() => import("./Compute")),
  },
  {
    id: "permissions",
    title: "Permissions",
    icon: "shield",
    section: "runtime",
    component: lazy(() => import("./Permissions")),
  },
  {
    id: "network",
    title: "Network",
    icon: "globe",
    section: "runtime",
    component: lazy(() => import("./Network")),
  },
  {
    id: "browser",
    title: "Browser",
    icon: "window-cursor",
    section: "runtime",
    component: lazy(() => import("./Browser")),
  },
  {
    id: "sandbox",
    title: "Sandbox",
    icon: "terminal-square",
    section: "runtime",
    component: lazy(() => import("./Sandbox")),
  },
  { id: "storage", title: "Storage", icon: "database", section: "runtime", component: lazy(() => import("./Storage")) },
]

export const SETTINGS_SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "app", label: "Account" },
  { id: "inference", label: "Models" },
  { id: "capabilities", label: "Research" },
  { id: "runtime", label: "System" },
]

export function findPanel(id: SettingsPanelId): SettingsPanel {
  return SETTINGS_PANELS.find((p) => p.id === id) ?? SETTINGS_PANELS[0]
}

export async function preloadPanel(id: SettingsPanelId): Promise<void> {
  await findPanel(id).component.preload?.()
}

export const DEFAULT_PANEL: SettingsPanelId = "general"
