import { expect, test } from "./fixtures"
import { openSettings } from "./utils"

test("selects a personal search account, opens its credential and cancels the paid check", async ({
  page,
  gotoSession,
  sdk,
}) => {
  test.skip(
    process.env.OPENSCIENCE_E2E_MODE !== "isolated",
    "This test saves a disposable credential on an isolated server.",
  )
  const original = (await sdk.settings.search()).data
  const key = "local-qa-only-not-a-provider-key"
  let checks = 0
  await page.route("**/settings/search/verify*", async (route) => {
    checks++
    await route.abort()
  })
  try {
    await gotoSession()
    const dialog = await openSettings(page)
    const models = dialog.getByRole("button", { name: "Models", exact: true })
    await models.click()
    const search = dialog.getByRole("region", { name: "Research and web search" })
    await search.getByLabel("Search provider").selectOption("parallel")
    await expect(search.getByText("Connect your Parallel key to use this route.")).toBeVisible()
    await search.getByRole("button", { name: "Parallel credentials" }).click()
    const credential = dialog.locator("#parallel-credential")
    await expect(credential).toBeFocused()
    await credential.getByRole("button", { name: "Add credential" }).click()
    await credential.locator('input[type="password"]').fill(key)
    await credential.getByRole("button", { name: "Save credential" }).click()
    await expect(credential.getByText("Saved on this device")).toBeVisible()
    await models.click()
    await expect(search.getByText("Parallel · Connected API key")).toBeVisible()
    await search.getByRole("button", { name: "Test live access" }).click()
    await expect(search.getByText("One live search may use Parallel credits.")).toBeVisible()
    await search.getByRole("button", { name: "Cancel" }).click()
    await expect(search.getByRole("button", { name: "Run one search" })).toHaveCount(0)
    expect(checks).toBe(0)
  } finally {
    await sdk.settings.credentials.remove({ id: "parallel" })
    await sdk.settings.updateSearchRoute({ preference: original?.preference ?? "auto" })
  }
})
