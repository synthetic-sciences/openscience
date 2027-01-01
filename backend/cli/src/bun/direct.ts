import path from "node:path"
import { Instance } from "../project/instance"
import { Filesystem } from "../util/filesystem"

/**
 * The arguments of `bun x <package>`, but for the file of that package in the
 * project. `bun x` reads every folder above the project, which the Windows
 * sandbox refuses, and it cannot start the `.cmd` of npm in a path with a space.
 */
export async function direct(args: string[], folder: string, platform = process.platform) {
  const [x, name, ...rest] = args
  if (platform !== "win32" || x !== "x" || !name) return args
  for (const file of await Filesystem.findUp(
    path.join("node_modules", name, "package.json"),
    folder,
    Instance.worktree,
  )) {
    const { bin } = await Bun.file(file)
      .json()
      .catch(() => ({}))
    const relative = typeof bin === "string" ? bin : bin?.[path.basename(name)]
    if (typeof relative !== "string") continue
    // The package chooses this name, and its folder can become readable.
    const program = await Filesystem.canonical(path.join(path.dirname(file), relative))
    if (program && (await Instance.containsCanonicalPath(program))) return [program, ...rest]
  }
  return args
}
