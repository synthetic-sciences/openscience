import { test, expect } from "./fixtures"
import { createSdk, openSettings, promptSelector } from "./utils"

test("selects a Drive item and opens its cited revision, with changed and revoked states", async ({ page }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "Uses the isolated deterministic model.")
  const project = (await createSdk().global.project.create({ name: "Drive citations" })).data!
  const sdk = createSdk(project.worktree)
  const session = (await sdk.session.create({ title: "Shared source" })).data!
  const selection = "4c6fd460-e57a-416a-8621-46b7eb8430d5"
  const source = {
    id: "source_123",
    selection,
    title: "Shared measurements",
    mime: "application/vnd.google-apps.document",
    version: "7",
    url: "https://drive.google.com/open?id=source_123",
    upstreamAccess: "read",
    checked: 1000,
  }
  const state = { selected: false, version: "7", readable: true }
  await page.route(/\/project\/current\/drive(?:\/|\?|$)/, (route) => {
    const request = route.request(),
      url = new URL(request.url())
    if (url.pathname.endsWith("/content")) {
      if (!state.readable)
        return route.fulfill({ status: 403, json: { message: "Google Drive no longer grants access to this item." } })
      if (url.searchParams.get("version") !== state.version)
        return route.fulfill({
          status: 409,
          json: { message: "The citation used Drive version 7. The current version is 8." },
        })
      return route.fulfill({
        body: "Three measurements exceeded the threshold.",
        headers: {
          "content-type": "application/octet-stream",
          "x-drive-mime": "text/plain",
          "x-drive-sha256": "a".repeat(64),
          "access-control-expose-headers": "X-Drive-Mime, X-Drive-SHA256",
        },
      })
    }
    if (request.method() === "POST") {
      state.selected = true
      return route.fulfill({ json: source })
    }
    return route.fulfill({ json: state.selected ? [source] : [] })
  })
  try {
    const reply = (
      await sdk.session.prompt({
        sessionID: session.id,
        model: { providerID: "e2e", modelID: "echo" },
        parts: [{ type: "text", text: "Describe the measurements." }],
      })
    ).data!
    const text = reply.parts.find((p) => p.type === "text")!
    await sdk.part.update({
      sessionID: session.id,
      messageID: reply.info.id,
      partID: text.id,
      part: { ...text, type: "text", text: "See the [shared source](#drive-" + selection + "-7)." },
    })
    await page.goto("/" + project.id + "/session/" + session.id)
    await expect(page.locator(promptSelector)).toBeVisible()
    const settings = await openSettings(page)
    await settings.getByRole("button", { name: "Workspaces", exact: true }).click()
    await settings.getByLabel("Drive file URL or ID").fill(source.url)
    await settings.getByRole("button", { name: "Connect file", exact: true }).click()
    await expect(settings.getByText(source.title, { exact: true })).toBeVisible()
    await settings.getByRole("button", { name: "Close", exact: true }).click()
    await page.getByRole("link", { name: "shared source" }).click()
    const dialog = page.getByRole("dialog", { name: "Drive source" })
    await expect(dialog.getByText("Three measurements exceeded the threshold.")).toBeVisible()
    await expect(dialog.getByRole("link", { name: "Open in Google Drive" })).toHaveAttribute("href", source.url)
    state.version = "8"
    await page.reload()
    await expect(dialog.getByRole("alert")).toContainText("current version is 8")
    state.readable = false
    await page.reload()
    await expect(dialog.getByRole("alert")).toContainText("no longer grants access")
  } finally {
    await sdk.project.update({ projectID: project.id, archived: true })
  }
})
