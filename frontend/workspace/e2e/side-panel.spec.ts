import { test, expect } from "./fixtures"
import { promptSelector } from "./utils"
import { sideChatID } from "../src/atlas/side-chat"

test("the side panel opens a unified diff and switches tabs without duplicates", async ({ page, openSession }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/session/*/diff**", (route) =>
    route.fulfill({
      json: [
        {
          file: "notes.md",
          before: "original passage\n",
          after: "revised passage\n",
          additions: 1,
          deletions: 1,
        },
      ],
    }),
  )
  await openSession()
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  const menu = page.getByRole("menu").filter({ has: page.getByRole("menuitem", { name: /^Changes/ }) })
  await expect(menu.getByRole("menuitem", { name: /^Browser/ })).toHaveCount(0)
  await menu.getByRole("menuitem", { name: /^Changes/ }).click()
  const changes = page.getByRole("region", { name: "Conversation changes" })
  const file = changes.getByRole("button", { name: "Review changes to notes.md" })
  await file.click()
  await expect(file).toHaveAttribute("aria-expanded", "true")
  await expect(changes.getByText("revised passage", { exact: false }).first()).toBeVisible()
  const add = page.getByRole("button", { name: "Add side tab" })
  await add.click()
  await menu.getByRole("menuitem", { name: /^Files/ }).click()
  const tabs = page.getByRole("tablist", { name: "Contextual work tabs" })
  const files = tabs.getByRole("tab", { name: "Files", exact: true })
  await expect(files).toHaveAttribute("aria-selected", "true")
  await files.press("ArrowLeft")
  await expect(tabs.getByRole("tab", { name: "Changes", exact: true })).toBeFocused()
  await add.click()
  await menu.getByRole("menuitem", { name: /^Changes/ }).click()
  await expect(tabs.getByRole("tab")).toHaveCount(2)
  await expect(changes).toBeVisible()

  await page.setViewportSize({ width: 390, height: 800 })
  await add.click()
  await expect(menu).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(menu).toBeHidden()
  await expect(add).toBeFocused()
  await expect(changes).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(changes).toBeHidden()
  expect(errors).toEqual([])
})

test("side chat keeps its own model turn and draft when switching views and reloading", async ({
  page,
  sdk,
  openSession,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the deterministic local model")
  const primary = await openSession()
  const side = sideChatID(primary)!
  try {
    const main = page.locator(promptSelector).first()
    await main.click()
    await page.keyboard.type("Unsent main draft")
    await page.keyboard.press("ControlOrMeta+;")
    const chat = page.getByRole("region", { name: "Side chat", exact: true })
    const field = chat.getByRole("textbox", { name: "Message side chat" })
    await expect(field).toBeFocused()
    await field.fill("Keep this draft")
    await page.getByRole("button", { name: "Add side tab" }).click()
    await page.getByRole("menuitem", { name: /^Background tasks/ }).click()
    await expect(page.getByRole("region", { name: "Background tasks" })).toBeVisible()
    const tabs = page.getByRole("tablist", { name: "Contextual work tabs" })
    await tabs.getByRole("tab", { name: "Side chat", exact: true }).click()
    await expect(field).toHaveValue("Keep this draft")
    await expect(field).toBeFocused()
    const token = "E2E_OK_" + Date.now()
    await field.fill("Reply with exactly: " + token)
    await page.route(
      "**/runtime/prompt*",
      async (route) => {
        await main.focus()
        await route.continue()
      },
      { times: 1 },
    )
    await field.press("Enter")
    const reply = chat.locator('[data-role="assistant"]').filter({ hasText: token })
    await expect(reply).toBeVisible({ timeout: 20000 })
    await expect(main).toBeFocused()
    await expect(main).toContainText("Unsent main draft")
    await reply.locator(".side-chat__text").evaluate((body) => {
      const range = document.createRange()
      range.setStart(body.firstChild!, 0)
      range.setEnd(body.firstChild!, 6)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await reply.getByRole("button", { name: "Quote in main chat" }).click()
    await expect(main).toBeFocused()
    await expect(main).toContainText("Unsent main draft")
    await expect(main).toContainText("> E2E_OK")
    await expect(main).not.toContainText(token)
    await page.setViewportSize({ width: 390, height: 800 })
    await reply.getByRole("button", { name: "Quote in main chat" }).click()
    await expect(chat).toBeHidden()
    await expect(main).toBeFocused()
    await expect(main).toContainText("> " + token)
    await page.keyboard.press("ControlOrMeta+;")
    await expect(reply).toBeVisible()
    expect((await sdk.session.messages({ sessionID: primary })).data).toHaveLength(0)
    await page.reload()
    await expect(reply).toBeVisible()
    await expect(page).toHaveURL(new RegExp("/session/" + primary))
    await page.setViewportSize({ width: 390, height: 800 })
    await chat.getByRole("button", { name: "Open full chat" }).click()
    await expect(page).toHaveURL(new RegExp("/session/" + side))
    await expect(chat).toBeHidden()
  } finally {
    await sdk.session.delete({ sessionID: side }).catch(() => undefined)
  }
})

test("the task list shows this conversation’s agents and opens their session", async ({ page, sdk, openSession }) => {
  const id = await openSession()
  const task = await sdk.session.create({ parentID: id, title: "Check the latest references" }).then((r) => r.data)
  if (!task) throw new Error("No child session")
  try {
    await page.getByRole("button", { name: "Open side panel", exact: true }).click()
    await page.getByRole("menuitem", { name: /^Background tasks/ }).click()
    const tasks = page.getByRole("region", { name: "Background tasks" })
    const finished = tasks.getByRole("button", { name: /Finished.*1/ })
    await expect(finished).toBeVisible()
    if ((await finished.getAttribute("aria-expanded")) === "false") await finished.click()
    await page.setViewportSize({ width: 390, height: 800 })
    await expect(page.getByRole("dialog").filter({ has: tasks })).toBeVisible()
    await tasks.getByRole("button", { name: /Open task Check the latest references/ }).click()
    await expect(page).toHaveURL(new RegExp("/session/" + task.id))
    await expect(tasks).toBeHidden()
  } finally {
    await sdk.session.delete({ sessionID: task.id }).catch(() => undefined)
  }
})
