import { expect, test } from "./fixtures"

test("a named reviewer can comment only on the selected conversation excerpts", async ({
  page,
  browser,
  sdk,
  openSession,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Requires the isolated deterministic model.")
  const title = "Collaboration fixture",
    sessionID = await openSession(title)
  await sdk.session.prompt({
    sessionID,
    model: { providerID: "e2e", modelID: "echo" },
    parts: [{ type: "text", text: "Review these synthetic readings." }],
  })
  await page.getByRole("button", { name: title, exact: true }).hover()
  await page.getByRole("button", { name: "Session actions for " + title }).click()
  await page.getByRole("menuitem", { name: "Review with others" }).click()
  const dialog = page.getByRole("dialog", { name: "Session review" })
  await dialog.getByRole("checkbox", { name: /Researcher.*Review these synthetic readings/ }).check()
  await dialog.getByRole("button", { name: "Save shared selection" }).click()
  await dialog.getByLabel("Participant name").fill("Kim")
  await dialog.getByLabel("Permission").selectOption("comment")
  await dialog.getByRole("button", { name: "Create invitation" }).click()
  const invitation = dialog.getByLabel("Invitation link")
  await expect(invitation).toBeVisible()
  const guest = await browser.newContext()
  try {
    const reader = await guest.newPage()
    await reader.goto(await invitation.inputValue())
    await expect(reader.getByText("Review these synthetic readings.", { exact: true })).toBeVisible()
    await reader.getByLabel("Comment as Kim").fill("Check the measurement units.")
    await reader.getByRole("button", { name: "Post comment" }).click()
    await expect(reader.getByText("Check the measurement units.", { exact: true })).toBeVisible()
    await dialog.getByRole("button", { name: "Refresh comments" }).click()
    await expect(dialog.getByText("Check the measurement units.", { exact: true })).toBeVisible()
    await dialog.getByRole("button", { name: "Revoke" }).click()
    await expect(dialog.getByText("Invitation revoked.")).toBeVisible()
    expect((await reader.reload())?.status()).toBe(404)
  } finally {
    await guest.close()
  }
})
