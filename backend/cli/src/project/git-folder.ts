import fs from "fs/promises"
import path from "path"
import { Filesystem } from "@/util/filesystem"
import { GitOutput } from "@/util/git-output"

export namespace GitFolder {
  const MAX_BYTES = 64 * 1024

  const line = (file: string) =>
    Bun.file(file)
      .slice(0, MAX_BYTES + 1)
      .text()
      .then((value) => (Buffer.byteLength(value) <= MAX_BYTES ? value.trim() : undefined))
      .catch(() => undefined)

  const real = (value: string) => fs.realpath(value).catch(() => undefined)

  /**
   * The git folder that the checkout at `directory` shares with its other
   * worktrees. Commands may write there, and it decides which project the
   * checkout belongs to. In a project that had no repository, commands can also
   * write what `.git` says, so a folder outside the checkout counts only if it
   * names this checkout, which they cannot arrange. Undefined otherwise.
   */
  export async function shared(directory: string) {
    const checkout = await real(directory)
    if (!checkout) return
    const marker = path.join(checkout, ".git")
    const pointer = (await line(marker))?.match(/^gitdir:\s*(.+)$/im)?.[1]
    const git = await real(pointer ? path.resolve(checkout, pointer) : marker)
    if (!git) return
    const other = await line(path.join(git, "commondir"))
    const common = other ? await real(path.resolve(git, other)) : git
    if (!common || common === marker) return common
    // Any other folder inside this checkout proves nothing: commands write there.
    if (Filesystem.contains(checkout, git)) return
    if (common !== git) {
      // A linked worktree: its folder in the repository holds the way back.
      const back = await line(path.join(git, "gitdir"))
      const linked = path.dirname(git) === path.join(common, "worktrees")
      return linked && back && (await real(path.resolve(git, back))) === marker ? common : undefined
    }
    // A submodule: the config in its git folder names its checkout. A sparse
    // checkout moves that setting to a file of its own.
    for (const file of ["config.worktree", "config"]) {
      const named = await GitOutput.text(["config", "--file", path.join(git, file), "core.worktree"], checkout)
      if (named) return (await real(path.resolve(git, named))) === checkout ? git : undefined
    }
  }
}
