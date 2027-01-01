import { existsSync } from "node:fs"
import path from "node:path"

/** The tar program to start. On Windows this is the one of the system: the tar of
 * Git Bash can come first in PATH, and it reads the `C:` of a path as a computer name. */
export function tarProgram(windows = process.platform === "win32") {
  if (!windows) return "tar"
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
  return existsSync(system) ? system : "tar"
}
