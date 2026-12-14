import { test, expect } from "./fixtures"

test("sidebar keeps recent sessions visible without a permanent search field", async ({ page, sdk, gotoSession }) => {
  const stamp = Date.now()
  const oneTitle = `e2e sidebar search alpha ${stamp}`
  const twoTitle = `e2e sidebar search beta ${stamp}`
  const one = await sdk.session.create({ title: oneTitle }).then((r) => r.data)
  const two = await sdk.session.create({ title: twoTitle }).then((r) => r.data)

  if (!one?.id) throw new Error("Session create did not return an id")
  if (!two?.id) throw new Error("Session create did not return an id")

  try {
    await gotoSession(one.id)

    const sidebar = page.locator(".session-sidebar")
    await expect(sidebar).toBeVisible()
    await expect(sidebar.getByRole("button", { name: "New chat" })).toBeVisible()
    await expect(sidebar.getByPlaceholder("Search sessions")).toHaveCount(0)
    await expect(sidebar.getByRole("tablist")).toHaveCount(0)
    await expect(sidebar.getByRole("button", { name: oneTitle, exact: true })).toBeVisible()
    await expect(sidebar.getByRole("button", { name: twoTitle, exact: true })).toBeVisible()
    const more = sidebar.getByRole("button", { name: "More workspace tools" })
    const compute = page.getByRole("menuitem", { name: "Compute" })
    await expect(compute).toBeHidden()
    await more.press("Enter")
    await expect(compute).toBeFocused()
    await page.keyboard.press("ArrowDown")
    await expect(page.getByRole("menuitem", { name: "Autoresearch" })).toBeFocused()
    await expect(page.getByRole("menuitem", { name: "Import chat" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(more).toBeFocused()
    await expect(compute).toBeHidden()
    await expect(sidebar.getByRole("button", { name: "Open project terminal" })).toBeVisible()
    await expect(sidebar.getByRole("button", { name: "Customize OpenScience" })).toBeVisible()

    const toggle = sidebar.getByRole("button", { name: "Filter sessions", exact: true })
    const filter = sidebar.getByRole("searchbox", { name: "Filter sessions by title" })
    await toggle.click()
    await expect(filter).toBeFocused()
    await filter.fill("no matching chat " + stamp)
    await expect(sidebar.getByRole("status")).toHaveText("No matching sessions")
    await filter.press("Escape")
    await expect(toggle).toBeFocused()
    await toggle.press("Enter")
    await filter.fill(twoTitle.toUpperCase())
    await expect(sidebar.getByRole("button", { name: oneTitle, exact: true })).toHaveCount(0)
    await filter.press("ArrowDown")
    await expect(sidebar.getByRole("button", { name: twoTitle, exact: true })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(sidebar.getByRole("button", { name: twoTitle, exact: true })).toHaveAttribute("aria-current", "page")
    await expect(filter).toHaveCount(0)
    await expect(sidebar.getByRole("button", { name: oneTitle, exact: true })).toBeVisible()
  } finally {
    await sdk.session.delete({ sessionID: one.id }).catch(() => undefined)
    await sdk.session.delete({ sessionID: two.id }).catch(() => undefined)
  }
})

test("a menu handoff leaves the conversation import dialog in control", async ({ page, openSession }) => {
  await page.route("**/session/import/claude*", (route) => route.fulfill({ json: [] }))
  await openSession()
  const more = page.getByRole("button", { name: "More workspace tools" })
  await more.click()
  await page.getByRole("menuitem", { name: "Import chat" }).click()
  const dialog = page.getByRole("dialog", { name: "Import a conversation" })
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Tab")
  await expect(dialog.locator(":focus")).toHaveCount(1)
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await expect(more).toBeFocused()
  await page.setViewportSize({ width: 390, height: 844 })
  const toggle = page.getByRole("button", { name: "Show sessions" })
  await toggle.click()
  await more.click()
  await page.getByRole("menuitem", { name: "Import chat" }).click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(toggle).toBeFocused()
})

test.describe("mobile workspace", () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test("sessions open as a drawer instead of squeezing the active pane", async ({ page, gotoSession }) => {
    await gotoSession()

    const sidebar = page.locator(".session-sidebar")
    await expect(sidebar).toHaveAttribute("data-mobile-open", "false")

    await page.getByRole("button", { name: "Show sessions" }).click()
    await expect(sidebar).toHaveAttribute("data-mobile-open", "true")
    await expect(sidebar.getByRole("button", { name: "New chat" })).toBeVisible()

    // The backdrop button spans the full viewport behind the drawer, so a
    // centered click lands on the drawer that covers it. Dispatch the click on
    // the backdrop element directly to exercise its close handler.
    await page.locator(".session-sidebar-backdrop").dispatchEvent("click")
    await expect(sidebar).toHaveAttribute("data-mobile-open", "false")
  })
})
