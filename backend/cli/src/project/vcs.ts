import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import z from "zod"
import { Log } from "@/util/log"
import { GitOutput } from "@/util/git-output"
import { GitFolder } from "./git-folder"
import { Instance } from "./instance"
import { FileWatcher } from "@/file/watcher"
import path from "path"

const log = Log.create({ service: "vcs" })

export namespace Vcs {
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

  const metadata = Instance.state(async () => {
    if (Instance.project.vcs !== "git") return
    return GitFolder.shared(Instance.worktree)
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
