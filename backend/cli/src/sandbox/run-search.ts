import fs from "node:fs/promises"
import { Config } from "../config/config"
import { OpenScience } from "../openscience"
import { Instance } from "../project/instance"
import { SessionFilesystem } from "../session/filesystem"
import { Filesystem } from "../util/filesystem"
import { RunPaths } from "./run-paths"
import { Sandbox } from "./sandbox"

/**
 * Runs a search in the sandbox when this run has path rules. ripgrep opens its
 * folder by name after the tool's check, and a command of the agent can put a
 * link to a hidden folder there in between. In the sandbox the hidden paths are
 * masked, so no name leads to them.
 */
export namespace RunSearch {
  /** The folders to show to the search, or undefined when the run has no rules.
   * These are the granted roots, not the searched folder: the sandbox would
   * mount a link in its place, and show the target under a name with no mask. */
  export async function roots(sessionID: string, authorization?: SessionFilesystem.Authorization) {
    if (!RunPaths.active()) return
    const granted = sessionID.startsWith("ses_") ? await SessionFilesystem.processReadRoots(sessionID) : []
    const found = await Promise.all(
      [
        Instance.directory,
        ...(Instance.project.vcs === "git" ? [Instance.worktree] : []),
        ...granted,
        ...(authorization ? [authorization.grantPath] : []),
      ].map((root) => fs.realpath(root).catch(() => undefined)),
    )
    const unique = [...new Set(found.filter((root): root is string => !!root))]
    // A root inside another one is a folder that the agent may be able to swap.
    return unique.filter((root) => !unique.some((other) => other !== root && Filesystem.contains(other, root)))
  }

  /** `argv` in the sandbox, read-only and without network, started in `cwd` as
   * the sandbox sees it. Fails when this computer has no sandbox. */
  export async function wrap(argv: string[], cwd: string, readable: string[]) {
    const wrapped = Sandbox.wrapArgv({
      file: "/bin/sh",
      args: ["-c", 'cd -- "$1" || exit 2; shift; exec "$@"', "sh", cwd, ...argv],
      workspace: [],
      readable: [...readable, argv[0]!],
      unreadable: OpenScience.kernelSensitivePaths(),
      options: {
        ...(await Config.trustedSandbox()),
        enabled: true,
        onUnavailable: "error",
        network: "deny",
        allowWrite: [],
      },
    })
    return {
      argv: [wrapped.file, ...wrapped.args],
      [Symbol.dispose]: () => Sandbox.cleanup(wrapped),
    }
  }
}
