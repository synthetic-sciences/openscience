import { test, expect } from "./fixtures"
import { promptSelector, sessionHeading } from "./utils"

function isSessionResponse(response: import("@playwright/test").Response, method: string, sessionID?: string) {
  const path = new URL(response.url()).pathname.replace(/\/$/, "")
  const suffix = sessionID ? `/session/${sessionID}` : "/session"
  return response.request().method() === method && path.endsWith(suffix)
}

test("can open an existing session and type into the prompt", async ({ page, sdk, gotoSession }) => {
  const title = `e2e smoke ${Date.now()}`
  const created = await sdk.session.create({ title }).then((r) => r.data)

  if (!created?.id) throw new Error("Session create did not return an id")
  const sessionID = created.id

  try {
    await gotoSession(sessionID)

    const prompt = page.locator(promptSelector)
    await prompt.click()
    await page.keyboard.type("hello from e2e")
    await expect(prompt).toContainText("hello from e2e")
  } finally {
    await sdk.session.delete({ sessionID }).catch(() => undefined)
  }
})

test("session heading rename persists through the real session API", async ({ page, sdk, gotoSession }) => {
  const title = `e2e heading ${Date.now()}`
  const renamed = `${title} refined`
  const created = await sdk.session.create({ title }).then((response) => response.data)
  if (!created?.id) throw new Error("Session create did not return an id")

  try {
    await gotoSession(created.id)

    // The heading re-mounts as the session's metadata settles after
    // navigation; F2 pressed across that re-render is lost, so enter editing
    // until the editor takes focus.
    const editor = page.getByRole("textbox", { name: "Session name", exact: true })
    await expect(async () => {
      await sessionHeading(page, title).focus()
      await sessionHeading(page, title).press("F2")
      await expect(editor).toBeFocused({ timeout: 1_500 })
    }).toPass({ timeout: 15_000 })
    await editor.fill(renamed)
    const responsePromise = page.waitForResponse((response) => isSessionResponse(response, "PATCH", created.id))
    await editor.press("Enter")
    expect((await responsePromise).ok()).toBe(true)

    await expect(sessionHeading(page, renamed)).toBeVisible()
    await expect(page.getByRole("complementary").getByRole("button", { name: renamed, exact: true })).toBeVisible()
    await expect
      .poll(async () => (await sdk.session.list()).data?.find((session) => session.id === created.id)?.title)
      .toBe(renamed)
  } finally {
    await sdk.session.delete({ sessionID: created.id }).catch(() => undefined)
  }
})

test("research effort persists without changing the model", async ({ page, openSession }) => {
  await openSession()

  const model = page.locator("[data-model-settings-trigger]")
  const selected = await model.getAttribute("aria-label")
  const trigger = page.locator("[data-model-effort-chip]")
  const popover = page.locator('[data-model-settings-popover][data-model-popover-kind="effort"]')

  await trigger.click()
  const high = popover.locator('[data-model-option="effort"][data-model-option-id="high"]')
  await high.click()
  await page.keyboard.press("Escape")
  await expect(trigger).toContainText("High")

  await trigger.click()
  await expect(high).toHaveAttribute("aria-checked", "true")
  await page.keyboard.press("Escape")

  await expect(model).toHaveAttribute("aria-label", selected ?? "")
})

test("session lifecycle works through the sidebar UI", async ({ page, slug, sdk, gotoSession, openSession }) => {
  const renamedTitle = `e2e ui lifecycle ${Date.now()}`
  let sessionID: string | undefined

  try {
    await openSession()

    const newResearch = page.getByRole("button", { name: "New chat", exact: true })
    const sidebar = page.getByRole("complementary").filter({ has: newResearch })
    const rows = sidebar.locator(".session-sidebar__session")
    await expect(sidebar).toBeVisible()
    const baselineCount = await rows.count()

    await newResearch.click()
    await expect(page).toHaveURL(new RegExp(`/${slug}/session/new(?:\\?|#|$)`))
    await expect(rows).toHaveCount(baselineCount)

    // A unique seed title: earlier specs leave "New session" rows behind, and
    // a text filter on the default title would match those too.
    const created = await sdk.session
      .create({ title: `e2e ui lifecycle seed ${Date.now()}` })
      .then((response) => response.data)
    if (!created?.id || !created.title) throw new Error("Session create returned no id or title")
    sessionID = created.id
    await gotoSession(sessionID)
    await expect(rows).toHaveCount(baselineCount + 1)

    const originalRow = rows.filter({ hasText: created.title })
    await expect(originalRow).toHaveCount(1)

    // The list refreshes right after navigation; a double-click that lands
    // across a row re-render is lost, so open the editor until it appears.
    const editor = rows.locator("input")
    await expect(async () => {
      await originalRow.getByTitle("Double-click to rename").dblclick()
      await expect(editor).toBeVisible({ timeout: 1_500 })
    }).toPass({ timeout: 15_000 })
    await expect(editor).toHaveValue(created.title)
    await editor.fill(renamedTitle)
    const renameResponsePromise = page.waitForResponse((response) => isSessionResponse(response, "PATCH", sessionID))
    await editor.press("Enter")
    const renameResponse = await renameResponsePromise
    expect(renameResponse.ok()).toBe(true)

    const renamedRow = rows.filter({ hasText: renamedTitle })
    await expect(renamedRow).toHaveCount(1)
    await expect(rows.filter({ hasText: created.title })).toHaveCount(0)
    await expect(sessionHeading(page, renamedTitle)).toBeVisible()
    await expect(renamedRow.getByRole("button", { name: renamedTitle, exact: true })).toBeFocused()
    await expect(page).toHaveURL(new RegExp(`/${slug}/session/${sessionID}(?:\\?|#|$)`))

    await renamedRow.hover()
    const actions = renamedRow.getByRole("button", { name: `Session actions for ${renamedTitle}`, exact: true })
    await expect(actions).toBeVisible()
    await actions.click()
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click()
    const deleteButton = page.getByRole("button", { name: "Delete session", exact: true })
    await expect(deleteButton).toBeVisible()
    const deleteResponsePromise = page.waitForResponse((response) => isSessionResponse(response, "DELETE", sessionID))
    await deleteButton.click()
    const deleteResponse = await deleteResponsePromise
    expect(deleteResponse.ok()).toBe(true)

    await expect(renamedRow).toHaveCount(0)
    await expect(rows).toHaveCount(baselineCount)
    await expect(sessionHeading(page, renamedTitle)).toHaveCount(0)
    if (baselineCount === 0) {
      await expect(page).toHaveURL(new RegExp(`/${slug}/session/new(?:\\?|#|$)`))
    } else {
      await expect(page).not.toHaveURL(new RegExp(`/${slug}/session/${sessionID}(?:\\?|#|$)`))
    }
    await expect(page.locator(promptSelector)).toBeVisible()
    await expect
      .poll(async () => (await sdk.session.list()).data?.some((session) => session.id === sessionID) ?? false)
      .toBe(false)
  } finally {
    if (sessionID) await sdk.session.delete({ sessionID }).catch(() => undefined)
  }
})

test("opening project Compute from a new route keeps the draft route and surface open", async ({
  page,
  slug,
  sdk,
  openSession,
}) => {
  await openSession()
  await page.getByRole("button", { name: "New chat", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/${slug}/session/new(?:\\?|#|$)`))
  const before = (await sdk.session.list()).data?.length ?? 0

  await page.getByRole("button", { name: "More workspace tools" }).click()
  await page.getByRole("menuitem", { name: "Compute", exact: true }).click()

  await expect(page).toHaveURL(new RegExp(`/${slug}/session/new(?:\\?|#|$)`))
  await expect(page.getByRole("region", { name: "Compute", exact: true })).toBeVisible()
  await expect(page.getByRole("region", { name: "Project compute", exact: true })).toBeVisible()
  await expect.poll(async () => (await sdk.session.list()).data?.length ?? 0).toBe(before)
})

for (const action of ["menu", "rename"]) {
  test(
    "session " + action + " stays open when session details arrive after the list",
    async ({ page, openSession }) => {
      const requested = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      await page.route(/\/session(\?.*)?$/, async (route) => {
        if (route.request().method() !== "GET" || route.request().isNavigationRequest()) return route.continue()
        await requested.promise
        await route.continue()
      })
      await page.route(/\/session\/ses_[^/?]+(\?.*)?$/, async (route) => {
        if (route.request().method() !== "GET" || route.request().isNavigationRequest()) return route.continue()
        requested.resolve()
        const response = await route.fetch()
        const session = await response.json()
        await release.promise
        // A visible change confirms the sidebar applied the response before we check the control.
        await route.fulfill({ response, json: { ...session, time: { ...session.time, pinned: Date.now() } } })
      })

      const title = "Sidebar " + action
      const row = page.locator('.session-sidebar__session[data-active="true"]')
      const item = page.getByRole("menuitem", { name: "Publish task commit…" })
      const editor = row.getByRole("textbox", { name: "Rename session" })
      try {
        await openSession(title)
        await expect(row).toContainText(title)
        if (action === "menu") {
          await row.hover()
          await row.getByRole("button", { name: "Session actions for " + title }).click()
          await expect(item).toBeVisible()
        } else {
          await row.getByTitle("Double-click to rename").dblclick()
          await editor.fill("Unsaved draft")
        }
      } finally {
        requested.resolve()
        release.resolve()
      }
      await expect(row).toHaveAttribute("data-pinned", "true")
      if (action === "menu") await expect(item).toBeVisible()
      else {
        await expect(editor).toBeFocused()
        await expect(editor).toHaveValue("Unsaved draft")
      }
      await page.keyboard.press("Escape")
    },
  )
}
