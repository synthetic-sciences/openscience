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
    const search = dialog.getByRole("region", { name: "Web search" })
    const provider = search.getByRole("combobox", { name: "Search provider" })
    await expect(provider).toBeVisible()
    await provider.selectOption("off")
    await expect(search.getByText("Web searches are disabled.")).toBeVisible()
    await provider.selectOption("firecrawl")
    await expect(search.getByText("Add your Firecrawl key")).toBeVisible()
    await provider.selectOption("exa")
    await expect(search.getByText("Add your Exa key")).toBeVisible()
    await search.getByRole("button", { name: "Set up" }).click()
    await search.getByRole("button", { name: "Exa key" }).click()
    const credential = dialog.locator("#exa-credential")
    await expect(credential).toBeFocused()
    await credential.getByRole("button", { name: "Add credential" }).click()
    await credential.locator('input[type="password"]').fill(key)
    await credential.getByRole("button", { name: "Save credential" }).click()
    await expect(credential.getByText("Saved on this device")).toBeVisible()
    await models.click()
    await expect(search.getByText("Using Exa")).toBeVisible()
    await provider.selectOption("auto")
    await expect(provider).toHaveValue("auto")
    await expect(provider).toBeEnabled()
    await expect(search.getByText("Using Exa")).toBeVisible()
    const manage = search.getByRole("button", { name: "Manage" })
    if ((await manage.getAttribute("aria-expanded")) === "false") await manage.click()
    await expect(search.getByText("Automatic prefers Firecrawl when both keys are set.")).toBeVisible()
    await search.getByRole("button", { name: "Test access" }).click()
    await expect(search.getByText("One live search may use Exa credits.")).toBeVisible()
    await search.getByRole("button", { name: "Cancel" }).click()
    await expect(search.getByRole("button", { name: "Run one search" })).toHaveCount(0)
    await manage.click()
    await expect(manage).toHaveAttribute("aria-expanded", "false")
    await page.setViewportSize({ width: 390, height: 844 })
    await search.scrollIntoViewIfNeeded()
    await expect(provider).toBeVisible()
    await expect(search.getByText("Using Exa")).toBeVisible()
    expect(await search.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await manage.click()
    await search.getByRole("button", { name: "Test access" }).click()
    await expect(search.getByRole("button", { name: "Run one search" })).toBeVisible()
    await provider.selectOption("firecrawl")
    await expect(search.getByText("Add your Firecrawl key")).toBeVisible()
    await expect(search.getByRole("button", { name: "Run one search" })).toHaveCount(0)
    expect(checks).toBe(0)
  } finally {
    await sdk.settings.credentials.remove({ id: "exa" })
    await sdk.settings.updateSearchRoute({ preference: original?.preference ?? "auto" })
  }
})

test("keeps the provider visible when settings fail and restores the saved choice after a rejected change", async ({
  page,
  gotoSession,
}) => {
  let unavailable = true
  await page.route("**/settings/search*", (route) => {
    if (unavailable || route.request().method() !== "GET") return route.fulfill({ status: 500, json: {} })
    return route.fulfill({ json: { preference: "firecrawl", route: "firecrawl", configured: false } })
  })
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const search = dialog.getByRole("region", { name: "Web search" })
  const provider = search.getByRole("combobox", { name: "Search provider" })
  await expect(provider).toBeVisible()
  await expect(provider).toBeDisabled()
  await expect(search.getByText("Search settings unavailable")).toBeVisible()
  unavailable = false
  await search.getByRole("button", { name: "Manage" }).click()
  await search.getByRole("button", { name: "Refresh status" }).click()
  await expect(provider).toBeEnabled()
  await expect(provider).toHaveValue("firecrawl")
  await provider.selectOption("exa")
  await expect(search.getByRole("alert")).toBeVisible()
  await expect(provider).toHaveValue("firecrawl")
  await expect(search.getByText("Add your Firecrawl key")).toBeVisible()
})
