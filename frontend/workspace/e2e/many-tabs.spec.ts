import { expect, test } from "./fixtures"
import { promptSelector, serverUrl } from "./utils"

// A browser opens at most six HTTP/1.1 connections to one server.
test("more tabs than the browser's connection limit all open and work", async ({ context, page, gotoSession }) => {
  await gotoSession()
  const url = page.url()
  const tabs = [page]
  for (let count = 1; count < 8; count++) {
    const tab = await context.newPage()
    tabs.push(tab)
    await tab.goto(url)
    await expect(tab.locator(promptSelector)).toBeVisible()
  }
  for (const tab of [tabs[0], tabs[7]]) {
    const status = await tab.evaluate(
      (health) => fetch(health, { signal: AbortSignal.timeout(5_000) }).then((response) => response.status),
      `${serverUrl}/global/health`,
    )
    expect(status).toBe(200)
  }
})
