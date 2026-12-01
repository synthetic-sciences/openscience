import z from "zod"

export const ZoteroDigest = z.string().regex(/^[a-f0-9]{64}$/)
export const ZoteroItem = z.object({
  key: z.string(),
  title: z.string(),
  doi: z.string().optional(),
  authors: z.array(z.string()),
  year: z.number().optional(),
})
export const ZoteroPreview = z.object({
  path: z.string(),
  revision: ZoteroDigest,
  skipped: z.number().int().nonnegative(),
  items: ZoteroItem.array(),
})
export const ZoteroSource = ZoteroItem.extend({
  selection: ZoteroDigest,
  path: z.string(),
  revision: ZoteroDigest,
  recordHash: ZoteroDigest,
  checkedAt: z.number(),
  paper: z.string(),
  citation: ZoteroDigest.optional(),
  state: z.enum(["saved", "unavailable"]),
})
export type ZoteroPreview = z.infer<typeof ZoteroPreview>
export type ZoteroItem = z.infer<typeof ZoteroItem>
export type ZoteroSource = z.infer<typeof ZoteroSource>
