import { test, expect } from "./fixtures"
import { fileTab, openFileRow, openFilesSources } from "./utils"

test("a local sample opens its guide and provides an inspectable dataset without sending a message", async ({
  page,
}) => {
  const sends: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/session\/[^/]+\/(message|prompt_async)/.test(request.url()))
      sends.push(request.url())
  })
  await page.goto("/")
  await page.getByRole("button", { name: "New project", exact: true }).first().click()
  const dialog = page.getByRole("dialog")
  const example = dialog.getByRole("checkbox", { name: /Try the sample project/ })
  await example.check()
  await expect(dialog.getByPlaceholder("Project name")).toHaveValue("Sun and shade")
  await expect(dialog.getByText("Add source folders")).toHaveCount(0)
  await dialog.getByRole("button", { name: "Create project", exact: true }).click()
  await expect(fileTab(page, "README.md")).toBeVisible()
  await expect(page.getByText("Cooler in the shade?", { exact: true })).toBeVisible()
  await openFilesSources(page)
  await openFileRow(page, "temperatures.csv")
  await expect(fileTab(page, "temperatures.csv")).toBeVisible()
  await expect(page.getByText("Friday", { exact: true })).toBeVisible()
  expect(sends).toEqual([])
})
