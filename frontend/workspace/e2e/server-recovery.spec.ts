import { expect, test } from "./fixtures"
import { plainEventStream } from "./utils"

test("does not claim the server is lost after one transient health failure", async ({ page, gotoSession }) => {
  let available = false
  let requests = 0
  await page.route("**/global/health", async (route) => {
    requests += 1
    if (!available) {
      await route.abort("connectionfailed")
      return
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ healthy: true, version: "e2e" }),
    })
  })

  await gotoSession()
  const recovery = page.getByRole("alert", { name: "Server connection lost" })
  await expect(recovery).toHaveCount(0)

  available = true
  await expect.poll(() => requests, { timeout: 15_000 }).toBeGreaterThan(1)
  await expect(recovery).toHaveCount(0)
})

test("reconnects the global event stream after the server connection drops", async ({ page, gotoSession }) => {
  let requests = 0
  await plainEventStream(page)
  await page.route("**/global/event", async (route) => {
    requests += 1
    if (requests === 1) {
      await route.abort("connectionfailed")
      return
    }
    await route.continue()
  })

  await gotoSession()
  await expect.poll(() => requests, { timeout: 10_000 }).toBeGreaterThan(1)
})

test("a stalled update stream leaves the draft editable and can reconnect without reloading", async ({
  page,
  gotoSession,
}) => {
  let available = false
  await plainEventStream(page)
  await page.route("**/global/event", async (route) => {
    if (!available) return route.abort("connectionfailed")
    await route.continue()
  })
  await gotoSession()
  const panel = page.getByRole("status", { name: "Reconnecting live updates" })
  await expect(panel).toBeVisible()
  await expect(page.getByRole("alert", { name: "Server connection lost" })).toHaveCount(0)
  const prompt = page.locator('[data-component="prompt-input"]')
  await prompt.click()
  await page.keyboard.insertText("Keep this draft intact")
  await expect(prompt).toContainText("Keep this draft intact")
  await panel.getByRole("button", { name: "Retry now" }).click()
  available = true
  await expect(panel).toHaveCount(0)
  await expect(prompt).toContainText("Keep this draft intact")
})

test("an internet outage alone does not mark a working local server offline", async ({ page, gotoSession }) => {
  await gotoSession()
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
    window.dispatchEvent(new Event("offline"))
  })
  await expect(page.getByRole("alert", { name: "Server connection lost" })).toHaveCount(0)
})
