import { Sandbox } from "./sandbox"
import { Config } from "../config/config"
import { OpenScience } from "../openscience"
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
  export async function run(args: string[], cwd: string, options: GitOutput.Options = {}) {
    const top = await GitOutput.text(["rev-parse", "--show-toplevel"], cwd)
    const common = await GitOutput.text(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd)
    const wrapped = Sandbox.wrapArgv({
      file: "git",
      args,
      workspace: [],
      readable: [cwd, top, common].filter((value): value is string => !!value),
      unreadable: OpenScience.kernelSensitivePaths(),
      options: { ...(await Config.trustedSandbox()), network: "deny" },
    })
    try {
      const proc = Bun.spawn([wrapped.file, ...wrapped.args], {
        cwd,
        env: { ...OpenScience.kernelEnv(process.env), GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat" },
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
