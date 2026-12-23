import { execFile } from "child_process"
import fs from "fs/promises"
import path from "path"

/**
 * The global git config of a sandboxed command. The person's own is kept from
 * the agent's commands, as it can name credential helpers and hold tokens, but
 * without their name and email no commit works. Those two are all it copies.
 */
export namespace GitIdentity {
  export type Info = { name?: string; email?: string }

  /** The person's name and email for `cwd`, where an `includeIf` can choose
   * them. Git looks at the repository there, which a command can make it wait
   * on forever, so it gets a time limit. */
  export async function read(cwd: string): Promise<Info> {
    const args = ["config", "--global", "--includes", "--null", "--get-regexp", "^user\\.(name|email)$"]
    const found = await new Promise<string>((resolve) => {
      execFile("git", args, { cwd, timeout: 2_000, killSignal: "SIGKILL" }, (error, stdout) =>
        resolve(error ? "" : stdout),
      )
    })
    const user = Object.fromEntries(
      found
        .split("\0")
        .filter((entry) => entry.includes("\n"))
        .map((entry) => [entry.slice(0, entry.indexOf("\n")), entry.slice(entry.indexOf("\n") + 1)]),
    )
    return {
      ...(user["user.name"] ? { name: user["user.name"] } : {}),
      ...(user["user.email"] ? { email: user["user.email"] } : {}),
    }
  }

  /** Write the config to `directory`, the command's private temporary folder,
   * and return the environment that selects it. A repository's own config still
   * outranks it. */
  export async function write(directory: string, user: Info): Promise<Record<string, string>> {
    const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"`
    const file = path.join(directory, "gitconfig")
    await fs.writeFile(
      file,
      [
        "[user]",
        ...(user.name ? [`\tname = ${quote(user.name)}`] : []),
        ...(user.email ? [`\temail = ${quote(user.email)}`] : []),
        // Remembering the remote branch needs the repository's config, which is
        // read-only: git would create the branch and then report an error.
        "[branch]",
        "\tautoSetupMerge = false",
        "",
      ].join("\n"),
    )
    return { GIT_CONFIG_GLOBAL: file }
  }
}
