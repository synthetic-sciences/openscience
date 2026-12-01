import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test, expect } from "./fixtures"
import { openConnectedFile, trustProject } from "./utils"

test("builds a native paper, shows the revised PDF, and opens a failed chapter at its source line", async ({
  page,
  sdk,
  openSession,
  directory,
}) => {
  const capabilities = (await sdk.file.publicationCapabilities()).data
  test.skip(
    !capabilities?.native_tex?.available,
    capabilities?.native_tex?.message || "Local TeX tools are unavailable",
  )
  const paper = realpathSync(mkdtempSync(path.join(tmpdir(), "openscience-paper-")))
  cpSync(path.join(directory, "backend/cli/test/fixture/paper"), paper, { recursive: true })
  try {
    const sessionID = await openSession()
    await trustProject(sdk, directory)
    await sdk.session.filesystem.grant({ sessionID, path: paper, access: "write", scope: "session" })
    await openConnectedFile(page, paper, "main.tex")
    const file = page.locator('[data-component="file-view"]').filter({ visible: true })
    await file.getByRole("tab", { name: "Paper" }).click()
    const workbench = file.getByRole("region", { name: "Paper editor" })
    await workbench.getByRole("button", { name: "Build PDF" }).click()
    await expect(workbench.getByText("PDF up to date")).toBeVisible()
    const preview = workbench.getByRole("region", { name: "Compiled paper" })
    await expect(preview.locator("canvas").first()).toBeVisible()
    const source = workbench.locator(".cm-content")
    const original = readFileSync(path.join(paper, "main.tex"), "utf8")
    await source.fill(original.replace("\\end{document}", "\\newpage\nA new page.\n\\end{document}"))
    await file.getByRole("button", { name: "Save changes" }).click()
    await workbench.getByRole("button", { name: "Rebuild PDF" }).click()
    await expect(preview.getByRole("group", { name: /Page 2/i })).toBeAttached()
    writeFileSync(path.join(paper, "chapter.tex"), "Introduction.\n\\undefinedPaperCommand\n")
    await workbench.getByRole("button", { name: "Rebuild PDF" }).click()
    await expect(workbench.getByText("PDF out of date")).toBeVisible()
    await expect(preview.getByRole("group", { name: /Page 2/i })).toBeAttached()
    await workbench.getByRole("button", { name: "chapter.tex · line 2" }).click()
    await expect(source).toContainText("undefinedPaperCommand")
    await expect(source).toHaveAttribute("aria-label", "chapter.tex")
    await expect(source).toBeFocused()
    await expect(source.locator(".cm-diagnostic-line")).toContainText("undefinedPaperCommand")
    await expect(workbench.getByRole("button", { name: "Root source" })).toBeVisible()
    await file.getByRole("tab", { name: "Preview" }).click()
    await expect(workbench).toHaveCount(0)
  } finally {
    rmSync(paper, { recursive: true, force: true })
  }
})
