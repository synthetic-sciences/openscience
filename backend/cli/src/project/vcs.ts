import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import z from "zod"
import { Log } from "@/util/log"
import { Filesystem } from "@/util/filesystem"
import { GitOutput } from "@/util/git-output"
import { Instance } from "./instance"
import { FileWatcher } from "@/file/watcher"
import fs from "fs/promises"
import path from "path"

const log = Log.create({ service: "vcs" })

export namespace Vcs {
  const METADATA_BYTES = 64 * 1024

  export const Event = {
    BranchUpdated: BusEvent.define(
      "vcs.branch.updated",
      z.object({
        branch: z.string().optional(),
      }),
    ),
  }

  export const Info = z
    .object({
      branch: z.string(),
    })
    .meta({
      ref: "VcsInfo",
    })
  export type Info = z.infer<typeof Info>

  const line = (file: string) =>
    Bun.file(file)
      .slice(0, METADATA_BYTES + 1)
      .text()
      .then((value) => (Buffer.byteLength(value) <= METADATA_BYTES ? value.trim() : undefined))
      .catch(() => undefined)

  const real = (value: string) => fs.realpath(value).catch(() => undefined)

  const metadata = Instance.state(async () => {
    if (Instance.project.vcs !== "git") return
    const worktree = await real(Instance.worktree)
    if (!worktree) return
    // Commands may write in the folder found here. In a project that had no
    // repository they can also write what `.git` says, so a folder outside the
    // project counts only if it names this checkout, which they cannot arrange.
    const marker = path.join(worktree, ".git")
    const pointer = (await line(marker))?.match(/^gitdir:\s*(.+)$/im)?.[1]
    const git = await real(pointer ? path.resolve(worktree, pointer) : marker)
    if (!git) return
    const shared = await line(path.join(git, "commondir"))
    const common = shared ? await real(path.resolve(git, shared)) : git
    if (!common || common === marker) return common
    if (common !== git) {
      // A linked worktree: its folder in the repository holds the way back.
      // One inside this checkout proves nothing, as commands can write there.
      if (Filesystem.contains(worktree, git)) return
      const back = await line(path.join(git, "gitdir"))
      const linked = path.dirname(git) === path.join(common, "worktrees")
      return linked && back && (await real(path.resolve(git, back))) === marker ? common : undefined
    }
    // A submodule: the config in its git folder names its checkout.
    const checkout = await GitOutput.text(["config", "--file", path.join(git, "config"), "core.worktree"], worktree)
    return checkout && (await real(path.resolve(git, checkout))) === worktree ? git : undefined
  })

  /** Git's shared metadata directory. Linked worktrees keep this outside the
   * checked-out tree, but sandboxed Git still needs it for status and commits.
   * Undefined when `.git` leads to a folder that belongs to another checkout. */
  export async function metadataRoot() {
    return metadata()
  }

  /** Names the project's own repository to git run outside the sandbox. Without
   * them git searches upwards, and in a project that is a subfolder of its
   * repository it finds one that a command created in between. */
  export function repository() {
    return ["--git-dir", path.join(Instance.worktree, ".git"), "--work-tree", Instance.worktree]
  }

  async function currentBranch() {
    return GitOutput.text(["rev-parse", "--abbrev-ref", "HEAD"], Instance.worktree)
  }

  const state = Instance.state(
    async () => {
      if (Instance.project.vcs !== "git") {
        return { branch: async () => undefined, unsubscribe: undefined }
      }
      let current = await currentBranch()
      log.info("initialized", { branch: current })

      const unsubscribe = Bus.subscribe(FileWatcher.Event.Updated, async (evt) => {
        if (evt.properties.file.endsWith("HEAD")) return
        const next = await currentBranch()
        if (next !== current) {
          log.info("branch changed", { from: current, to: next })
          current = next
          Bus.publish(Event.BranchUpdated, { branch: next })
        }
      })

      return {
        branch: async () => current,
        unsubscribe,
      }
    },
    async (state) => {
      state.unsubscribe?.()
    },
  )

  export async function init() {
    return state()
  }

  export async function branch() {
    return await state().then((s) => s.branch())
  }
}
