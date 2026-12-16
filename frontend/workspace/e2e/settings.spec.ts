import { test, expect } from "./fixtures"
import { openSettings } from "./utils"

test("settings dialog navigates between sections and closes", async ({ page, gotoSession }) => {
  await gotoSession()

  const dialog = await openSettings(page)
  // The dialog opens on General; the rail lists every destination as spaced
  // groups without labels and ends in the account.
  await expect(dialog.getByRole("heading", { name: "General", exact: true })).toBeVisible()
  await expect(dialog.getByRole("region", { name: "Sound effects", exact: true })).toBeVisible()
  await expect(dialog.getByRole("switch", { name: "Play sound effects", exact: true })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Open Ace account", exact: true })).toBeVisible()

  await dialog.getByRole("button", { name: "Ace", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "Ace", exact: true })).toBeVisible()
  await expect(dialog.getByRole("heading", { name: "Account", exact: true })).toBeVisible()
  await expect(dialog.getByRole("button", { name: /^(?:Sign in|Disconnect)$/ })).toBeVisible()
  await expect(dialog.getByRole("heading", { name: "Model access", exact: true })).toBeVisible()
  await expect(dialog.getByRole("group", { name: "Model access mode", exact: true })).toBeVisible()

  // Trace sharing is a consent control, so it lives at the end of Permissions.
  await dialog.getByRole("button", { name: "Permissions", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "Permissions", exact: true })).toBeVisible()
  await expect(dialog.getByRole("heading", { name: "Data & privacy", exact: true })).toBeVisible()

  const back = dialog.getByRole("button", { name: "Back" })
  const forward = dialog.getByRole("button", { name: "Forward" })
  await expect(back).toBeEnabled()
  await back.click()
  await expect(dialog.getByRole("heading", { name: "Ace", exact: true })).toBeVisible()
  await expect(forward).toBeEnabled()
  await forward.click()
  await expect(dialog.getByRole("heading", { name: "Permissions", exact: true })).toBeVisible()

  await dialog.getByRole("button", { name: "Close" }).click()
  await expect(dialog).toHaveCount(0)
})

test("narrow settings menu owns its first Escape press", async ({ page, gotoSession }) => {
  await gotoSession()

  const dialog = await openSettings(page)
  await page.setViewportSize({ width: 560, height: 800 })
  const menu = dialog.locator(".settings-nav__mobile-trigger")
  await menu.click()
  await expect(menu).toHaveAttribute("aria-expanded", "true")

  await menu.press("Escape")
  await expect(dialog).toBeVisible()
  await expect(menu).toBeFocused()
  await expect(menu).toHaveAttribute("aria-expanded", "false")

  await menu.press("Escape")
  await expect(dialog).toHaveCount(0)
})

test("account status distinguishes a pending request, failure, and successful retry", async ({ page, gotoSession }) => {
  await gotoSession()
  let release: () => void = () => {}
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  let failed = false
  await page.route(
    (url) => url.pathname === "/account",
    async (route) => {
      if (!failed) {
        await waiting
        return route.fulfill({ status: 503, body: "Unavailable" })
      }
      return route.fulfill({ json: { session: false } })
    },
  )
  const dialog = await openSettings(page)
  const footer = dialog.getByRole("button", { name: "Open Ace account" })
  await expect(footer).toContainText("Checking account")
  release()
  await expect(footer).toContainText("Account unavailable")
  failed = true
  await page.evaluate(() => window.dispatchEvent(new Event("openscience:account-changed")))
  await expect(footer).toContainText("Not signed in")
})

test("model connection rows fit their contents at phone width", async ({ page, gotoSession }) => {
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const rows = dialog.locator(".models-connection-row, .models-provider-key-heading")
  await expect(rows.first()).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  for (const row of await rows.all()) {
    const bounds = await row.boundingBox()
    expect(bounds?.width).toBeLessThanOrEqual(390)
    expect(bounds?.height).toBeLessThan(200)
  }
})

test("keyboard search opens a nested setting and restores its destination through history", async ({
  page,
  gotoSession,
}) => {
  await gotoSession()
  const dialog = await openSettings(page)
  const finder = dialog.getByRole("searchbox", { name: "Find a setting" })
  await finder.fill("worker model")
  await finder.press("ArrowDown")
  await expect(dialog.getByRole("button", { name: /Subagent defaults/ })).toBeFocused()
  await page.keyboard.press("Enter")
  const subagents = dialog.getByRole("heading", { name: "Subagents", exact: true })
  await expect(subagents).toBeFocused()
  await finder.fill("trace sharing")
  await finder.press("Enter")
  await expect(dialog.getByRole("heading", { name: "Data & privacy" })).toBeFocused()
  await dialog.getByRole("button", { name: "Back", exact: true }).click()
  await expect(subagents).toBeFocused()
  await dialog.getByRole("button", { name: "Back", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "Appearance", exact: true })).toBeInViewport()
  await dialog.getByRole("button", { name: "Forward", exact: true }).click()
  await expect(subagents).toBeFocused()
  await expect(subagents).toBeInViewport()
  await finder.fill("Cloud sandboxes")
  await finder.press("Enter")
  await expect(dialog.getByRole("heading", { name: "Cloud sandboxes" })).toBeFocused()
  await finder.focus()
  await finder.press("Escape")
  await expect(finder).toHaveValue("")
  await expect(dialog.getByRole("button", { name: "Models", exact: true })).toBeVisible()
  await expect(dialog).toBeVisible()
})

test("a model-free conversation opens connections and returns to its composer", async ({ page, gotoSession }) => {
  await page.route(
    (url) => url.pathname === "/provider",
    (route) => route.fulfill({ json: { all: [], connected: [], default: {} } }),
  )
  await gotoSession()
  const setup = page.getByRole("button", { name: "Set up model", exact: true })
  await setup.click()
  const settings = page.getByRole("dialog", { name: "Settings" })
  await expect(settings.getByRole("heading", { name: "Connections", exact: true })).toBeVisible()
  await settings.getByRole("button", { name: "Close", exact: true }).click()
  await expect(setup).toBeFocused()
})

test("create or cancel from empty Workspaces without losing Settings", async ({ page }) => {
  let empty = true
  await page.route(
    (url) => url.pathname === "/project",
    (route) => (empty && route.request().method() === "GET" ? route.fulfill({ json: [] }) : route.continue()),
  )
  await page.goto("/")
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("button", { name: "Workspaces", exact: true }).click()
  const newProject = settings.getByRole("button", { name: "Create project", exact: true })
  await newProject.click()
  const form = page.getByRole("dialog", { name: "Create project", exact: true })
  await form.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(newProject).toBeVisible()
  await newProject.click()
  const name = `Settings project ${Date.now()}`
  await form.getByLabel("Project name", { exact: true }).fill(name)
  empty = false
  await form.getByRole("button", { name: "Create project", exact: true }).click()
  await expect(settings.getByLabel("Project workspace").locator("option:checked")).toHaveText(name)
  await expect(settings.getByRole("heading", { name: "Folders", exact: true })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  const headings = settings.getByRole("heading", { level: 3 })
  await expect(headings).toHaveText([
    "Folders",
    "GitHub code files",
    "Google Drive",
    "Zotero references",
    "Project memory",
  ])
  const sources = settings.getByRole("group", { name: "Project sources", exact: true })
  await sources.getByText("Add a GitHub file", { exact: true }).click()
  const github = sources.getByRole("textbox", { name: "Repository", exact: true })
  await github.fill("fixture/repo")
  await expect(github).toBeInViewport()
  const drive = sources.getByRole("textbox", { name: "Drive file URL or ID", exact: true })
  await drive.fill("https://drive.google.com/open?id=fixture")
  await expect(drive).toBeInViewport()
  const zotero = sources.getByRole("textbox", { name: "Project export path", exact: true })
  await zotero.fill("library.json")
  await expect(zotero).toBeInViewport()
})

test("search stays available while browsing settings and the keyboard opens a control on mobile", async ({
  page,
  gotoSession,
}) => {
  await gotoSession()
  const dialog = await openSettings(page)
  const finder = dialog.getByRole("searchbox", { name: "Find a setting" })
  await dialog.getByRole("button", { name: "Storage", exact: true }).scrollIntoViewIfNeeded()
  await expect(finder).toBeInViewport()
  await finder.fill("nonexistent section")
  await expect(dialog.getByText("No matching settings")).toBeVisible()
  await dialog.getByRole("button", { name: "Clear search" }).click()
  await expect(finder).toBeFocused()
  await expect(finder).toHaveValue("")
  await page.setViewportSize({ width: 390, height: 760 })
  const menu = dialog.locator(".settings-nav__mobile-trigger")
  await menu.press("Control+f")
  await expect(finder).toBeFocused()
  await finder.fill("volume")
  await finder.press("Enter")
  await expect(menu).toHaveAttribute("aria-expanded", "false")
  const sounds = dialog.getByRole("heading", { name: "Sound effects", exact: true })
  await expect(sounds).toBeFocused()
  await expect(sounds).toBeInViewport()
})

test("browse every settings group from search without a query", async ({ page, gotoSession }) => {
  await gotoSession()
  const dialog = await openSettings(page)
  const nav = dialog.getByRole("navigation")
  const finder = nav.getByRole("searchbox")
  const first = nav.getByRole("button", { name: "General", exact: true })
  const last = nav.getByRole("button", { name: "Storage", exact: true })
  await expect(dialog.getByRole("heading", { name: "General", exact: true })).toBeVisible()
  await finder.press("ArrowDown")
  await expect(first).toBeFocused()
  await first.press("End")
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport()
  await last.press("Home")
  await expect(first).toBeFocused()
  await first.press("ArrowUp")
  await expect(finder).toBeFocused()

  await page.setViewportSize({ width: 942, height: 720 })
  await expect(last).toBeInViewport({ ratio: 0.99 })
  await finder.fill("Compute")
  await finder.press("ArrowDown")
  await expect(nav.getByRole("button", { name: "Compute", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(finder).toBeFocused()
  await expect(finder).toHaveValue("")
  await page.setViewportSize({ width: 360, height: 684 })
  const section = dialog.locator(".settings-nav__mobile-trigger")
  await section.press("ArrowDown")
  await expect(finder).toBeFocused()
  await finder.press("ArrowDown")
  await first.press("End")
  await last.press("Enter")
  await expect(section).toBeFocused()
  await expect(section).toHaveAccessibleName("Storage")
  await expect(nav).toBeHidden()
})
