import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test, expect } from "./fixtures"
import { openConnectedFile } from "./utils"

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
