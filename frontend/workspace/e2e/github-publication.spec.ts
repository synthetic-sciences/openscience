import { test, expect } from "./fixtures"

test("reviews the exact revision, cancels without a push and reopens a verified task link", async ({
  page,
  openSession,
}) => {
  const title = "GitHub fixture task",
    id = await openSession(title)
  const commit = "a".repeat(40),
    reviewID = "b40236ef-80cf-432a-b43f-14a4c79c0036"
  const review = {
    id: reviewID,
    sessionID: id,
    repository: "fixture-lab/experiment",
    branch: "study/analysis",
    commit,
    before: null,
    author: "Researcher <fixture@example.test>",
    bot: "science-publisher[bot]",
    installationID: "42",
  }
  let published = 0
  const url = "https://github.com/fixture-lab/experiment/commit/" + commit
  const receipt = { ...review, published: Date.now(), url }
  await page.route("**/session/" + id + "/github**", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith("/review")) return route.fulfill({ json: review })
    if (path.endsWith("/publish")) {
      expect(route.request().postDataJSON()).toEqual({ id: reviewID, commit })
      published++
      return route.fulfill({ json: receipt })
    }
    return route.fulfill({ json: { receipts: published ? [receipt] : [], awaiting: [] } })
  })
  const open = async () => {
    await page.locator(".session-sidebar__session").filter({ hasText: title }).hover()
    await page.getByRole("button", { name: "Session actions for " + title }).click()
    await page.getByRole("menuitem", { name: "Publish task commit…" }).click()
  }
  await open()
  const dialog = page.getByRole("dialog", { name: "Publish task commit" })
  await dialog.getByRole("button", { name: "Review commit" }).click()
  await expect(dialog.getByText(commit, { exact: true })).toBeVisible()
  await expect(dialog.getByText("science-publisher[bot]", { exact: false })).toBeVisible()
  await dialog.getByRole("button", { name: "Cancel review" }).click()
  expect(published).toBe(0)
  await dialog.getByRole("button", { name: "Review commit" }).click()
  await dialog.getByRole("button", { name: "Publish this revision" }).click()
  await expect(dialog.getByRole("link")).toHaveAttribute("href", url)
  expect(published).toBe(1)
  await page.keyboard.press("Escape")
  await open()
  await expect(dialog.getByRole("link")).toHaveAttribute("href", url)
})
