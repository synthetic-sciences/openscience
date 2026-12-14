import { test, expect } from "./fixtures"
import { createSdk, fileTab, openSettings, openWorkspaceFile, promptSelector } from "./utils"

test("project colors and rail widths stay with the project while spacing follows the device", async ({ page }) => {
  const create = (name: string) => createSdk().global.project.create({ name })
  const first = (await create("Layout A")).data!
  const second = (await create("Layout B")).data!
  const sdk = createSdk(first.worktree)
  const enter = async (id: string) => {
    await page.goto("/" + id + "/session/new")
    await expect(page.locator(promptSelector)).toBeVisible()
  }
  const rail = page.getByRole("separator", { name: "Resize sessions sidebar" })
  try {
    await enter(first.id)
    await rail.press("End")
    await expect(rail).toHaveAttribute("aria-valuenow", "320")
    const settings = await openSettings(page)
    await settings.getByRole("button", { name: "Compact", exact: true }).click()
    await expect(page.locator("html")).toHaveAttribute("data-density", "compact")
    await settings.getByRole("button", { name: "Workspaces", exact: true }).click()
    const colors = settings.getByRole("group", { name: "Project color" })
    const next =
      (await colors.getByRole("button", { name: "mint" }).getAttribute("aria-pressed")) === "true" ? "cyan" : "mint"
    await colors.getByRole("button", { name: next }).click()
    await expect.poll(async () => (await sdk.project.current()).data?.icon?.color).toBe(next)
    await enter(second.id)
    await expect(page.locator("html")).toHaveAttribute("data-density", "compact")
    await expect(rail).toHaveAttribute("aria-valuenow", "232")
    await rail.press("Home")
    await expect(rail).toHaveAttribute("aria-valuenow", "208")
    await enter(first.id)
    await expect(rail).toHaveAttribute("aria-valuenow", "320")
    await page.getByRole("button", { name: "Back to projects", exact: true }).first().click()
    const icon = page.locator('[data-project="' + first.id + '"] .science-home__project-icon')
    await expect(icon).toHaveAttribute("style", new RegExp("avatar-text-" + next))
  } finally {
    for (const item of [first, second])
      await createSdk(item.worktree).project.update({ projectID: item.id, archived: true })
  }
})

test("reopen restores the last conversation and the side panel even after both strips were closed", async ({
  page,
  openSession,
}) => {
  const title = "Recover this tab"
  const id = await openSession(title)
  await page.getByRole("button", { name: "Open project files", exact: true }).click()
  const files = page.getByRole("tab", { name: "Files", exact: true })
  await expect(files).toBeVisible()
  await page.getByRole("button", { name: "Close context", exact: true }).click()
  await expect(files).toBeHidden()
  await page.getByRole("button", { name: "Close " + title, exact: true }).click()
  await expect(page).toHaveURL(new RegExp("/session/new$"))
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  await page.getByRole("menuitem", { name: /^Reopen closed tab/ }).click()
  await expect(page).toHaveURL(new RegExp("/session/" + id + "$"))
  await page.keyboard.press("ControlOrMeta+Shift+T")
  await expect(files).toHaveAttribute("aria-selected", "true")
})

test("reopening a document restores its tab position without duplicating open files", async ({ page, openSession }) => {
  await openSession()
  await openWorkspaceFile(page, "README.md")
  await openWorkspaceFile(page, "package.json")
  await fileTab(page, "README.md").hover()
  await page.getByRole("button", { name: "Close README.md", exact: true }).click()
  await expect(fileTab(page, "README.md")).toHaveCount(0)
  await page.keyboard.press("ControlOrMeta+Shift+T")
  const tabs = page.getByRole("tablist", { name: "Contextual work tabs" }).getByRole("tab")
  await expect(tabs).toHaveCount(3)
  await expect(tabs.nth(1)).toHaveAccessibleName("README.md")
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true")
})

test("writing mode preserves the editor, unsaved text, and previous workspace geometry", async ({
  page,
  openSession,
}) => {
  await openSession()
  await openWorkspaceFile(page, "README.md")
  const mode = page.getByRole("button", { name: "Writing mode", exact: true })
  const exit = page.getByRole("button", { name: "Exit writing mode", exact: true })
  const tabs = page.getByRole("tablist", { name: "Contextual work tabs" })
  const size = page.getByRole("separator", { name: "Resize research inspector" })
  const original = await size.getAttribute("aria-valuenow")
  await mode.click()
  await expect(tabs).toBeHidden()
  const editor = page.getByRole("textbox", { name: "README.md source", exact: true })
  await expect(editor).toBeFocused()
  await expect(exit).toBeVisible()
  await editor.pressSequentially("Draft only")
  await expect(editor).toContainText("Draft only")
  await expect(page.getByRole("button", { name: "Save changes" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(tabs).toBeVisible()
  await expect(size).toHaveAttribute("aria-valuenow", original!)
  await expect(editor).toContainText("Draft only")
  await mode.click()
  await expect(editor).toBeFocused()
  await expect(editor).toContainText("Draft only")
  await page.setViewportSize({ width: 390, height: 780 })
  await exit.click()
  await expect(tabs).toBeVisible()
  await expect(editor).toContainText("Draft only")
  await page.getByRole("button", { name: "Discard changes" }).click()
  await expect(editor).not.toContainText("Draft only")
})

test("a shortcut only moves after conflict confirmation, can be cleared, and resets on request", async ({
  page,
  openSession,
}) => {
  await openSession()
  const settings = await openSettings(page)
  const section = settings.getByRole("region", { name: "Keyboard shortcuts" })
  const action = section.getByRole("combobox", { name: "Shortcut action" })
  const record = section.getByRole("button", { name: "Record shortcut" })
  await action.selectOption("session.tasks")
  await expect(record).toHaveText("Unassigned")
  await record.click()
  await record.press("ControlOrMeta+K")
  await expect(section.getByRole("status")).toContainText("Choose another")
  await record.press("Escape")
  await expect(record).toHaveText("Unassigned")
  await record.click()
  await record.press("ControlOrMeta+Shift+F")
  await expect(section.getByRole("status")).toContainText("Open project files")
  await section.getByRole("button", { name: "Cancel" }).click()
  await expect(record).toHaveText("Unassigned")
  await record.click()
  await record.press("ControlOrMeta+Shift+F")
  await section.getByRole("button", { name: "Move shortcut" }).click()
  await action.selectOption("project.files")
  await expect(record).toHaveText("Unassigned")
  await settings.getByRole("button", { name: "Close", exact: true }).click()
  await expect(settings).toBeHidden()
  await page.reload()
  await expect(page.locator(promptSelector)).toBeVisible()
  await page.keyboard.press("ControlOrMeta+Shift+F")
  await expect(page.getByRole("region", { name: "Background tasks" })).toBeVisible()
  await openSettings(page)
  await action.selectOption("session.tasks")
  await section.getByRole("button", { name: "Clear" }).click()
  await section.getByRole("button", { name: "Save shortcut" }).click()
  await expect(record).toHaveText("Unassigned")
  await action.selectOption("project.files")
  await section.getByRole("button", { name: "Reset" }).click()
  await section.getByRole("button", { name: "Save shortcut" }).click()
  await expect(record).toContainText("F")
  await settings.getByRole("button", { name: "Close", exact: true }).click()
  await expect(settings).toBeHidden()
  await page.reload()
  await expect(page.locator(promptSelector)).toBeVisible()
  await page.keyboard.press("ControlOrMeta+Shift+F")
  await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveAttribute("aria-selected", "true")
})
