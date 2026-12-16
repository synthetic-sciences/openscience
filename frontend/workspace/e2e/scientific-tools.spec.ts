import { expect, test } from "./fixtures"
import { openSettings } from "./utils"

test("shows only runnable scientific tools with direct setup actions", async ({ page, gotoSession }) => {
  // Exercise the local connection form without writing or sending any credentials.
  let connected = false
  const service = () => ({
    id: "nvidia",
    label: "NVIDIA API",
    category: "integration",
    description: "Hosted tools",
    fields: [{ name: "api_key", label: "API key", type: "password" }],
    custom: false,
    connected,
    source: connected ? "local" : null,
    set_fields: connected ? ["api_key"] : [],
  })
  await page.route("**/settings/credentials/nvidia", (route) => {
    connected = route.request().method() === "PUT"
    return route.fulfill({ json: { services: [service()] } })
  })
  await page.route("**/settings/credentials", (route) => route.fulfill({ json: { services: [service()] } }))
  await page.route("**/settings/scientific-tools", async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    if (connected) {
      for (const item of data.capabilities) {
        if (item.hosted?.kind === "nvidia_nim") item.current_availability.hosted = "configured"
      }
    }
    await route.fulfill({ response, json: data })
  })
  await gotoSession()
  const dialog = await openSettings(page)

  await dialog.getByRole("button", { name: "Tools", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "Tools", exact: true })).toBeVisible()

  await expect(dialog.getByRole("heading", { name: "Local science", exact: true })).toBeVisible()
  await expect(dialog.getByRole("heading", { name: "Connected science", exact: true })).toBeVisible()
  await expect(dialog.locator(".scientific-tool-row")).toHaveCount(15)
  await expect(dialog.getByText("AlphaFold2", { exact: true })).toHaveCount(0)
  await expect(dialog.getByText("Open Babel", { exact: true })).toHaveCount(0)

  const boltz = dialog.locator(".scientific-tool-row").filter({ hasText: "Boltz-2" })
  await expect(boltz.getByRole("button", { name: "Connect", exact: true })).toBeVisible()
  await boltz.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(dialog.getByRole("heading", { name: "Credentials", exact: true })).toBeVisible()
  const credential = dialog.locator("#nvidia-credential")
  await expect(credential).toBeFocused()
  await expect(credential).toBeInViewport()
  await credential.getByRole("button", { name: "Add credential" }).click()
  await credential.locator('input[type="password"]').fill("local-test-only")
  await credential.getByRole("button", { name: "Save credential" }).click()
  await expect(credential.getByText("Saved on this device")).toBeVisible()
  await dialog.getByRole("button", { name: "Back", exact: true }).click()
  await expect(boltz.getByText("Connected", { exact: true })).toBeVisible()
  await expect(boltz.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0)
})
