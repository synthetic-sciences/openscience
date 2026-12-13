import type { FileDiff } from "@synsci/sdk/v2/client"

export function changeSummary(diffs: readonly FileDiff[]) {
  return diffs.reduce(
    (sum, diff) => {
      sum.additions += diff.additions
      sum.deletions += diff.deletions
      return sum
    },
    { files: diffs.length, additions: 0, deletions: 0 },
  )
}

// Snapshots use Git worktree paths. The project can be a subdirectory of that tree.
export function changePath(directory: string, worktree: string, file: string) {
  if (!directory || !worktree || /[\\:\u0000-\u001f]/.test(file)) return
  if (file.split("/").some((part) => !part || part === "." || part === "..")) return
  const root = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "") + "/"
  const windows = /^[a-z]:\//i.test(root(directory))
  const compare = (value: string) => (windows ? value.toLowerCase() : value)
  const base = root(directory)
  const absolute = root(worktree) + file
  if (!compare(absolute).startsWith(compare(base))) return
  return absolute.slice(base.length)
}

// The renderer computes its own line diff, so bound both the input and the
// number of lines it may have to compare. Do not diff truncated snapshots.
export function previewIssue(diff: FileDiff) {
  if (diff.before.length + diff.after.length > 160_000) return "Too large for an inline preview."
  if (diff.before === diff.after || diff.before.includes("\0") || diff.after.includes("\0"))
    return "No text changes to preview."
  for (const text of [diff.before, diff.after]) {
    const lines = text.split("\n", 3001)
    if (lines.length > 3000 || lines.some((line) => line.length > 8000)) return "Too large for an inline preview."
  }
}
