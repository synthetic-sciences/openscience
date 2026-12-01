import z from "zod"

export const DriveID = z.string().regex(/^[A-Za-z0-9_-]{5,180}$/)
export const DriveVersion = z.string().regex(/^\d{1,30}$/)
export const DriveSource = z.object({
  id: DriveID,
  selection: z.string().uuid(),
  title: z.string(),
  mime: z.string(),
  version: DriveVersion,
  url: z.string().url(),
  modified: z.string().optional(),
  upstreamAccess: z.enum(["edit", "comment", "read"]),
  checked: z.number(),
})
export type DriveSource = z.infer<typeof DriveSource>

export function driveCitation(fragment: string) {
  const found = /^#drive-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-([0-9]{1,30})$/.exec(
    fragment,
  )
  return found ? { selection: found[1], version: found[2] } : undefined
}
