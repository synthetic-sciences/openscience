import fs from "fs/promises"
import path from "path"
import { $ } from "bun"

/**
 * The global git config of a sandboxed command. The person's own is kept from
 * the agent's commands, as it can name credential helpers and hold tokens, but
 * without their name and email no commit works. Those two are all it copies.
 *
 * `directory` is the command's private temporary folder. A repository's own
 * config still outranks this file.
 */
export async function gitIdentity(directory: string, cwd: string): Promise<Record<string, string>> {
  // From `cwd`, so that an `includeIf` for this folder counts.
  const found = await $`git config --global --includes --null --get-regexp ${"^user\\.(name|email)$"}`
    .cwd(cwd)
    .quiet()
    .nothrow()
    .text()
    .catch(() => "")
  const user = Object.fromEntries(
    found
      .split("\0")
      .filter((entry) => entry.includes("\n"))
      .map((entry) => [entry.slice(0, entry.indexOf("\n")), entry.slice(entry.indexOf("\n") + 1)]),
  )
  const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"`
  const file = path.join(directory, "gitconfig")
  await fs.writeFile(
    file,
    [
      "[user]",
      ...["name", "email"].flatMap((key) => (user[`user.${key}`] ? [`\t${key} = ${quote(user[`user.${key}`]!)}`] : [])),
      // Remembering the remote branch needs the repository's config, which is
      // read-only: git would create the branch and then report an error.
      "[branch]",
      "\tautoSetupMerge = false",
      "",
    ].join("\n"),
  )
  return { GIT_CONFIG_GLOBAL: file }
}
