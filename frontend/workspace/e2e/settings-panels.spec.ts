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

  const appearance = dialog.getByRole("region", { name: "Appearance", exact: true })
  await expect(appearance.getByRole("button", { name: /^Theme\b/ })).toBeVisible()
  const scheme = appearance.getByRole("group", { name: "Color scheme" })
  await expect(scheme.getByRole("button", { pressed: true })).toHaveCount(1)
  await expect(dialog.getByRole("switch", { name: "Response ready", exact: true })).toBeVisible()

  for (const panel of panels) {
    await dialog.getByRole("button", { name: panel, exact: true }).click()
    const heading = dialog.getByRole("heading", { name: panel, level: 2, exact: true })
    await expect(heading).toBeVisible()
    await expect(dialog.locator("header")).toContainText(panel)
    const viewport = dialog.locator(".settings-main__viewport")
    expect(await viewport.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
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

  await open("Models")
  const worker = dialog.locator(".models-preference-row").filter({ hasText: "Configure subagents" })
  const copyHeight = await worker.locator(".settings-list-copy").evaluate((el) => el.getBoundingClientRect().height)
  expect(copyHeight).toBeLessThan(80)

  await open("Tools")
  const tool = dialog.locator(".scientific-tool-row").filter({ hasText: "Biopython" })
  const toolCopy = tool.locator(".settings-list-copy")
  await expect(toolCopy).toBeVisible()
  expect(await toolCopy.evaluate((el) => el.clientWidth)).toBeGreaterThan(260)
  await expect(tool.getByRole("button", { name: "Install", exact: true })).toBeVisible()

  await open("Local models")
  const pull = dialog.getByRole("region", { name: "Pull a model" })
  const label = pull.locator("strong").filter({ hasText: "Ollama model name" })
  await expect(label).toBeVisible()
  expect(await label.evaluate((el) => el.clientWidth)).toBeGreaterThan(100)
  const copy = pull.getByRole("button", { name: "Copy ollama pull command" })
  await expect(copy).toBeDisabled()
  await pull.getByRole("textbox", { name: "Ollama model name" }).fill("llama3.1")
  await expect(copy).toBeEnabled()
  await expect(pull.getByRole("button", { name: "Copy ollama serve command" })).toBeEnabled()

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
