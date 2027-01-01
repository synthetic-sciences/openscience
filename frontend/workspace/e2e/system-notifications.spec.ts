import { expect, test } from "./fixtures"
import { openSettings, sessionHeading, plainEventStream } from "./utils"

// Exercise the app's real event and settings flows while keeping alerts off the host's lock screen.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const received: Array<{ title: string; body?: string }> = []
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: class {
        static permission = "granted"
        onclick?: () => void
        constructor(title: string, options?: NotificationOptions) {
          received.push({ title, body: options?.body })
          document.body.dataset.alerts = JSON.stringify(received)
          window.addEventListener("notification-click-" + title, () => this.onclick?.(), { once: true })
        }
        close() {}
      },
    })
  })
})

test("notification preferences are private by default, testable in the foreground and explain denied OS access", async ({
  page,
  gotoSession,
}) => {
  await gotoSession()
  const dialog = await openSettings(page)
  await expect(dialog.getByRole("switch", { name: "Show names in alerts" })).not.toBeChecked()
  await expect(dialog.getByRole("switch", { name: "Approvals and questions" })).toBeChecked()
  const send = dialog.getByRole("button", { name: "Send test" })
  await send.click()
  await expect(dialog.getByRole("status").filter({ hasText: "Sent to the system" })).toBeVisible()
  await expect(page.locator("body")).toHaveAttribute("data-alerts", /This is a test notification/)
  await page.evaluate(() => Object.defineProperty(Notification, "permission", { value: "denied" }))
  await send.click()
  await expect(dialog.getByRole("status").filter({ hasText: "Notifications are blocked" })).toBeVisible()
})

test("background questions, approvals and completed tasks give private alerts that reopen their conversation", async ({
  page,
  directory,
  slug,
  sdk,
  gotoSession,
}) => {
  const session = (await sdk.session.create({ title: "Private project details" })).data!
  const sessionID = session.id
  const events = [
    {
      type: "question.asked",
      properties: {
        sessionID,
        id: "que_reply",
        questions: [
          { header: "Do more?", question: "Private text", options: [{ label: "Yes", description: "Continue" }] },
        ],
      },
    },
    {
      type: "permission.asked",
      properties: {
        sessionID,
        id: "per_reply",
        permission: "edit",
        patterns: ["secret-path"],
        metadata: {},
        always: [],
      },
    },
    { type: "session.idle", properties: { sessionID } },
  ]
  const gate = Promise.withResolvers<void>()
  await plainEventStream(page)
  await page.route(
    "**/global/event",
    async (route) => {
      await gate.promise
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: events.map((payload) => "data: " + JSON.stringify({ directory, payload }) + "\n\n").join(""),
      })
    },
    { times: 1 },
  )
  try {
    await gotoSession()
    await expect(page.getByText("Private project details", { exact: true }).first()).toBeVisible()
    await page.evaluate(() => Object.defineProperty(document, "hasFocus", { value: () => false }))
    gate.resolve()
    const list = page.locator("body")
    await expect(list).toHaveAttribute("data-alerts", /Response ready/)
    const alerts = JSON.parse((await list.getAttribute("data-alerts"))!)
    expect(alerts).toEqual([
      { title: "Question", body: "" },
      { title: "Permission required", body: "" },
      { title: "Response ready", body: "" },
    ])
    await page.evaluate(() => window.dispatchEvent(new Event("notification-click-Question")))
    await expect(page).toHaveURL(new RegExp("/" + slug + "/session/" + sessionID + "$"))
    await expect(sessionHeading(page, "Private project details")).toBeVisible()
    await page.goto("/")
  } finally {
    gate.resolve()
    await sdk.session.delete({ sessionID })
  }
})
