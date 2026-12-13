import { expect, test } from "./fixtures"
import { openSettings } from "./utils"

test("ChatGPT profiles pair one device code with one callback and leave the active choice explicit", async ({
  page,
  gotoSession,
}) => {
  const legacy = { id: "default", label: "ChatGPT", type: "oauth", active: true }
  const added = { id: "4d29bb39-d076-4bd0-8a76-e39bd2298f57", label: "Work", type: "oauth", active: true }
  const saved = [legacy]
  const flowID = "2bc146dd-42de-4701-b2a9-d8c58cab013d"
  const callback = Promise.withResolvers<void>()
  const attempts: unknown[] = []
  await page.route("**/provider/openai-codex/profiles**", async (route) => {
    const request = route.request()
    if (request.method() === "GET") return route.fulfill({ json: saved })
    const id = new URL(request.url()).pathname.split("/").pop()
    const index = saved.findIndex((profile) => profile.id === id)
    expect(index).toBeGreaterThanOrEqual(0)
    if (request.method() === "DELETE") saved.splice(index, 1)
    else {
      expect(request.method()).toBe("POST")
      for (const profile of saved) profile.active = profile.id === id
    }
    return route.fulfill({ json: true })
  })
  await page.route("**/provider/openai-codex/oauth/authorize**", async (route) => {
    attempts.push(route.request().postDataJSON())
    return route.fulfill({
      json: {
        url: "https://auth.openai.com/codex/device",
        method: "auto",
        instructions: "Enter code: TEST-ONLY",
        flowID,
      },
    })
  })
  await page.route("**/provider/openai-codex/oauth/callback**", async (route) => {
    attempts.push(route.request().postDataJSON())
    await callback.promise
    legacy.active = false
    saved.unshift(added)
    return route.fulfill({ json: true })
  })
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const accounts = dialog.getByRole("region", { name: "ChatGPT accounts" })
  await expect(accounts.getByText("Original sign-in")).toBeVisible()
  await accounts.getByRole("button", { name: "Add account" }).click()
  await accounts.getByLabel("Profile name").fill("  chatgpt  ")
  await accounts.getByRole("button", { name: "Sign in with ChatGPT" }).click()
  await expect(accounts.getByRole("alert")).toContainText("already exists")
  expect(attempts).toHaveLength(0)
  await accounts.getByLabel("Profile name").fill("  Work ")
  await accounts.getByRole("button", { name: "Sign in with ChatGPT" }).click()
  await expect(accounts.getByText("Enter code: TEST-ONLY")).toBeVisible()
  await expect(accounts.getByRole("button", { name: "Open sign-in page" })).toBeVisible()
  callback.resolve()
  await expect(accounts.getByRole("listitem").filter({ hasText: "Work" })).toContainText("Active")
  await expect(accounts.getByText("Enter code: TEST-ONLY")).toHaveCount(0)
  expect(attempts).toEqual([
    { method: 1, label: "Work" },
    { method: 1, flowID },
  ])
  await accounts.getByRole("button", { name: "Use ChatGPT" }).click()
  await expect(accounts.getByRole("listitem").filter({ hasText: "Original sign-in" })).toContainText("Active")
  await accounts.getByRole("button", { name: "Remove ChatGPT" }).click()
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(accounts.getByText("Original sign-in")).toBeVisible()
  await accounts.getByRole("button", { name: "Remove ChatGPT" }).click()
  await page.getByRole("button", { name: "Remove profile", exact: true }).click()
  await expect(accounts.getByText("Original sign-in")).toHaveCount(0)
  await expect(accounts.getByText("Active", { exact: true })).toHaveCount(0)
  await expect(accounts.getByRole("button", { name: "Use Work" })).toBeVisible()
  await expect(accounts.getByRole("status")).toContainText("No active profile")
})

test("Anthropic profiles keep API keys out of notices and allow an endpoint-only update", async ({
  page,
  gotoSession,
}) => {
  const saves: unknown[] = []
  const key = "sk-ant-e2e-fixture"
  const endpoint = "https://gateway.example.test/v1"
  await page.route("**/provider/anthropic/profiles**", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({
        json:
          saves.length === 3
            ? [{ id: "6e8aaf00-c37c-4bc7-a828-1e79475822ba", label: "Personal", type: "api", active: true }]
            : [],
      })
    }
    saves.push(route.request().postDataJSON())
    if (saves.length === 2) return route.fulfill({ status: 400, json: { error: `request included ${key}` } })
    return route.fulfill({ json: true })
  })
  await page.route("**/auth/anthropic/connection**", async (route) => {
    saves.push(route.request().postDataJSON())
    return route.fulfill({ json: true })
  })
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const keys = dialog.getByRole("region", { name: "Anthropic API keys" })
  await keys.getByRole("button", { name: "Edit endpoint" }).click()
  await keys.getByLabel("Anthropic base URL").fill(endpoint)
  await keys.getByRole("button", { name: "Save endpoint" }).click()
  await expect(keys.getByText(`Endpoint: ${endpoint}`)).toBeVisible()
  await keys.getByRole("button", { name: "Add API key" }).click()
  await keys.getByLabel("Profile name").fill("Personal")
  const secret = keys.getByLabel("Anthropic API key", { exact: true })
  await expect(secret).toHaveAttribute("type", "password")
  await secret.fill(key)
  await keys.getByRole("button", { name: "Save and activate" }).click()
  await expect(keys.getByRole("alert")).toContainText("Could not save")
  await expect(keys).not.toContainText(key)
  await expect(secret).toHaveValue("")
  expect(saves).toEqual([{ baseURL: endpoint }, { label: "Personal", key }])
  await secret.fill("sk-ant-e2e-retry")
  await keys.getByRole("button", { name: "Save and activate" }).click()
  await expect(keys.getByRole("listitem").filter({ hasText: "Personal" })).toContainText("Active")
  await expect(secret).toHaveCount(0)
  await expect(keys.getByRole("alert")).toHaveCount(0)
})

test("disabled providers cannot receive local profiles", async ({ page, gotoSession, sdk }) => {
  test.skip(process.env.OPENSCIENCE_E2E_FAKE_MODEL !== "1", "The isolated server restricts provider connections.")
  const profiles = async () => (await sdk.provider.profiles({ providerID: "anthropic" })).data
  expect(await profiles()).toEqual([])
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const keys = dialog.getByRole("region", { name: "Anthropic API keys" })
  await keys.getByRole("button", { name: "Add API key" }).click()
  await keys.getByLabel("Profile name").fill("Personal")
  await keys.getByLabel("Anthropic API key", { exact: true }).fill("sk-ant-e2e-fixture")
  await keys.getByRole("button", { name: "Save and activate" }).click()
  await expect(keys.getByRole("alert")).toContainText("disabled by configuration")
  expect(await profiles()).toEqual([])
})

test("profile search reaches both connection sections on a phone", async ({ page, gotoSession }) => {
  await gotoSession()
  const dialog = await openSettings(page)
  await page.setViewportSize({ width: 390, height: 760 })
  const menu = dialog.locator(".settings-nav__mobile-trigger")
  const search = dialog.getByRole("searchbox", { name: "Find a setting" })
  for (const [term, name] of [
    ["Codex sign in", "ChatGPT accounts"],
    ["Claude key", "Anthropic API keys"],
  ] as const) {
    await menu.click()
    await search.fill(term)
    await search.press("Enter")
    const section = dialog.getByRole("region", { name })
    await expect(section).toBeFocused()
    await expect(section).toBeInViewport()
  }
  const buttons = await Promise.all(
    ["Add account", "Add API key", "Add key"].map((name) =>
      dialog.getByRole("button", { name, exact: true }).boundingBox(),
    ),
  )
  const edges = buttons.map((bounds) => bounds!.x + bounds!.width)
  expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(2)
})

test("settings distinguish rolling rate limits from subscription windows and expire them without polling", async ({
  page,
  gotoSession,
}) => {
  await page.clock.install()
  let loads = 0
  let observedAt = 0
  await page.route("**/provider/*/profiles**", async (route) => {
    const chat = route.request().url().includes("/openai-codex/")
    if (route.request().method() !== "GET") return route.abort()
    loads++
    if (!observedAt) observedAt = await page.evaluate(() => Date.now())
    await route.fulfill({
      json: [
        {
          id: "default",
          label: chat ? "Personal" : "Lab",
          type: chat ? "oauth" : "api",
          active: true,
          usage: {
            observedAt,
            windows: chat
              ? [
                  { kind: "subscription", windowMinutes: 300, usedPercent: 21, resetAt: observedAt + 90000 },
                  { kind: "subscription", windowMinutes: 10080, usedPercent: 100, resetAt: observedAt + 120000 },
                ]
              : [
                  { kind: "requests", remaining: 14, limit: 50, resetAt: observedAt + 60000 },
                  { kind: "tokens", remaining: 2000, limit: 15000, resetAt: observedAt + 60000 },
                ],
          },
        },
      ],
    })
  })
  await gotoSession()
  const dialog = await openSettings(page)
  await dialog.getByRole("button", { name: "Models", exact: true }).click()
  const accounts = dialog.getByRole("region", { name: "ChatGPT accounts" })
  const keys = dialog.getByRole("region", { name: "Anthropic API keys" })
  await expect(accounts.getByText("79% left", { exact: true })).toBeVisible()
  await expect(accounts.getByText("0% left", { exact: true })).toBeVisible()
  await expect(accounts.getByText(/^Resets /)).toHaveCount(2)
  await expect(keys.getByText("14 of 50 left")).toBeVisible()
  await expect(keys.getByText(/^Refills /)).toHaveCount(2)
  const limits = dialog.getByRole("group", { name: "Last reported limits" })
  await expect(limits).toHaveCount(2)
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 780 })
    for (const group of await limits.all()) {
      expect(await group.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
      const tracks = await group
        .locator(".profile-limit__track")
        .evaluateAll((nodes) => nodes.map((node) => node.clientWidth))
      expect(tracks).toHaveLength(2)
      expect(tracks[0]).toBeGreaterThan(0)
      expect(tracks[1]).toBe(tracks[0])
    }
  }
  const loaded = loads
  await page.clock.fastForward(65000)
  await expect(keys.getByText("14 of 50 left")).toBeHidden()
  await expect(accounts.getByText("79% left")).toBeVisible()
  await page.clock.fastForward(30000)
  await expect(accounts.getByText("79% left")).toBeHidden()
  await expect(accounts.getByText("0% left", { exact: true })).toBeVisible()
  await page.clock.fastForward(30000)
  await expect(limits).toHaveCount(0)
  expect(loads).toBe(loaded)
})
