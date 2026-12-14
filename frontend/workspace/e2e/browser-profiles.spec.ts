import { expect, test } from "./fixtures"
import type { BrowserProfile, VisualBridge, VisualState } from "../src/atlas/visual/bridge"

test("the profile shortcut opens Browser settings and a pending change leaves the current pane intact", async ({
  page,
  openSession,
}) => {
  await page.setViewportSize({ width: 965, height: 670 })
  await page.addInitScript(() => {
    const profile: BrowserProfile = { active: "work", next: "work", persistent: true, backend: "native" }
    const listeners = new Set<(state: VisualState) => void>()
    const visual: VisualBridge = {
      websitesOnly: true,
      onState: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      report: (report) => {
        if (!report.visible || !report.sessionID) return
        const state: VisualState = {
          sessionID: report.sessionID,
          control: "person",
          tabs: [],
          shownElsewhere: false,
          view: "web",
          persistent: true,
          web: { tabs: [], profile: profile.active },
        }
        listeners.forEach((listener) => listener(state))
      },
      zoomFactor: () => 1,
      control: async () => {},
      web: async () => {},
      open: async () => {},
      signOut: async () => {},
      profile: async () => ({ ...profile }),
      selectProfile: async (next) => {
        profile.next = next
        return { ...profile }
      },
      exportAs: async () => ({ ok: false, error: "Unavailable" }),
    }
    Object.defineProperty(window, "openscienceDesktop", { value: { openWorkspace: async () => false, visual } })
  })
  await openSession()
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  const field = page.getByRole("textbox", { name: "Search Google or enter a URL" })
  await field.fill("unsent search")
  const profile = page.getByRole("button", { name: "Browser profile, Work" })
  await profile.click()
  const select = page.getByRole("combobox", { name: "Browser profile on next launch" })
  await expect(select).toHaveValue("work")
  await select.selectOption("institution")
  await expect(page.getByText(/Quit and reopen OpenScience to use Institution/)).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(field).toHaveValue("unsent search")
  await expect(profile).toBeVisible()
  await profile.click()
  await expect(select).toHaveValue("institution")
  await expect(page.getByText("Work is active")).toBeVisible()
})
