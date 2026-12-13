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
  const title = "Compare observation times"
  const primary = await openSession(title)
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
    const row = page.locator(".session-sidebar__session").filter({ hasText: "Side chat · " + title })
    await expect(row).toBeVisible()
    await expect(row).not.toContainText("Unread")
    expect((await sdk.session.get({ sessionID: side })).data?.title).toBe("Side chat")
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

test("side chat tracks unread replies while hidden and respects a custom name", async ({ page, sdk, openSession }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the deterministic local model")
  const primary = await openSession("Field notes")
  const id = sideChatID(primary)!
  await sdk.session.create({ id, workspace: "isolated", title: "Side chat · " + primary.slice(-6) })
  try {
    const send = (text: string) =>
      sdk.session.prompt({
        sessionID: id,
        model: { providerID: "e2e", modelID: "echo" },
        parts: [{ type: "text", text }],
      })
    const row = page.locator(".session-sidebar__session").filter({ hasText: "Side chat · Field notes" })
    await send("E2E_OK_37512")
    await expect(row).toContainText("Unread")
    await page.keyboard.press("ControlOrMeta+;")
    const chat = page.getByRole("region", { name: "Side chat", exact: true })
    await expect(chat.locator('[data-role="assistant"]')).toContainText("E2E_OK_37512")
    await expect(row).not.toContainText("Unread")
    await page.getByRole("button", { name: "Add side tab" }).click()
    await page.getByRole("menuitem", { name: /^Changes/ }).click()
    await expect(chat).toBeHidden()
    await expect(row).not.toContainText("Unread")
    await send("E2E_OK_37513")
    await expect(row).toContainText("Unread")
    await page.keyboard.press("ControlOrMeta+;")
    await expect(chat.locator('[data-role="assistant"]').last()).toContainText("E2E_OK_37513")
    await expect(row).not.toContainText("Unread")
    await sdk.session.update({ sessionID: id, title: "Timing notes" })
    await expect(page.getByRole("button", { name: "Timing notes", exact: true })).toBeVisible()
    await expect(row).toHaveCount(0)
  } finally {
    await sdk.session.delete({ sessionID: id }).catch(() => undefined)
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

test("a new background task starts one real worker and leaves the main draft alone", async ({
  page,
  sdk,
  openSession,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the deterministic local model")
  const id = await openSession()
  const main = page.locator(promptSelector).first()
  await main.click()
  await page.keyboard.type("Keep this note")
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  await page.getByRole("menuitem", { name: /^Background tasks/ }).click()
  const panel = page.getByRole("region", { name: "Background tasks" })
  const start = panel.getByRole("button", { name: "New task", exact: true })
  await start.click()
  const brief = panel.getByRole("textbox", { name: "Task brief" })
  const button = panel.getByRole("button", { name: "Start task", exact: true })
  await expect(brief).toBeFocused()
  await expect(button).toBeDisabled()
  await panel.getByRole("combobox", { name: "Worker" }).selectOption("explore")
  const text = "Review sample notes E2E_OK_" + Date.now()
  await brief.fill(text)
  await page.setViewportSize({ width: 390, height: 800 })
  await page.getByRole("button", { name: "Back to conversation", exact: true }).click()
  await expect(brief).toBeHidden()
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  await page.getByRole("menuitem", { name: /^Background tasks/ }).click()
  await expect(brief).toHaveValue(text)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole("button", { name: "Add side tab" }).click()
  await page.getByRole("menuitem", { name: /^Changes/ }).click()
  await expect(brief).toBeHidden()
  await page.getByRole("tab", { name: "Background tasks", exact: true }).click()
  await expect(brief).toHaveValue(text)
  await brief.press("Escape")
  await expect(start).toBeFocused()
  await start.click()
  await expect(brief).toHaveValue(text)
  const response = page.waitForResponse((r) => r.url().includes("/runtime/prompt") && r.request().method() === "POST")
  await button.click()
  expect((await response).status()).toBe(202)
  await expect(brief).toBeHidden()
  await expect
    .poll(async () => (await sdk.session.children({ sessionID: id })).data?.length, { timeout: 15000 })
    .toBe(1)
  await expect(main).toContainText("Keep this note")
  const finished = panel.getByRole("button", { name: /Finished.*1/ })
  await expect(finished).toBeVisible({ timeout: 20000 })
  if ((await finished.getAttribute("aria-expanded")) === "false") await finished.click()
  await expect(panel.getByRole("button", { name: "Open task " + text, exact: true })).toBeVisible()
  const children = (await sdk.session.children({ sessionID: id })).data!
  expect(children).toHaveLength(1)
  expect(children[0].title).toBe(text)
  await expect
    .poll(async () =>
      (await sdk.session.messages({ sessionID: children[0].id })).data?.some(
        (m) => m.info.role === "assistant" && m.info.finish === "stop",
      ),
    )
    .toBe(true)
  await expect
    .poll(
      async () => {
        const turns = (await sdk.session.messages({ sessionID: id })).data ?? []
        const last = turns.at(-1)?.info
        return (
          turns.filter((turn) => turn.info.role === "assistant").length >= 2 &&
          last?.role === "assistant" &&
          last.finish === "stop"
        )
      },
      { timeout: 15000 },
    )
    .toBe(true)
  await expect(main).toContainText("Keep this note")
})

test("a server without direct background tasks cannot turn a brief into a normal prompt", async ({
  page,
  openSession,
}) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "requires the deterministic local model")
  await openSession()
  let prompts = 0
  await page.route("**/runtime/capabilities*", (route) => route.fulfill({ json: {} }))
  await page.route("**/runtime/prompt*", (route) => {
    prompts++
    return route.abort()
  })
  await page.getByRole("button", { name: "Open side panel", exact: true }).click()
  await page.getByRole("menuitem", { name: /^Background tasks/ }).click()
  const panel = page.getByRole("region", { name: "Background tasks" })
  await panel.getByRole("button", { name: "New task", exact: true }).click()
  const brief = panel.getByRole("textbox", { name: "Task brief" })
  await brief.fill("Hold for a supported server")
  await expect(panel.getByRole("button", { name: "Start task" })).toBeEnabled()
  await brief.press("Control+Enter")
  await expect(panel.getByRole("alert")).toContainText("Update the connected server")
  await expect(brief).toHaveValue("Hold for a supported server")
  expect(prompts).toBe(0)
})
