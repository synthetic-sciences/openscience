import { test, expect } from "./fixtures"
import { openSettings } from "./utils"

const panels = [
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
  "Storage",
] as const

test("every settings panel loads inside the fixed dialog shell", async ({ page, gotoSession }) => {
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))

  await gotoSession()
  const dialog = await openSettings(page)

  for (const panel of panels) {
    await dialog.getByRole("button", { name: panel, exact: true }).click()
    await expect(dialog.locator("header").getByText(panel, { exact: true })).toBeVisible()
    await expect(dialog.getByText("Loading…", { exact: true })).toHaveCount(0)
  }

  await dialog.getByRole("button", { name: "Expand" }).click()
  await expect(dialog.getByRole("button", { name: "Collapse" })).toBeVisible()
  await dialog.getByRole("button", { name: "Collapse" }).click()
  await expect(dialog.getByRole("button", { name: "Expand" })).toBeVisible()

  expect(pageErrors).toEqual([])
})

test("phone settings keep model labels, skill filters and network controls accessible", async ({
  page,
  gotoSession,
}) => {
  await gotoSession()
  const dialog = await openSettings(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const open = async (name: string) => {
    const menu = dialog.locator(".settings-nav__mobile-trigger")
    await menu.click()
    await dialog.getByRole("navigation").getByRole("button", { name, exact: true }).click()
    await expect(menu).toHaveAccessibleName(name)
  }

  await open("Local models")
  const pull = dialog.getByRole("region", { name: "Pull a model" })
  const label = pull.locator("strong").filter({ hasText: "Pull a model" })
  await expect(label).toBeVisible()
  expect(await label.evaluate((el) => el.clientWidth)).toBeGreaterThan(100)

  await open("Skills")
  const filters = dialog.getByRole("group", { name: "Skill library views" }).getByRole("button")
  await expect(filters).toHaveCount(5)
  expect(await filters.evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth))).toBe(true)

  await open("Network")
  const groups = dialog.getByRole("region", { name: "Service groups" })
  await groups
    .getByRole("button", { name: /^Expand / })
    .first()
    .click()
  await expect(groups.getByRole("list").first()).toBeVisible()
})
