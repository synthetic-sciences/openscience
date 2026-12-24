import path from "node:path"
import { BrowserProfile } from "@/browser/profile"
import { Global } from "@/global"
import { profileFolder } from "@/pty/claude-profile"
import { RunPaths } from "@/sandbox/run-paths"
import { Filesystem } from "@/util/filesystem"

/** File tools and sandboxed processes share the same exclusion list. */
export namespace SignInStorage {
  function own() {
    return [...BrowserProfile.paths(), path.join(Global.Path.state, profileFolder)]
  }

  function hidden() {
    return RunPaths.entries("hide").map((entry) => entry.path)
  }

  /** What no process may read: the sign-ins, and the paths this run hides. */
  export function paths() {
    return [...own(), ...hidden()]
  }

  /** Each path as written and as the filesystem resolves it, so a symlinked
   * ~/.config or user-data folder is matched by its real location. */
  async function resolved() {
    const written = own()
    const real = await Promise.all(written.map((value) => Filesystem.canonical(value)))
    return [...new Set([...written, ...real.filter((value): value is string => value !== undefined)])]
  }

  /** Whether a path is inside the sign-in storage, after following symlinks.
   * A path this run hides is not: RunPaths refuses it with its own message. */
  export async function contains(target: string): Promise<boolean> {
    const canonical = (await Filesystem.canonical(target)) ?? path.resolve(target)
    return (await resolved()).some((entry) => Filesystem.contains(entry, canonical))
  }

  /** What a search over `root` (canonical) must leave out: ripgrep globs,
   * anchored at `root` (run ripgrep with `root` as its working directory),
   * and a check for any result that still lands inside. */
  export async function exclusions(root: string) {
    const entries = [...(await resolved()), ...hidden()].filter(
      (entry) => entry !== root && Filesystem.contains(root, entry),
    )
    return {
      globs: entries.map(
        (entry) =>
          "!/" +
          path
            .relative(root, entry)
            .split(path.sep)
            .map((part) => part.replace(/[\\*?[\]{}!]/g, "\\$&"))
            .join("/"),
      ),
      hides: (file: string) => entries.some((entry) => Filesystem.contains(entry, path.resolve(root, file))),
    }
  }
}
