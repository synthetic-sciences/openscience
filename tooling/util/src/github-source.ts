import z from "zod"

export const GitSHA = z.string().regex(/^[a-f0-9]{40}$/)
const segment = (name: string) => !!name && name !== "." && name !== ".." && !/[\\\u0000-\u001f\u007f]/.test(name)
export const GitHubSelection = z
  .object({
    repository: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
      .max(145)
      .refine((v) => v.split("/").every(segment)),
    ref: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .refine(
        (v) => v.split("/").every(segment) && !/[\s~^:?*\[\\]/.test(v) && !v.includes("..") && !v.includes("@{"),
        "Enter a Git branch or commit SHA.",
      ),
    path: z
      .string()
      .min(1)
      .max(1024)
      .refine((v) => v.split("/").every(segment), "Enter one repository-relative file path."),
    access: z.enum(["public", "installation"]),
  })
  .strict()
export type GitHubSelection = z.infer<typeof GitHubSelection>
export const GitHubFile = GitHubSelection.extend({
  selection: z.string().uuid(),
  repositoryID: z.number().int().positive(),
  commit: GitSHA,
  blob: GitSHA,
  size: z.number().int().nonnegative(),
  url: z.string().url(),
  visibility: z.enum(["public", "private", "internal"]),
  checked: z.number(),
  identity: z.object({ appID: z.string(), installationID: z.string(), bot: z.string() }).optional(),
}).meta({ ref: "ProjectGitHubFile" })
export type GitHubFile = z.infer<typeof GitHubFile>
export const GitHubFileContent = z
  .object({ source: GitHubFile, text: z.string() })
  .meta({ ref: "ProjectGitHubFileContent" })
export function githubFileCitation(hash: string) {
  const match =
    /^#github-file-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-([0-9a-f]{40})$/.exec(hash)
  return match ? { selection: match[1], commit: match[2] } : undefined
}
