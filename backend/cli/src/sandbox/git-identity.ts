import { execFile } from "child_process"
import { createHash, randomUUID } from "crypto"
import fs from "fs/promises"
import path from "path"
import { Global } from "@/global"
import { Instance } from "@/project/instance"
import { AtomicRename } from "@/util/atomic-rename"

/**
 * The global git config of every process run for the agent. The person's own is
 * kept from them, as it can name credential helpers and hold tokens, but without
 * a name and email no commit works. This file holds those two, and nothing
 * else of theirs.
 *
 * It lies outside every sandbox's writable folders. A repository's own config
 * still outranks it.
 */
export namespace GitIdentity {
  /** An empty config file. Git on Windows cannot open `os.devNull`, which is `\\.\nul`. */
  export const NONE = process.platform === "win32" ? "NUL" : "/dev/null"

  const files = new Map<string, string>()

  /** The file for the current project, or the null device before `init`. */
  export function file() {
    try {
      return files.get(Instance.directory) ?? NONE
    } catch {
      return NONE
    }
  }

  /** Copy the person's name and email for the current project. */
  export async function init() {
    const directory = Instance.directory
    const user = await read(directory)
    const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"`
    const content = [
      "[user]",
      ...(user.name ? [`\tname = ${quote(user.name)}`] : []),
      ...(user.email ? [`\temail = ${quote(user.email)}`] : []),
      // Remembering the remote branch needs the repository's config, which is
      // read-only in the sandbox: git would make the branch, then report an error.
      "[branch]",
      "\tautoSetupMerge = false",
      "",
    ].join("\n")
    // Named by its content: projects with the same identity share one file, and
    // a new identity never changes the file under a running process.
    const name = createHash("sha256").update(content).digest("hex").slice(0, 16)
    const target = path.join(Global.Path.state, "git-identity", name)
    if ((await fs.readFile(target, "utf8").catch(() => undefined)) !== content) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      const staged = `${target}.${randomUUID()}`
      await fs.writeFile(staged, content, { mode: 0o600 })
      await AtomicRename.replace(staged, target)
    }
    files.set(directory, target)
  }

  /** From `cwd`, so that an `includeIf` for this folder counts. Git looks at the
   * repository there, which a command can make it wait on forever, so it gets a
   * time limit. */
  async function read(cwd: string) {
    const args = ["config", "--global", "--includes", "--null", "--get-regexp", "^user\\.(name|email)$"]
    const found = await new Promise<string>((resolve) => {
      execFile("git", args, { cwd, env: process.env, timeout: 2_000, killSignal: "SIGKILL" }, (error, stdout) =>
        resolve(error ? "" : stdout),
      )
    })
    const user = new Map(
      found
        .split("\0")
        .filter((entry) => entry.includes("\n"))
        .map((entry) => [entry.slice(0, entry.indexOf("\n")), entry.slice(entry.indexOf("\n") + 1)]),
    )
    return { name: user.get("user.name"), email: user.get("user.email") }
  }
}
