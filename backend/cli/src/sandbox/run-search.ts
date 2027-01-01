import fs from "node:fs/promises"
import path from "node:path"
import { ProjectAccess } from "../project/access"
import { Instance } from "../project/instance"
import { SessionFilesystem } from "../session/filesystem"
import { SignInStorage } from "../sign-in-storage"
import { ToolOutputPath } from "../tool/tool-output-path"
import { Filesystem } from "../util/filesystem"
import { RunPaths } from "./run-paths"
import { Sandbox } from "./sandbox"

/**
 * Runs a search in the sandbox while the agent's commands run there too.
 * ripgrep opens its folder by name after the tool's check, and a command can put
 * a link to any other folder there in between. In the sandbox, a link out of the
 * allowed folders leads nowhere, and what this run hides is masked. So with path
 * rules, a search never runs outside the sandbox.
 */
export namespace RunSearch {
  export type Wrap = (
    argv: [string, ...string[]],
    cwd: string,
  ) => Promise<{ argv: string[]; cwd: string | undefined } & Disposable>

  type Input = { sessionID: string; target: string; authorization?: SessionFilesystem.Authorization }

  /** The folder to show to the search. This is the granted root, not the searched
   * folder: the sandbox would mount a link in its place, and show the target. */
  async function root(input: Input, writable: string[]) {
    const granted = input.sessionID.startsWith("ses_")
      ? [
          await SessionFilesystem.workspace(input.sessionID),
          ...(await SessionFilesystem.processReadRoots(input.sessionID)),
        ]
      : []
    const known = [
      Instance.directory,
      ...(Instance.project.vcs === "git" ? [Instance.worktree] : []),
      ToolOutputPath.root,
      ...writable,
      ...granted,
      ...(input.authorization ? [input.authorization.grantPath] : []),
    ]
    const real = await Promise.all(known.map((item) => fs.realpath(item).catch(() => undefined)))
    const around = real.filter((item): item is string => !!item && Filesystem.contains(item, input.target))
    // With path rules every search is sandboxed, and the sandbox shows no home folder.
    const usable = RunPaths.active() ? around.filter((item) => !Sandbox.tooBroadToConfine(item)) : around
    // The outermost one: a root inside another may be a folder that a command can swap.
    const outer = usable.toSorted((a, b) => a.length - b.length)[0]
    if (outer) return outer
    // Without a session there is no record of the approval, which named this folder.
    if (!input.sessionID.startsWith("ses_")) return input.target
    throw new SessionFilesystem.InvalidPathError({
      path: input.target,
      message: `Refusing to search ${input.target}: it is not inside a folder that this session may read`,
    })
  }

  /** Starts a search the way the agent's commands run. */
  export function wrapper(input: Input): Wrap {
    return async (argv, cwd) => {
      const direct = { argv, cwd, [Symbol.dispose]: () => {} }
      // One reading of the settings decides, and is enforced.
      const status = await ProjectAccess.status(Instance.project)
      const rules = RunPaths.active()
      if (!rules && !ProjectAccess.sandboxed(status)) return direct
      const shown = await root(input, status.sandbox.allowWrite ?? [])
      // The sandbox does not show the home folder or a system folder as a whole.
      // Whoever may read all of it gains little from a link, so search it directly.
      if (!rules && Sandbox.tooBroadToConfine(shown)) return direct
      // Windows has no `/bin/sh`. There the launcher gives the sandbox its own folder.
      const windows = Sandbox.backend() === "mxc"
      const wrapped = Sandbox.wrapArgv({
        ...(windows
          ? { file: argv[0], args: argv.slice(1) }
          : { file: "/bin/sh", args: ["-c", 'cd -- "$1" || exit 2; shift; exec "$@"', "sh", cwd, ...argv] }),
        workspace: [],
        readable: [shown, path.dirname(argv[0])],
        unreadable: SignInStorage.paths(),
        options: {
          ...status.sandbox,
          ...(rules ? { enabled: true } : {}),
          onUnavailable: "error",
          network: "deny",
          allowWrite: [],
        },
      })
      return {
        argv: [wrapped.file, ...wrapped.args],
        cwd: windows ? cwd : undefined,
        [Symbol.dispose]: () => Sandbox.cleanup(wrapped),
      }
    }
  }
}
