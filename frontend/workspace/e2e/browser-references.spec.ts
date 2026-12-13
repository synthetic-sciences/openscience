import { test, expect } from "./fixtures"

test("a web workspace does not offer the desktop browser", async ({ page, openSession }) => {
  await openSession()
  await expect(page.getByRole("button", { name: "Open browser references", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Open browser", exact: true })).toHaveCount(0)
})

test("opens a public article, pauses for manual sign-in and saves a revisitable, removable excerpt", async ({
  page,
  context,
  openSession,
}) => {
  // Supply the same desktop capability as a local window without the native engine.
  // All reference persistence and retrieval still go through the running server.
  await page.addInitScript(() => {
    Object.defineProperty(window, "openscienceDesktop", { value: { openWorkspace: async () => false } })
  })
  await page.reload()
  const article = "https://arxiv.org/abs/1706.03762v1"
  const excerpt = "The fixture compares two methods on a held-out sample."
  await context.route(article, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>Public reference fixture</title><main><h1>Reference study</h1><p>${excerpt}</p><button onclick="this.textContent='Signed in to fixture'">Sign in to fixture</button></main>`,
    }),
  )
  await openSession()
  const open = page.getByRole("button", { name: "Open browser references", exact: true })
  await open.click()
  const view = page.getByRole("region", { name: "Browser references", exact: true })
  await view.getByLabel("Public article URL").fill(article + "?tracking=fixture#figure")
  await view.getByRole("button", { name: "Start reference review" }).click()
  const link = view.getByRole("link", { name: "Open article in browser" })
  await expect(link).toHaveAttribute("href", article)
  const popup = context.waitForEvent("page")
  await link.click()
  const reader = await popup
  await expect(reader.getByRole("heading", { name: "Reference study" })).toBeVisible()
  const passage = await reader.locator("p").innerText()
  await view.getByRole("button", { name: "Pause for sign-in" }).click()
  await reader.getByRole("button", { name: "Sign in to fixture" }).click()
  await expect(reader.getByRole("button", { name: "Signed in to fixture" })).toBeVisible()
  await reader.close()
  await expect(view.getByLabel("Selected passage")).toHaveCount(0)
  await page.reload()
  if (!(await view.isVisible())) await open.click()
  await expect(view.getByText("Paused for sign-in")).toBeVisible()
  await view.getByRole("button", { name: "Resume reading" }).click()
  await view.getByLabel("Selected passage").fill(passage)
  await view.getByRole("button", { name: "Save excerpt" }).click()
  const saved = view.getByRole("region", { name: "Saved excerpts" })
  await expect(saved.getByText(excerpt)).toBeVisible()
  await page.reload()
  if (!(await view.isVisible())) await open.click()
  await expect(saved.getByRole("link", { name: "Revisit source" })).toHaveAttribute("href", article)
  await expect(saved.locator("time")).toHaveAttribute("datetime", /^\d{4}-/)
  await saved.getByRole("button", { name: "Remove excerpt" }).click()
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove excerpt" }).click()
  await expect(saved.getByText("No excerpts saved in this conversation.")).toBeVisible()
  await view.getByLabel("Public article URL").fill(article)
  await view.getByRole("button", { name: "Start reference review" }).click()
  await view.getByLabel("Selected passage").fill("An unsubmitted reading note")
  await view.getByRole("button", { name: "Discard review" }).click()
  await expect(view.getByLabel("Public article URL")).toBeVisible()
  await expect(view).not.toContainText("An unsubmitted reading note")
})
