import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test, expect } from "./fixtures"
import { openConnectedFile, promptSelector } from "./utils"

test("explores, filters, plots, sorts, and exports a scientific CSV", async ({ page, sdk, openSession }) => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "openscience-table-e2e-")))
  const filename = "expression.csv"
  writeFileSync(
    path.join(directory, filename),
    'gene,count,passed,condition\nTP53,12,true,control\nEGFR,4,false,treated\nBRCA1,,true,control\nMYC,20,true,"treated, high"\n',
  )

  try {
    const sessionID = await openSession()
    await sdk.session.filesystem.grant({ sessionID, path: directory, access: "read", scope: "session" })
    await openConnectedFile(page, directory, filename)

    const table = page.locator('[data-component="data-table"]')
    await expect(table).toBeVisible()
    // The dimensions sit in the file's header line beside the name, not in
    // the table's own toolbar.
    await expect(
      page
        .locator('[data-component="file-view"] [data-slot="file-viewer-controls"]')
        .getByText("4 rows", { exact: true }),
    ).toBeVisible()
    await expect(table.getByText("treated, high", { exact: true })).toBeVisible()

    const filter = table.getByLabel("Filter rows")
    await filter.fill("treated")
    await expect(table.getByText("2 matches", { exact: true })).toBeVisible()
    await expect(table.getByText("TP53", { exact: true })).toHaveCount(0)
    await table.locator('[data-action="table-plot"]').click()
    const stats = table.getByLabel("Distribution summary")
    const bars = table.getByRole("img", { name: "count histogram" }).locator("rect title")
    await expect(stats).toHaveText("N 2Min 4Mean 12Max 20")
    await expect(bars).toHaveText(["1 rows", "0 rows", "0 rows", "0 rows", "0 rows", "1 rows"])

    const download = page.waitForEvent("download")
    await table.locator('[data-action="table-export"]').click()
    const file = await download
    expect(file.suggestedFilename()).toBe("expression.filtered.csv")
    expect(readFileSync((await file.path())!, "utf8")).toBe(
      'gene,count,passed,condition\nEGFR,4,false,treated\nMYC,20,true,"treated, high"\n',
    )

    await filter.fill("control")
    await expect(stats).toHaveText("N 1Min 12Mean 12Max 12")
    await filter.fill("absent")
    await expect(stats).toHaveText("N 0Min —Mean —Max —")
    await expect(bars).toHaveCount(0)
    await filter.fill("")
    await expect(stats).toHaveText("N 3Min 4Mean 12Max 20")
    await table.locator('[data-action="table-schema"]').click()
    const schema = table.getByRole("region", { name: "Column schema", exact: true })
    await expect(schema.getByText("1 missing", { exact: true })).toBeVisible()
    await expect(schema.getByText("number", { exact: true })).toBeVisible()

    await table.getByTitle("Sort by count").click()
    await expect(table.locator("tbody tr").first()).toContainText("EGFR")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("attaches the exact table view and reopens it against the task's current access", async ({
  page,
  sdk,
  openSession,
}) => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "openscience-table-handoff-")))
  const file = path.join(directory, "samples.tsv")
  const text = 'label\tvalue\n"alpha, β"\t2\n"alpha, β"\t4\nunrelated\t99\n'
  writeFileSync(file, text)
  try {
    const sessionID = await openSession()
    const grant = await sdk.session.filesystem.grant({ sessionID, path: directory, access: "read", scope: "session" })
    await openConnectedFile(page, directory, "samples.tsv")
    const table = page.locator('[data-component="data-table"]')
    await table.getByLabel("Filter rows").fill("alpha, β")
    await table.getByTitle("Sort by value").click()
    await table.getByTitle("Sort by value").click()
    await table.getByRole("button", { name: "Distribution", exact: true }).click()
    await table.getByRole("button", { name: "Attach view to task" }).click()
    const name = "Open samples.tsv.table-view.json"
    await page.getByRole("link", { name }).click()
    const dialog = page.getByRole("dialog", { name: "Attached table view" })
    await expect(dialog.getByLabel("Distribution summary")).toHaveText("N 2Min 2Mean 3Max 4")
    await expect(dialog.getByRole("columnheader", { name: /value/ })).toHaveAttribute("aria-sort", "descending")
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()
    const prompt = page.locator(promptSelector)
    await prompt.click()
    await page.keyboard.type("Read the attached table view.")
    await page.keyboard.press("Enter")
    await expect
      .poll(async () => {
        const messages = await sdk.session.messages({ sessionID }).then((x) => x.data ?? [])
        return messages
          .flatMap((m) => m.parts)
          .filter((p) => p.type === "text" && p.synthetic && p.text.includes("openscience.table-view"))
          .map((p) => (p.type === "text" ? JSON.parse(p.text) : undefined))
      })
      .toEqual([
        expect.objectContaining({
          filter: { containsAcrossAnyColumnIgnoringCase: "alpha, β" },
          format: "tsv",
          matchedRows: 2,
          totalRows: 3,
          sort: { index: 1, name: "value", direction: "desc" },
        }),
      ])
    await page.reload()
    const saved = page.getByRole("link", { name })
    await saved.click()
    await expect(dialog.getByLabel("Filter rows")).toHaveValue("alpha, β")
    await expect(dialog.getByText("unrelated", { exact: true })).toHaveCount(0)
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()
    writeFileSync(file, text.replace("99", "98"))
    await saved.click()
    await expect(dialog.getByRole("alert")).toContainText("source file changed")
    await sdk.session.filesystem.revoke({ sessionID, grantID: grant.data!.id })
    await expect(dialog.getByRole("alert")).toContainText("permission")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
