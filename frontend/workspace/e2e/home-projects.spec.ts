import { test, expect } from "./fixtures"
import { createSdk, promptSelector } from "./utils"

async function createProject(label: string) {
  const project = await createSdk()
    .global.project.create({ name: `${label} ${Date.now()}`, sources: [] })
    .then((result) => result.data)
  if (!project?.id) throw new Error("Failed to create a managed project")
  return project
}

test("home project search filters the recent list and clears back to it", async ({ page }) => {
  const current = await createProject("Search project")

  await page.goto("/")
  const card = page.locator(`[data-project="${current.id}"]`)
  await expect(card).toBeVisible()

  const search = page.getByRole("searchbox", { name: "Search projects" })
  await page.keyboard.press("/")
  await expect(search).toBeFocused()
  await search.fill("definitely-not-a-project")
  await expect(page.getByText("No matching projects", { exact: true })).toBeVisible()
  await expect(card).toHaveCount(0)

  // Clearing from either the search field or the no-results recovery restores the list.
  await page.getByRole("button", { name: "Clear search", exact: true }).first().click()
  await expect(card).toBeVisible()
  await search.fill(current.id)
  await search.press("ArrowDown")
  await expect(card).toBeFocused()
  await card.press("ArrowUp")
  await expect(search).toBeFocused()
  await search.press("Enter")
  await expect(page).toHaveURL(new RegExp(`/${current.id}/session`))
})

test("Home keeps keyboard focus on a project through updates and pinning", async ({ page }) => {
  const project = await createProject("Keyboard project")
  const newer = await createProject("Another project")
  const owner = createSdk(project.worktree)
  const renamed = "Updated " + project.id
  try {
    await page.goto("/")
    const search = page.getByRole("searchbox", { name: "Search projects" })
    const card = page.locator(`[data-project="${project.id}"]`)
    await expect(card).toBeVisible()
    await search.fill(project.id)
    await search.press("ArrowDown")
    await expect(card).toBeFocused()
    await owner.project.update({ projectID: project.id, name: renamed }, { throwOnError: true })
    await expect(card).toContainText(renamed)
    await expect(card).toBeFocused()
    await page.keyboard.press("ArrowUp")
    await expect(search).toBeFocused()
    await search.press("Escape")
    await expect(page.locator(`[data-project="${newer.id}"]`)).toBeVisible()
    const actions = page.getByRole("button", { name: "Project actions for " + renamed, exact: true })
    await actions.press("Enter")
    await page.getByRole("menuitem", { name: "Pin project", exact: true }).press("Enter")
    await expect(page.locator("[data-project]").first()).toHaveAttribute("data-project", project.id)
    await expect(actions).toBeFocused()
    await actions.press("Enter")
    await page.getByRole("menuitem", { name: "Unpin project", exact: true }).press("Enter")
    await expect(actions).toBeFocused()
    await expect(card.getByRole("img", { name: "Pinned" })).toHaveCount(0)

    await page.keyboard.press("Shift+Tab")
    await expect(card).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(search).toBeFocused()
    await search.fill(renamed)
    await search.press("ArrowDown")
    await expect(card).toBeFocused()
    await owner.project.update({ projectID: project.id, name: "Outside the filter" }, { throwOnError: true })
    await expect(card).toHaveCount(0)
    await expect(search).toBeFocused()
    await search.press("Escape")
    await expect(card).toContainText("Outside the filter")
  } finally {
    await owner.project.update({ projectID: project.id, archived: true })
    await createSdk(newer.worktree).project.update({ projectID: newer.id, archived: true })
  }
})

test("Home returns focus after cancelling an archive or removing the selected project", async ({ page }) => {
  const project = await createProject("Keyboard archive")
  const owner = createSdk(project.worktree)
  const search = page.getByRole("searchbox", { name: "Search projects" })
  const archive = page.getByRole("button", { name: "Project actions for " + project.name, exact: true })
  const dialog = page.getByRole("dialog", { name: "Archive " + project.name + "?" })
  const cancel = dialog.getByRole("button", { name: "Cancel" })
  const chooseArchive = async () => {
    await archive.press("Enter")
    await page.getByRole("menuitem", { name: "Archive project" }).press("Enter")
  }
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto("/")
    await expect(archive).toBeVisible()
    await search.fill(project.id)
    await chooseArchive()
    await expect(cancel).toBeFocused()
    await page.setViewportSize({ width: 320, height: 568 })
    await page.keyboard.press("Escape")
    await expect(archive).toBeFocused()
    await chooseArchive()
    await expect(cancel).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(archive).toBeFocused()

    await chooseArchive()
    await expect(cancel).toBeFocused()
    await dialog.getByRole("button", { name: "Archive", exact: true }).press("Enter")
    await expect(archive).toHaveCount(0)
    await expect(search).toBeFocused()
    await expect(search).toHaveValue(project.id)
    await page.locator("summary").filter({ hasText: "Archived" }).press("Enter")
    await page.getByRole("button", { name: "Restore " + project.name, exact: true }).press("Enter")
    await expect(archive).toBeVisible()
    await expect(search).toBeFocused()
  } finally {
    await owner.project.update({ projectID: project.id, archived: true })
  }
})

test("opening a project resumes its last active session", async ({ page }) => {
  const project = await createProject("Resume project")
  const projectSdk = createSdk(project.worktree)

  const remembered = await projectSdk.session.create({ title: `resume me ${Date.now()}` }).then((result) => result.data)
  const newer = await projectSdk.session.create({ title: `newer session ${Date.now()}` }).then((result) => result.data)
  if (!remembered?.id || !newer?.id) throw new Error("Session create did not return an id")

  try {
    await page.goto(`/${project.id}/session/${newer.id}`)
    await expect(page.locator(promptSelector)).toBeVisible()
    await page.goto(`/${project.id}/session/${remembered.id}`)
    await expect(page.locator(promptSelector)).toBeVisible()
    await page.goto("/")
    await page.locator(`[data-project="${project.id}"]`).click()

    await expect(page).toHaveURL(new RegExp(`/${project.id}/session/${remembered.id}(?:\\?|#|$)`))
  } finally {
    await projectSdk.session.delete({ sessionID: newer.id }).catch(() => undefined)
    await projectSdk.session.delete({ sessionID: remembered.id }).catch(() => undefined)
  }
})

test("new projects expose existing source folders in the create flow", async ({ page }) => {
  await page.goto("/")
  const launch = page.getByRole("button", { name: "New project", exact: true }).first()
  await launch.press("Enter")

  const create = page.getByRole("dialog")
  await expect(create.getByRole("heading", { name: "Create project", exact: true })).toBeVisible()
  await expect(create.getByRole("button", { name: /Add source folders/ })).toBeVisible()
  await expect(page.getByRole("button", { name: "Import existing folder", exact: true })).toHaveCount(0)
  await create.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(create).toHaveCount(0)
  await expect(launch).toBeFocused()
})

test("closing Settings from Home returns to its button", async ({ page }) => {
  await page.goto("/")
  const settings = page.getByRole("button", { name: "Settings", exact: true })
  await settings.press("Enter")
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(settings).toBeFocused()
})
