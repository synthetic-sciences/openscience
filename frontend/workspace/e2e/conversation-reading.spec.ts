import { expect, test } from "./fixtures"
import { promptSelector, sessionHeading } from "./utils"

const model = { providerID: "e2e", modelID: "echo" }

test("double-clicking a title renames in place from the active tab and the sidebar", async ({ page, openSession }) => {
  const title = "Review title " + Date.now()
  await openSession(title)
  const editor = page.getByRole("textbox", { name: "Session name", exact: true })
  await expect(async () => {
    await sessionHeading(page, title).dblclick()
    await expect(editor).toBeFocused({ timeout: 1500 })
  }).toPass({ timeout: 15000 })
  await editor.fill(title + " revised")
  await editor.press("Enter")
  await page.getByRole("button", { name: title + " revised", exact: true }).dblclick()
  const sidebar = page.getByRole("textbox", { name: "Rename session" })
  await expect(sidebar).toHaveValue(title + " revised")
  await sidebar.press("Escape")
  await expect(sessionHeading(page, title + " revised")).toBeVisible()
})

test("find and bookmark individual messages, including after a reload", async ({ page, openSession, sdk }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Requires the isolated deterministic model.")
  const sessionID = await openSession("Conversation outline")
  for (const text of ["Compare drift E2E_OK_124", "Inspect residuals E2E_OK_125"]) {
    await sdk.session.prompt({ sessionID, model, parts: [{ type: "text", text }] })
  }
  const rows = page.locator(".session-transcript > [data-message-id]")
  await expect(rows).toHaveCount(2)
  await rows.first().getByRole("button", { name: "Bookmark prompt" }).click()
  await rows.last().getByRole("button", { name: "Bookmark response" }).click()
  await expect(rows.last().getByRole("button", { name: "Remove response bookmark" })).toBeVisible()
  await page.reload()
  await expect(rows).toHaveCount(2)
  const input = page.getByRole("searchbox", { name: "Find in conversation" })
  await page.locator(promptSelector).press("ControlOrMeta+f")
  await expect(input).toBeFocused()
  await input.fill("DRIFT")
  const matches = page.locator(".conversation-outline__results button")
  await expect(matches).toHaveCount(1)
  await expect(matches.first().getByText("drift", { exact: true })).toBeVisible()
  await input.press("ArrowDown")
  await expect(matches.first()).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(input).toBeHidden()
  await expect(rows.first()).toBeInViewport()

  await page.setViewportSize({ width: 360, height: 720 })
  await page.getByRole("button", { name: "Conversation outline", exact: true }).click()
  await page.getByRole("button", { name: "Bookmarks only" }).click()
  await expect(matches).toHaveCount(2)
  await expect(page.getByRole("dialog", { name: "Conversation outline" })).toBeInViewport({ ratio: 1 })
  await expect(matches.first()).toContainText("Compare drift")
  await expect(matches.last()).toContainText("Answer")
  await expect(matches.last()).toContainText("E2E_OK_125")
  await page.keyboard.press("Escape")
  await expect(input).toBeHidden()
  await rows.last().getByRole("button", { name: "Remove response bookmark" }).click()
  await expect(rows.last().getByRole("button", { name: "Bookmark response" })).toBeVisible()
})

test("copy formats and edit into a new branch without losing the source draft", async ({ page, openSession, sdk }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Requires the isolated deterministic model.")
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  const sessionID = await openSession("Editable branch")
  for (const text of ["First E2E_OK_101", "Revise E2E_OK_102", "Discard E2E_OK_103"]) {
    await sdk.session.prompt({ sessionID, model, parts: [{ type: "text", text }] })
  }
  const rows = page.locator(".session-transcript > [data-message-id]")
  await expect(rows).toHaveCount(3)
  const row = rows.nth(1)
  const read = () => page.evaluate(() => navigator.clipboard.readText())
  for (const format of ["LaTeX", "Plain text", "Markdown"]) {
    await row.getByRole("button", { name: "Copy as", exact: true }).click()
    await page.getByRole("menuitem", { name: format, exact: true }).click()
    await expect.poll(read).toBe(format === "LaTeX" ? "E2E\\_OK\\_102" : "E2E_OK_102")
  }
  const editor = page.locator(promptSelector)
  await editor.fill("Keep the original draft")
  await row.getByRole("button", { name: "Edit in new branch" }).click()
  await expect(page).not.toHaveURL(new RegExp(sessionID + "$"))
  const id = new URL(page.url()).pathname.split("/").at(-1)
  if (!id || id === sessionID || !id.startsWith("ses_")) throw new Error("New branch was not created")
  try {
    await expect(editor).toHaveText("Revise E2E_OK_102")
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText("First E2E_OK_101")
    await editor.fill("Edited E2E_OK_107")
    await editor.press("Enter")
    await expect(rows).toHaveCount(2)
    await expect(rows.last().getByText("E2E_OK_107", { exact: true })).toBeVisible()
    await page.locator(`[data-session-tab="${sessionID}"]`).click()
    await expect(editor).toHaveText("Keep the original draft")
    await expect(rows).toHaveCount(3)
    await expect(row).toContainText("Revise E2E_OK_102")
  } finally {
    await sdk.session.delete({ sessionID: id })
  }
})
