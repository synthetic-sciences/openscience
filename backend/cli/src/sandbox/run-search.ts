import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "../config/config"
import { ProjectAccess } from "../project/access"
import { Instance } from "../project/instance"
import { SessionFilesystem } from "../session/filesystem"
import { SignInStorage } from "../sign-in-storage"
import { Filesystem } from "../util/filesystem"
import { Sandbox } from "./sandbox"

/**
 * Runs a search in the sandbox while the agent's commands run there too.
 * ripgrep opens its folder by name after the tool's check, and a command can put
 * a link to any other folder there in between. In the sandbox, a link out of the
 * allowed folders leads nowhere.
 */
export namespace RunSearch {
  /** The folders to show to the search, or undefined to search without the
   * sandbox. These are the granted roots, not the searched folder: the sandbox
   * would mount a link in its place, and show the target. */
  async function roots(sessionID: string, target: string, authorization?: SessionFilesystem.Authorization) {
    if (!ProjectAccess.sandboxed(await ProjectAccess.status(Instance.project))) return
    const granted = sessionID.startsWith("ses_") ? await SessionFilesystem.processReadRoots(sessionID) : []
    const found = await Promise.all(
      [
        Instance.directory,
        ...(Instance.project.vcs === "git" ? [Instance.worktree] : []),
        ...granted,
        ...(authorization ? [authorization.grantPath] : []),
      ].map((root) => fs.realpath(root).catch(() => undefined)),
    )
    const around = [...new Set(found)].filter((root): root is string => !!root && Filesystem.contains(root, target))
    // The outermost one: a root inside another may be a folder that a command can swap.
    const root = around.toSorted((a, b) => a.length - b.length)[0] ?? target
    // The sandbox does not show the home folder or a system folder as a whole.
    // Whoever may read all of it gains little from a link, so search it directly.
    return Sandbox.tooBroadToConfine(root) ? undefined : [root]
  }

  /** `argv` as it has to be started, from the folder `cwd`. */
  export async function wrap(
    argv: [string, ...string[]],
    cwd: string,
    input: { sessionID: string; target: string; authorization?: SessionFilesystem.Authorization },
  ) {
    const readable = await roots(input.sessionID, input.target, input.authorization)
    if (!readable) return { argv, cwd, [Symbol.dispose]: () => {} }
    const wrapped = Sandbox.wrapArgv({
      file: "/bin/sh",
      args: ["-c", 'cd -- "$1" || exit 2; shift; exec "$@"', "sh", cwd, ...argv],
      workspace: [],
      readable: [...readable, path.dirname(argv[0])],
      unreadable: SignInStorage.paths(),
      options: { ...(await Config.trustedSandbox()), network: "deny", allowWrite: [] },
    })
    return {
      argv: [wrapped.file, ...wrapped.args],
      cwd: undefined,
      [Symbol.dispose]: () => Sandbox.cleanup(wrapped),
    }
  }
}
