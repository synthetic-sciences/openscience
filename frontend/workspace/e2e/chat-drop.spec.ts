import type { Locator, Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, test } from "./fixtures"
import { openWorkspaceFile, promptSelector } from "./utils"

const fixture = (name: string) => fileURLToPath(new URL("./science/" + name, import.meta.url))

// Chromium delivers real disk-backed File objects, including the protected
// data store during dragover. No picker or synthetic DOM drop is involved.
async function drop(page: Page, target: Locator, names: string[], accepted = true) {
  const box = await target.boundingBox()
  if (!box) throw new Error("Drop target has no bounds")
  const session = await page.context().newCDPSession(page)
  const drag = {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
    data: { items: [], files: names.map(fixture), dragOperationsMask: 1 },
  }
  try {
    await session.send("Input.dispatchDragEvent", { type: "dragEnter", ...drag })
    await session.send("Input.dispatchDragEvent", { type: "dragOver", ...drag })
    await expect(page.getByText("Drop files to attach", { exact: true })).toBeVisible({ visible: accepted })
    await session.send("Input.dispatchDragEvent", { type: "drop", ...drag })
    await expect(page.locator(".workspace-composer__dropzone")).toHaveCount(0)
  } finally {
    await session.detach()
  }
}

test("external files dropped onto the conversation append in order and keep draft bytes local", async ({
  page,
  openSession,
  sdk,
}) => {
  const sessionID = await openSession()
  const editor = page.locator(promptSelector)
  await editor.fill("Review the two reports")
  const files = page.getByLabel("Attached files")
  await drop(page, editor, ["manuscript.md"])
  await expect(files.getByText("manuscript.md", { exact: true })).toBeVisible()
  const conversation = page.getByRole("region", { name: "Start a session" })
  await drop(page, conversation, ["review-report.md", "manuscript-figure.svg", "alignment.fasta"])
  await expect(page.getByText("File not attached", { exact: true })).toBeVisible()
  const names = ["manuscript.md", "review-report.md", "alignment.fasta"]
  await expect(files.getByRole("link")).toHaveCount(names.length)
  for (const [index, name] of names.entries()) {
    const link = files.getByRole("link").nth(index)
    await expect(link).toHaveAccessibleName("Open " + name)
    const href = await link.getAttribute("href")
    expect(href?.split(",")[1]).toBe((await readFile(fixture(name))).toString("base64"))
  }
  await expect(editor).toHaveText("Review the two reports")
  expect((await sdk.session.messages({ sessionID })).data).toEqual([])
})

test("files still loading when the user changes chats cannot enter the next draft", async ({ page, openSession }) => {
  const title = "Target draft " + Date.now()
  const target = await openSession(title)
  const editor = page.locator(promptSelector)
  await editor.fill("Keep this message")
  await openSession()
  await expect(editor).toBeEmpty()
  const button = page.getByRole("button", { name: title, exact: true })
  await expect(button).toBeVisible()
  // Switch after the drop handler starts the first FileReader but before
  // its asynchronous load event. Both chats use their own normal UI.
  await button.evaluate((node) => window.addEventListener("drop", () => node.click(), { once: true }))
  await drop(page, editor, ["manuscript.md", "alignment.fasta"])
  await expect(page).toHaveURL(new RegExp(target + "$"))
  await expect(editor).toHaveText("Keep this message")
  await expect(page.getByLabel("Attached files")).toHaveCount(0)
  await drop(page, editor, ["review-report.md"])
  const files = page.getByLabel("Attached files")
  await expect(files).toContainText("review-report.md")
  await expect(files.getByRole("link")).toHaveCount(1)
  await expect(editor).toHaveText("Keep this message")
})

test("a real selected document passage dropped into the conversation quotes its source and preserves files", async ({
  page,
  openSession,
}) => {
  await openSession()
  const editor = page.locator(promptSelector)
  await editor.fill("My draft")
  await drop(page, editor, ["manuscript.md"])
  // Load the image above the paragraph late, as on a slow project connection.
  const image = Promise.withResolvers<void>()
  await page.route(/\/file\/raw\?.*wordmark\.svg\b/i, async (route) => {
    await image.promise
    await route.continue()
  })
  await openWorkspaceFile(page, "README.md")
  const view = page.locator('[data-component="file-view"]:visible')
  const text = "The open-source AI workbench for scientific research."
  const paragraph = view.getByText(text, { exact: true })
  const logo = view.getByRole("img", { name: "OpenScience", exact: true })
  const tools = page.getByRole("group", { name: "Selected text", exact: true })
  const aligned = () =>
    tools.evaluate((node) => {
      const gap =
        document.getSelection()!.getRangeAt(0).getBoundingClientRect().top - node.getBoundingClientRect().bottom
      return gap >= 0 && gap < 16
    })
  try {
    await paragraph.selectText()
    await expect(page.getByRole("button", { name: "Ask OpenScience", exact: true })).toBeVisible()
    await expect(logo).toHaveJSProperty("complete", false)
    await expect.poll(aligned).toBe(true)
  } finally {
    image.resolve()
  }
  await logo.evaluate((node) => (node as HTMLImageElement).decode())
  await expect.poll(aligned).toBe(true)
  const range = await paragraph.evaluate(() => {
    const rect = document.getSelection()!.getRangeAt(0).getClientRects()[0]!
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })
  const zone = await page.getByRole("region", { name: "Start a session" }).boundingBox()
  if (!zone) throw new Error("Chat is not visible")
  await page.mouse.move(range.x, range.y)
  await page.mouse.down()
  // macOS Chromium extends the selection if a drag begins inside its text-drag delay.
  await page.waitForTimeout(300)
  await page.mouse.move(range.x - 10, range.y, { steps: 4 })
  await page.mouse.move(zone.x + zone.width / 2, zone.y + zone.height / 2, { steps: 12 })
  await expect(page.getByText("Drop text to quote", { exact: true })).toBeVisible()
  await page.mouse.up()
  await expect(editor).toContainText("My draft")
  await expect(editor).toContainText("> README.md")
  await expect(editor).toContainText("> " + text)
  await expect(page.getByLabel("Attached files")).toContainText("manuscript.md")
  await drop(page, paragraph, ["review-report.md"], false)
  await expect(page.getByLabel("Attached files").getByRole("link")).toHaveCount(1)
  await expect(paragraph).toBeVisible()
})
