import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { claudeProfileName } from "@synsci/util/claude-profile"
import { Filesystem } from "@/util/filesystem"

export const profileFolder = "claude-code-profiles"

export class ClaudeLaunchError extends Error {}

async function privateDirectory(parent: string, name: string) {
  const directory = path.join(parent, name)
  await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  const info = await fs.lstat(directory)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  )
    throw new ClaudeLaunchError("The Claude Code profile directory must be private and owned by you.")
  return directory
}

/** The CLI owns all files inside the directory. Never inspect or migrate its settings or credentials. */
export async function profileDirectory(root: string, label: string) {
  if (!claudeProfileName.test(label)) throw new ClaudeLaunchError("Choose a valid Claude Code profile name.")
  const id = createHash("sha256").update(label.toLowerCase()).digest("hex")
  const parent = await privateDirectory(await fs.realpath(root), profileFolder)
  return privateDirectory(parent, id)
}

export async function claudeExecutable(search: string, workspace: string[]) {
  const roots = await Promise.all(workspace.map((root) => fs.realpath(root).catch(() => path.resolve(root))))
  const installed = (file: string) => !roots.some((root) => Filesystem.contains(root, file))
  // Exclude project shims both when choosing the CLI and when the CLI's
  // interpreter (e.g. /usr/bin/env node) searches PATH.
  const resolved = await Promise.all(
    search.split(path.delimiter).map(async (entry) => {
      if (!path.isAbsolute(entry) || !installed(entry) || entry.split(path.sep).includes("node_modules")) return
      const real = await fs.realpath(entry).catch(() => undefined)
      if (real && installed(real) && !real.split(path.sep).includes("node_modules")) return real
    }),
  )
  const entries = [...new Set(resolved.filter((entry) => entry !== undefined))]
  for (const entry of entries) {
    const file = path.join(entry, process.platform === "win32" ? "claude.exe" : "claude")
    const target = await fs.realpath(file).catch(() => undefined)
    if (!target || !installed(target)) continue
    if (!(await fs.stat(target).catch(() => undefined))?.isFile()) continue
    if (
      await fs.access(target, fs.constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return { file: target, path: entries.join(path.delimiter) }
  }
  throw new ClaudeLaunchError(
    "Install the Claude Code CLI on this device and make it available on PATH outside the project.",
  )
}
