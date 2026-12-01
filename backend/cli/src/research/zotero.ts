import path from "node:path"
import { createHash } from "node:crypto"
import z from "zod"
import { HTTPException } from "hono/http-exception"
import { SafeFileIO } from "@/file/safe-io"
import { Instance } from "@/project/instance"
import { Literature } from "./literature"
import { Papers } from "./papers"
import type { ZoteroItem, ZoteroPreview } from "@synsci/util/zotero"

export namespace Zotero {
  const csl = z.object({
    id: z.union([z.string(), z.number().int()]),
    type: z.string().min(1),
    title: z.string(),
    DOI: z.string().nullish(),
    abstract: z.string().nullish(),
    author: z
      .array(z.object({ family: z.string().optional(), given: z.string().optional(), literal: z.string().optional() }))
      .nullish(),
    issued: z.object({ "date-parts": z.array(z.array(z.union([z.number(), z.string()]))).optional() }).nullish(),
  })
  const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
  const fail = (message: string, status: 400 | 404 | 409 = 400) => new HTTPException(status, { message })

  async function read(input: string) {
    const relative = input.replaceAll("\\", "/")
    if (
      !relative ||
      path.isAbsolute(relative) ||
      path.win32.isAbsolute(relative) ||
      relative
        .split("/")
        .some((segment) => !segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git") ||
      /^[A-Za-z]:/.test(relative) ||
      /[\\\x00-\x1f]/.test(relative) ||
      !relative.toLowerCase().endsWith(".json")
    )
      throw fail("Choose a .json export by its path inside this project.")
    const root = Instance.worktree
    if (root === path.parse(root).root) throw fail("Choose a project folder before opening an export.")
    const result = await SafeFileIO.read(path.join(root, relative), { maxBytes: 4 * 1024 * 1024 }).catch(() => {
      throw fail("The export is unavailable. Choose a regular project file of up to 4 MB.", 404)
    })
    const raw: unknown = await new Response(result.bytes.toString("utf8")).json().catch(() => undefined)
    if (!Array.isArray(raw) || raw.length > 5000) throw fail("Choose a Zotero CSL JSON array with up to 5,000 records.")
    const records = new Map<string, { item: z.infer<typeof ZoteroItem>; abstract?: string; recordHash: string }>()
    for (const entry of raw) {
      const parsed = csl.safeParse(entry)
      if (!parsed.success) continue
      const row = parsed.data
      const key = String(row.id).trim()
      if (!key || key.length > 512 || !row.title.trim()) continue
      if (records.has(key))
        throw fail("This export contains duplicate record IDs. Export distinct Zotero records again.")
      const year = Number(row.issued?.["date-parts"]?.[0]?.[0])
      const item = {
        key,
        title: row.title.trim().slice(0, 500),
        doi: Literature.normalizeDOI(row.DOI?.slice(0, 1024)),
        authors: (row.author ?? [])
          .slice(0, 50)
          .map((a) => (a.literal || [a.given, a.family].filter(Boolean).join(" ")).trim().slice(0, 200))
          .filter(Boolean),
        year: Number.isInteger(year) && year > 0 && year <= 9999 ? year : undefined,
      }
      const abstract = row.abstract?.trim()
      // Do not interpret attachments, notes, URLs or HTML from the export.
      records.set(key, { item, abstract, recordHash: hash(JSON.stringify(entry)) })
    }
    return { path: relative, revision: hash(result.bytes), records, skipped: raw.length - records.size }
  }

  export async function preview(relative: string): Promise<z.infer<typeof ZoteroPreview>> {
    const result = await read(relative)
    return {
      path: result.path,
      revision: result.revision,
      skipped: result.skipped,
      items: Array.from(result.records.values(), (row) => row.item),
    }
  }

  export async function select(relative: string, key: string, revision: string) {
    const source = await read(relative)
    if (source.revision !== revision) throw fail("The export changed. Preview it again before saving a record.", 409)
    const row = source.records.get(key)
    if (!row) throw fail("This record is missing from the selected export.", 404)
    return Papers.saveExport({
      ...row.item,
      abstract: row.abstract,
      recordHash: row.recordHash,
      revision,
      path: source.path,
      selection: hash(JSON.stringify([Instance.worktree, source.path, key])),
    })
  }

  export async function refresh(selection: string) {
    const old = await Papers.exportRecord(selection)
    if (!old) throw fail("The selection has been removed from this project.", 404)
    const result = await read(old.path).catch((error: unknown) => {
      if (error instanceof HTTPException) return undefined
      throw error
    })
    const row = result?.records.get(old.key)
    if (!row || !result) return Papers.missingExport(old)
    return Papers.saveExport(
      {
        ...row.item,
        abstract: row.abstract,
        recordHash: row.recordHash,
        revision: result.revision,
        path: old.path,
        selection,
      },
      old,
    )
  }
}
