import { expect, test } from "./fixtures"
import { openFilesSources } from "./utils"

test("a researcher previews a Result, shares the reviewed answer, and revokes recipient access", async ({
  browser,
  page,
  sdk,
  openSession,
}) => {
  const sessionID = await openSession()
  const path = "share-fixture.md"
  await sdk.file.write({ path, content: "Private measurements and lab notes.", sessionID })
  const saved = await sdk.file.artifact.save({
    path,
    sessionID,
    summary: "Result sharing fixture",
  })
  if (!saved.data) throw new Error("Could not save the Result")
  const guest = await browser.newContext()
  try {
    await openFilesSources(page)
    await page.locator('[data-workspace-source="artifacts"]').click()
    await page.getByRole("button", { name: /^Open Result sharing fixture,/ }).click()
    await page.getByRole("button", { name: "Share", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Share Result" })
    await dialog.getByLabel("Public title").fill("Shared observations")
    await dialog.getByLabel("Answer", { exact: true }).fill("Three measurements.")
    await dialog.getByRole("button", { name: "Preview shared Result" }).click()
    await expect(dialog.frameLocator("iframe").getByText("Three measurements.")).toBeVisible()
    await dialog.getByLabel("Answer", { exact: true }).fill("Four measurements.")
    await expect(dialog.getByRole("button", { name: "Create share link" })).toHaveCount(0)
    await dialog.getByRole("button", { name: "Preview shared Result" }).click()
    await expect(dialog.frameLocator("iframe").getByText("Four measurements.")).toBeVisible()
    await dialog.getByRole("button", { name: "Create share link" }).click()
    const link = dialog.getByLabel("Share link", { exact: true })
    await expect(link).toBeVisible()
    const recipient = await guest.newPage()
    await recipient.goto(await link.inputValue())
    await expect(recipient.getByRole("heading", { name: "Shared observations" })).toBeVisible()
    await expect(recipient.getByText("Four measurements.")).toBeVisible()
    await expect(recipient.getByText("Result sharing fixture")).toHaveCount(0)
    await dialog.getByRole("button", { name: "Revoke" }).click()
    await expect(dialog.getByText("Link revoked.")).toBeVisible()
    expect((await recipient.reload())?.status()).toBe(404)
  } finally {
    await guest.close()
    await sdk.file.artifactStore.trash({ id: saved.data.id })
  }
})
