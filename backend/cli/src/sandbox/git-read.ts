import fs from "node:fs/promises"
import { Sandbox } from "./sandbox"
import { Config } from "../config/config"
import { OpenScience } from "../openscience"
import { Instance } from "../project/instance"
import { Vcs } from "../project/vcs"
import { Filesystem } from "../util/filesystem"
import { GitOutput } from "../util/git-output"
import { ProcessOutput } from "../util/process-output"

/**
 * A git read in a folder whose repository may not be the project's: a command
 * can create one anywhere in the project, with a filter in its config that
 * `git status` and `git diff` start. No option turns every filter off, so this
 * runs git in the sandbox, without network or a writable folder. When the
 * sandbox is off, git runs directly, as the agent's own commands do.
 */
export namespace GitRead {
  /** No key of the app's, even unsandboxed: a filter gets this environment. The
   * person's git settings, such as `core.autocrlf`, apply where git can read them. */
  function environment(sandboxed: boolean) {
    const env = {
      ...OpenScience.kernelEnv(process.env),
      PATH: process.env.PATH,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
    }
    if (sandboxed) return env
    const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = process.env
    return { ...env, GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM }
  }

  export async function run(args: string[], cwd: string, options: GitOutput.Options = {}) {
    const folder = await fs.realpath(cwd)
    // The repository's own settings decide these two (`core.worktree`), so they
    // grant nothing beyond this folder and the project.
    const found = await Promise.all([
      GitOutput.text(["rev-parse", "--show-toplevel"], cwd),
      GitOutput.text(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd),
    ])
    const project = [Instance.directory, ...(Instance.project.vcs === "git" ? [Instance.worktree] : [])]
    const allowed = await Promise.all(
      [folder, ...project, await Vcs.metadataRoot()].map((root) => root && fs.realpath(root).catch(() => undefined)),
    )
    const readable = (await Promise.all(found.map((item) => item && fs.realpath(item).catch(() => undefined)))).filter(
      (item): item is string => !!item && allowed.some((root) => !!root && Filesystem.contains(root, item)),
    )
    const wrapped = Sandbox.wrapArgv({
      file: "git",
      args,
      workspace: [],
      readable: [folder, ...readable],
      unreadable: OpenScience.kernelSensitivePaths(),
      options: { ...(await Config.trustedSandbox()), network: "deny" },
    })
    try {
      const proc = Bun.spawn([wrapped.file, ...wrapped.args], {
        cwd,
        env: environment(wrapped.sandboxed),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      })
      return await ProcessOutput.collect(proc, {
        maxBytes: options.maxBytes ?? GitOutput.MAX_BYTES,
        timeoutMs: options.timeoutMs ?? GitOutput.TIMEOUT_MS,
        signal: options.signal,
      })
    } finally {
      Sandbox.cleanup(wrapped)
    }
  }
}
