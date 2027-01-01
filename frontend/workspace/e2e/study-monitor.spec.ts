import type { Study } from "@synsci/sdk/v2/client"
import { expect, test } from "./fixtures"
import { plainEventStream } from "./utils"

test("picture in picture follows one study across tools, keeps its score through outages and restores the chosen tab", async ({
  page,
  openSession,
  slug,
  directory,
}) => {
  const study: Study = {
    id: "shade",
    name: "Shade comparison",
    metric: "MAE",
    direction: "minimize",
    projectID: slug.split("~")[0],
    sessionID: "fixture",
    purpose: "",
    status: "running",
    root: "",
    target: { kind: "local" },
    concurrency: 1,
    killCriteria: "",
    budget: {},
    review: false,
    turns: 0,
    costUSD: 0,
    lessons: "",
    directives: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  const other = { ...study, id: "rain", name: "Rain prediction" }
  const server = { headline: 0, available: true, mutations: 0 }
  await page.route(
    (url) => url.pathname.startsWith("/experiments/"),
    (route) => {
      if (route.request().method() !== "GET") server.mutations++
      const path = new URL(route.request().url()).pathname
      if (path.endsWith("/studies")) return route.fulfill({ json: [other, study] })
      if (!path.includes("/studies/")) return route.fulfill({ json: [] })
      if (!server.available) return route.fulfill({ status: 503 })
      const selected = path.endsWith("/shade") ? study : other
      return route.fulfill({
        json: { study: selected, runs: [], events: [], ideas: [], best: { headline: server.headline } },
      })
    },
  )
  const update = Promise.withResolvers<void>()
  await plainEventStream(page)
  await page.route(
    "**/global/event",
    async (route) => {
      await update.promise
      const payload = { type: "experiment.study.updated", properties: { study } }
      await route.fulfill({
        contentType: "text/event-stream",
        body: "data: " + JSON.stringify({ directory, payload }) + "\n\n",
      })
    },
    { times: 1 },
  )
  try {
    await openSession()
    const launcher = page.getByRole("button", { name: "Open side panel", exact: true })
    await launcher.click()
    await page.getByRole("menuitem", { name: /^Autoresearch/ }).click()
    const chosen = page.getByRole("tab", { name: study.name })
    await chosen.click()
    const pin = page.getByRole("button", { name: "Picture in picture" })
    await pin.click()
    const monitor = page.getByRole("complementary", { name: "Experiment monitor" })
    await expect(monitor).toContainText(study.name)
    await expect(monitor.getByText("0", { exact: true })).toBeVisible()
    const start = await monitor.boundingBox()
    await monitor.getByRole("button", { name: "Move to next corner" }).press("Enter")
    expect((await monitor.boundingBox())!.x).toBeLessThan(start!.x)
    await launcher.click()
    await page.getByRole("menuitem", { name: /^Files/ }).click()
    await expect(page.getByRole("tab", { name: "Files", exact: true })).toHaveAttribute("aria-selected", "true")

    await expect(monitor).toBeVisible()
    server.available = false
    update.resolve()
    const retry = monitor.getByRole("button", { name: "Retry" })
    await expect(retry).toBeVisible()
    await expect(monitor.getByText("0", { exact: true })).toBeVisible()
    server.available = true
    server.headline = 0.125
    study.status = "paused"
    await retry.click()
    await expect(monitor).toContainText("0.125")
    await expect(monitor.getByRole("status")).toContainText(/paused/i)
    await monitor.getByRole("button", { name: "Move to next corner" }).click()
    await page.getByRole("button", { name: "New chat", exact: true }).click()
    await expect(page).toHaveURL(/\/session\/new(?:\?|#|$)/)
    await expect(monitor).toContainText("0.125")
    await monitor.getByRole("button", { name: "Open study" }).click()
    await expect(monitor).toHaveCount(0)
    await expect(chosen).toHaveAttribute("aria-selected", "true")
    await pin.click()
    await monitor.getByRole("button", { name: "Close monitor" }).click()
    await expect(monitor).toHaveCount(0)
    expect(server.mutations).toBe(0)
  } finally {
    update.resolve()
  }
})
