import { expect, test } from "bun:test"
import {
  DOWNLOAD_MAX_BYTES,
  DOWNLOAD_MAX_COUNT,
  createDownloadBudget,
  isPDF,
  safeDownloadName,
} from "../../../../frontend/desktop/src/visual/downloads.mjs"

test("safeDownloadName strips paths, leading dots and bidi overrides and defuses executables", () => {
  expect(safeDownloadName("../../.bashrc")).toEqual({ base: "bashrc", ext: "" })
  expect(safeDownloadName("report\u202efdp.exe")).toEqual({ base: "reportfdp", ext: "exe.download" })
  expect(safeDownloadName("evil.desktop").ext).toBe("desktop.download")
  expect(safeDownloadName("paper.pdf")).toEqual({ base: "paper", ext: "pdf" })
})

test("safeDownloadName drops Windows path parts, control and directional marks, and empty names", () => {
  expect(safeDownloadName("C:\\Users\\x\\data.csv")).toEqual({ base: "data", ext: "csv" })
  expect(safeDownloadName("a\u0000b\u200e\u200f\u2066c\u2069.txt")).toEqual({ base: "abc", ext: "txt" })
  expect(safeDownloadName("")).toEqual({ base: "download", ext: "" })
  expect(safeDownloadName("../..")).toEqual({ base: "download", ext: "" })
  expect(safeDownloadName("...")).toEqual({ base: "download", ext: "" })
})

test("safeDownloadName defuses every listed executable extension, in any case", () => {
  const listed = "exe msi bat cmd com scr ps1 sh bash run bin appimage desktop deb rpm jar apk app dmg pkg command lnk"
  for (const ext of listed.split(" ")) {
    expect(safeDownloadName(`x.${ext}`)).toEqual({ base: "x", ext: `${ext}.download` })
    expect(safeDownloadName(`x.${ext.toUpperCase()}`).ext).toBe(`${ext.toUpperCase()}.download`)
  }
  expect(safeDownloadName("archive.tar.gz")).toEqual({ base: "archive.tar", ext: "gz" })
})

test("safeDownloadName keeps a name within 120 characters, extension included", () => {
  const long = safeDownloadName(`${"a".repeat(300)}.pdf`)
  expect(long.ext).toBe("pdf")
  expect(`${long.base}.${long.ext}`.length).toBe(120)
  expect(safeDownloadName("b".repeat(300)).base.length).toBe(120)
})

test("safeDownloadName takes an extension from the type only when the name has none", () => {
  expect(safeDownloadName("paper", "application/pdf")).toEqual({ base: "paper", ext: "pdf" })
  expect(safeDownloadName("table.csv", "application/pdf")).toEqual({ base: "table", ext: "csv" })
  expect(safeDownloadName("thing", "application/x-unknown")).toEqual({ base: "thing", ext: "" })
})

test("isPDF reads the type or the extension", () => {
  expect(isPDF("x.pdf")).toBe(true)
  expect(isPDF("X.PDF")).toBe(true)
  expect(isPDF("x", "application/pdf")).toBe(true)
  expect(isPDF("x", "Application/PDF; charset=binary")).toBe(true)
  expect(isPDF("x.pdf.exe")).toBe(false)
  expect(isPDF("x.html", "text/html")).toBe(false)
})

test("the budget caps size per file and count per conversation; the person's downloads skip the count", () => {
  expect(DOWNLOAD_MAX_BYTES).toBe(200 * 1024 * 1024)
  expect(DOWNLOAD_MAX_COUNT).toBe(50)
  const budget = createDownloadBudget()
  expect(budget.take("s1", DOWNLOAD_MAX_BYTES + 1)).toBe("size")
  for (let i = 0; i < 50; i++) expect(budget.take("s1", 10)).toBe("ok")
  expect(budget.check("s1")).toBe("count")
  expect(budget.take("s1")).toBe("count")
  expect(budget.take("s1", 10, { person: true })).toBe("ok")
  expect(budget.take("s1", DOWNLOAD_MAX_BYTES + 1, { person: true })).toBe("size")
  // Another conversation has its own count.
  expect(budget.take("s2")).toBe("ok")
  // check never spends.
  expect(budget.check("s3")).toBe("ok")
  expect(budget.check("s3")).toBe("ok")
  budget.forget("s1")
  expect(budget.take("s1")).toBe("ok")
})

test("safeDownloadName defuses Windows script types and reserved names and characters", () => {
  for (const ext of ["vbs", "js", "hta", "reg", "msix", "url", "wsf"])
    expect(safeDownloadName(`run.${ext}`).ext).toBe(`${ext}.download`)
  expect(safeDownloadName('a<b>:c"d|e?f*.txt')).toEqual({ base: "a_b__c_d_e_f_", ext: "txt" })
  expect(safeDownloadName("CON.txt")).toEqual({ base: "CON_", ext: "txt" })
  expect(safeDownloadName("CONOUT$.pdf")).toEqual({ base: "CONOUT$_", ext: "pdf" })
  expect(safeDownloadName("NUL.tables.tsv")).toEqual({ base: "NUL_.tables", ext: "tsv" })
  expect(safeDownloadName("Lpt2 .data.csv")).toEqual({ base: "Lpt2_.data", ext: "csv" })
  expect(safeDownloadName("lpt1")).toEqual({ base: "lpt1_", ext: "" })
  expect(safeDownloadName("console.txt")).toEqual({ base: "console", ext: "txt" })
})
