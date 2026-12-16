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
  await page.route("**/settings/browser", async (route) => {
    const response = await route.fetch()
    const settings = await response.json()
    settings.state.sites = [{ origin: "https://www.nature.com", subdomains: true }]
    settings.blocked = ["example.org"]
    await route.fulfill({ response, json: settings })
  })
  await openSession()
  await page.getByRole("button", { name: "Open the browser", exact: true }).click()
  const field = page.getByRole("textbox", { name: "Search Google or enter a URL" })
  await field.fill("unsent search")
  const menu = page.getByRole("button", { name: "Browser menu", exact: true })
  await menu.click()
  const dropdown = page.getByRole("dialog", { name: "Browser menu", exact: true })
  const profile = dropdown.getByRole("button", { name: "Browser profile, Work" })
  await profile.click()
  await expect(dropdown).toBeHidden()
  const select = page.getByRole("combobox", { name: "Browser profile on next launch" })
  await expect(select).toHaveValue("work")
  const sites = page.locator("summary").filter({ hasText: "Site permissions" })
  const research = page.locator("summary").filter({ hasText: "Research sites" })
  const privacy = page.locator("summary").filter({ hasText: "Privacy and sign-ins" })
  const signOut = page.getByRole("button", { name: "Sign out of all sites" })
  const publisher = page.getByRole("switch", { name: "Scholarly publishers and university sign-in" })
  await expect(page.getByRole("switch", { name: "Web browsing" })).toBeVisible()
  await expect(signOut).toBeHidden()
  await expect(publisher).toBeHidden()
  await expect(privacy).toBeInViewport()
  await sites.press("Enter")
  await expect(page.getByRole("heading", { name: "Approved sites" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Remove https://www.nature.com" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Unblock example.org" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Blocked sites" })).toBeVisible()
  await sites.press("Space")
  await expect(page.getByRole("heading", { name: "Approved sites" })).toBeHidden()
  await research.click()
  await expect(publisher).toBeVisible()
  await research.click()
  await privacy.click()
  await expect(signOut).toBeVisible()
  await expect(page.getByText(/The agent can see the pages it opens/)).toBeVisible()
  await privacy.click()
  await select.selectOption("institution")
  await expect(page.getByText(/Quit and reopen OpenScience to use Institution/)).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(field).toHaveValue("unsent search")
  await menu.click()
  await expect(profile).toBeVisible()
  await profile.click()
  await expect(select).toHaveValue("institution")
  await expect(page.getByText("Work is active")).toBeVisible()
  await page.setViewportSize({ width: 485, height: 680 })
  await expect(privacy).toBeInViewport()
  await sites.click()
  const remove = page.getByRole("button", { name: "Remove https://www.nature.com" })
  const unblock = page.getByRole("button", { name: "Unblock example.org" })
  await expect(remove).toBeInViewport()
  await expect(unblock).toBeVisible()
})
