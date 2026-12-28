import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { HostPrograms } from "@/process/host-programs"
import { gitSafety } from "@/util/git-safety"
import { GitGuard } from "./git-guard"

/**
 * The hooks that may run in a command that carries a login. Those in the git
 * directory of the project may: commands cannot write there, and Git LFS needs
 * them. A folder of the project's own (`core.hooksPath`, as husky uses) may
 * not: a command, or the project's author, can put anything in it.
 *
 * `writable` holds the folders that the sandbox lets the command change.
 * Returns the git settings to add to `env`, and the folder that is left out.
 */
export async function loginHooks(cwd: string, writable: string[], env: Record<string, string>) {
  const git = HostPrograms.which("git")
  const ask = (...args: string[]) =>
    new Promise<string>((resolve) => {
      if (!git) return resolve("")
      const safe = { ...process.env, ...gitSafety(process.env) }
      execFile(git, args, { cwd, env: safe, timeout: 2_000, killSignal: "SIGKILL" }, (error, stdout) =>
        resolve(error ? "" : stdout.trim()),
      )
    })
  const [common, configured] = await Promise.all([
    ask("rev-parse", "--path-format=absolute", "--git-common-dir"),
    ask("config", "--local", "--type=path", "--get", "core.hooksPath"),
  ])
  const real = (file: string) => realpath(file).catch(() => file)
  const own = common && path.join(common, "hooks")
  const kept =
    own &&
    (!HostPrograms.writable(own) || GitGuard.paths(await Promise.all(writable.map(real))).includes(await real(own)))
  const hooks = kept ? own : os.devNull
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
