import { execFile } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { HostPrograms } from "@/process/host-programs"
import { gitSafety } from "@/util/git-safety"

/**
 * The hooks that may run in a command that carries a login. Those in `.git` may:
 * commands cannot write there in the project's repository, and Git LFS needs
 * them. A folder of the project's own (`core.hooksPath`, as husky uses) may
 * not: a command, or the project's author, can put anything in it.
 *
 * Returns the git settings to add to `env`, and the folder that is left out.
 */
export async function loginHooks(cwd: string, env: Record<string, string>) {
  const git = HostPrograms.which("git")
  const ask = (...args: string[]) =>
    new Promise<string>((resolve) => {
      if (!git) return resolve("")
      const safe = { ...process.env, ...gitSafety(process.env) }
      execFile(git, args, { cwd, env: safe, timeout: 5_000, killSignal: "SIGKILL" }, (error, stdout) =>
        resolve(error ? "" : stdout.trim()),
      )
    })
  const [common, configured] = await Promise.all([
    ask("rev-parse", "--path-format=absolute", "--git-common-dir"),
    ask("config", "--local", "--type=path", "--get", "core.hooksPath"),
  ])
  const hooks = common ? path.join(common, "hooks") : os.devNull
  const settings = { ...env, ...gitSafety(env) }
  const count = Number(settings.GIT_CONFIG_COUNT)
  return {
    env: {
      ...settings,
      GIT_CONFIG_COUNT: String(count + 1),
      [`GIT_CONFIG_KEY_${count}`]: "core.hooksPath",
      [`GIT_CONFIG_VALUE_${count}`]: hooks,
    },
    skipped: configured && path.resolve(cwd, configured) !== hooks ? configured : undefined,
  }
}
