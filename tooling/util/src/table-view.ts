import { z } from "zod"
import { base64Decode, base64Encode } from "./encode"

const index = z.number().int().nonnegative()
const column = z.object({ index, name: z.string() })
export const TableView = z.object({
  kind: z.literal("openscience.table-view"),
  version: z.literal(1),
  project: z.string().min(1),
  file: z.string().min(1),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  format: z.enum(["csv", "tsv", "json", "jsonl"]),
  filter: z.object({ containsAcrossAnyColumnIgnoringCase: z.string() }),
  sort: column.extend({ direction: z.enum(["asc", "desc"]) }).nullable(),
  selectedColumn: column.nullable(),
  chart: z.enum(["table", "histogram"]),
  showSchema: z.boolean(),
  page: index,
  matchedRows: index,
  totalRows: index,
  previewLimit: z.number().int().positive(),
  access: z.enum(["project", "session", "projectPreview"]),
})
export type TableView = z.infer<typeof TableView>

const prefix = "data:text/plain;base64,"
export const tableViewName = (file: string) => `${file.split(/[\\/]/).pop()}.table-view.json`

export function tableViewAttachment(view: TableView) {
  const text = JSON.stringify(view, null, 2)
  return {
    filename: tableViewName(view.file),
    mime: "text/plain",
    dataUrl: prefix + base64Encode(text).replaceAll("-", "+").replaceAll("_", "/"),
    size: new TextEncoder().encode(text).length,
  }
}

export function readTableView(file: { filename?: string; mime: string; url: string }) {
  if (!file.filename?.endsWith(".table-view.json") || file.mime !== "text/plain" || !file.url.startsWith(prefix)) return
  try {
    const result = TableView.safeParse(JSON.parse(base64Decode(file.url.slice(prefix.length))))
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}
