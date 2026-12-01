import { writeFile, unlink } from "node:fs/promises"
import path from "node:path"
import { test, expect } from "./fixtures"
import { createSdk, openSettings, promptSelector } from "./utils"

test("selects one project export record, reopens its abstract, refreshes an edition and disconnects", async ({
  page,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_MODE !== "isolated", "Creates a disposable project and export.")
  const project = (await createSdk().global.project.create({ name: "Selected Zotero references" })).data!
  const sdk = createSdk(project.worktree)
  const file = path.join(project.worktree, "references.json")
  const entry = {
    id: "archive",
    type: "article-journal",
    title: "An archive calendar",
    DOI: "10.1000/Calendar",
    abstract: "The archive records a 24-hour day.",
  }
  const extra = { id: "other", type: "book", title: "An unselected reference", abstract: "Unselected content." }
  const settings = async (narrow = false) => {
    const dialog = await openSettings(page)
    if (narrow) {
      await page.setViewportSize({ width: 390, height: 844 })
      await dialog.locator(".settings-nav__mobile-trigger").click()
    }
    await dialog.getByRole("button", { name: "Workspaces", exact: true }).click()
    await dialog.getByLabel("Project workspace").selectOption(project.id)
    return dialog
  }
  try {
    await writeFile(file, JSON.stringify([entry, extra]))
    await page.goto("/" + project.id + "/session/new")
    await expect(page.locator(promptSelector)).toBeVisible()
    const dialog = await settings()
    await dialog.getByLabel("Project export path").fill("references.json")
    await dialog.getByRole("button", { name: "Preview export" }).click()
    await expect(dialog.getByLabel("Reference to save")).toBeVisible()
    await dialog.getByLabel("Reference to save").selectOption("archive")
    await dialog.getByRole("button", { name: "Save selected reference" }).click()
    const row = dialog.getByRole("listitem").filter({ hasText: entry.title })
    await expect(row.getByRole("button", { name: "Open archived abstract" })).toBeVisible()
    await expect(dialog.getByRole("listitem").filter({ hasText: extra.title })).toHaveCount(0)
    await page.reload()
    const reopened = await settings(true)
    const saved = reopened.getByRole("listitem").filter({ hasText: entry.title })
    await saved.getByText("Source and edition").click()
    await expect(saved.getByText("DOI 10.1000/calendar")).toBeVisible()
    expect(await saved.evaluate((row) => row.scrollWidth <= row.clientWidth + 1)).toBe(true)
    await saved.getByRole("button", { name: "Open archived abstract" }).click()
    const cited = page.getByRole("dialog", { name: "Cited passage" })
    await expect(cited.getByText("Abstract only", { exact: true })).toBeVisible()
    await expect(cited.getByText(entry.abstract)).toBeVisible()
    await cited.getByRole("button", { name: "Close", exact: true }).first().click()
    await writeFile(file, JSON.stringify([{ ...entry, abstract: "A new local abstract." }, extra]))
    await saved.getByRole("button", { name: "Refresh record" }).click()
    await expect(reopened.getByText("Saved the updated record.", { exact: false })).toBeVisible()
    await unlink(file)
    await saved.getByRole("button", { name: "Refresh record" }).click()
    await expect(saved.getByText("File or record unavailable", { exact: false })).toBeVisible()
    await saved.getByRole("button", { name: "Disconnect", exact: true }).click()
    await page.getByRole("button", { name: "Disconnect reference", exact: true }).click()
    await expect(saved).toHaveCount(0)
  } finally {
    await unlink(file).catch(() => undefined)
    await sdk.project.update({ projectID: project.id, archived: true })
  }
})
