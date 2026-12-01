import { test, expect } from "./fixtures"
import { createSdk, openSettings, promptSelector } from "./utils"

test("project memory can be enabled and disabled for a selected project across reloads", async ({ page }) => {
  const project = (await createSdk().global.project.create({ name: "Memory preferences" })).data!
  const sdk = createSdk(project.worktree)
  await page.goto("/" + project.id + "/session/new")
  await expect(page.locator(promptSelector)).toBeVisible()
  try {
    const settings = await openSettings(page)
    await settings.getByRole("button", { name: "Workspaces", exact: true }).click()
    const toggle = settings.getByRole("switch", { name: "Use project memory in new tasks" })
    await expect(toggle).not.toBeChecked()
    await settings.getByText("Use project memory in new tasks", { exact: true }).click()
    await expect.poll(async () => (await sdk.project.current()).data?.automaticMemory).toBe(true)
    await page.reload()
    const reopened = await openSettings(page)
    await reopened.getByRole("button", { name: "Workspaces", exact: true }).click()
    const saved = reopened.getByRole("switch", { name: "Use project memory in new tasks" })
    await expect(saved).toBeChecked()
    await saved.press("Space")
    await expect.poll(async () => (await sdk.project.current()).data?.automaticMemory).toBe(false)
  } finally {
    await sdk.project.update({ projectID: project.id, automaticMemory: false, archived: true })
  }
})
