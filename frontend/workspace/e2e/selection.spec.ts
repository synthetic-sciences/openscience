import { expect, test } from "./fixtures"
import { openWorkspaceFile } from "./utils"

test("a passage goes into the unsent message with its source and preserves previous text", async ({
  page,
  openSession,
}) => {
  await openSession()
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Read this")
  await openWorkspaceFile(page, "README.md")
  const target = page
    .locator('[data-component="file-view"]:visible')
    .getByText("The open-source AI workbench for scientific research.", { exact: true })
  await target.selectText()
  const ask = page.getByRole("button", { name: "Ask OpenScience", exact: true })
  await expect(ask).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(ask).toHaveCount(0)
  await target.evaluate((el) => window.getSelection()?.removeAllRanges())
  await target.selectText()
  await ask.click()
  await expect(editor).toBeFocused()
  await expect(editor).toContainText("Read this")
  await expect(editor).toContainText("> README.md")
  await expect(editor).toContainText("> The open-source AI workbench for scientific research.")
})

test("drop only plain text into the composer, never execute commands or replace attachments", async ({
  page,
  openSession,
}) => {
  await openSession()
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Show")
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") })
  await expect(page.getByLabel("Attached files")).toContainText("note.txt")
  await editor.evaluate((el) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.setData("text/plain", "/plan\n@file")
    dataTransfer.setData("text/html", "<b>markup</b>")
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }))
  })
  await expect(editor).toContainText("Show")
  await expect(editor).toContainText("> /plan")
  await expect(editor).toContainText("> @file")
  await expect(editor).not.toContainText("markup")
  await expect(page.getByLabel("Attached files")).toContainText("note.txt")
})

test("PDF highlights attach to a page, survive zoom and allow editing, quoting and removal", async ({
  page,
  openSession,
}) => {
  await openSession()
  await openWorkspaceFile(page, "backend/cli/skills/core/ml-paper-writing/assets/templates/icml2026/icml_numpapers.pdf")
  const viewer = page.locator('[data-component="science-pdf"]')
  const target = viewer.locator(".pdf-viewer-text span").filter({ hasText: /\w{3}/ }).first()
  await expect(target).toBeVisible({ timeout: 30_000 })
  const text = await target.innerText()
  await target.selectText()
  await page.getByRole("button", { name: "Highlight and add note" }).click()
  await viewer.getByLabel("Note", { exact: true }).fill("Check this")
  await viewer.getByRole("button", { name: "Save highlight" }).click()
  const pin = viewer.getByRole("button", { name: "Edit highlight on page 1" })
  await expect(pin).toHaveAttribute("title", "Check this")
  await target.selectText()
  await page.getByRole("button", { name: "Highlight and add note" }).click()
  await viewer.getByLabel("Note", { exact: true }).fill("Compare with figure 2")
  await viewer.getByRole("button", { name: "Save highlight" }).click()
  await expect(pin).toHaveCount(2)
  const separate = () =>
    pin.evaluateAll((items) => {
      if (items.length !== 2) return false
      const [first, second] = items.map((item) => item.getBoundingClientRect())
      return first.bottom <= second.top || second.bottom <= first.top
    })
  await expect.poll(separate).toBe(true)
  await page.getByRole("button", { name: "Zoom in", exact: true }).click()
  await expect.poll(separate).toBe(true)
  await pin.last().click()
  await expect(viewer.getByLabel("Note", { exact: true })).toHaveValue("Compare with figure 2")
  await viewer.getByRole("button", { name: "Remove", exact: true }).click()
  await expect(pin).toHaveCount(1)
  await pin.click()
  await expect(viewer.getByLabel("Note", { exact: true })).toHaveValue("Check this")
  await viewer.getByRole("button", { name: "Remove", exact: true }).click()
  await expect(pin).toHaveCount(0)
  await target.selectText()
  await page.getByRole("button", { name: "Ask OpenScience", exact: true }).click()
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toContainText("icml_numpapers.pdf, p. 1")
  await expect(editor).toContainText(text.trim())
})
