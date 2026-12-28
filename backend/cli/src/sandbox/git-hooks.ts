import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { HostPrograms } from "@/process/host-programs"
import { gitSafety } from "@/util/git-safety"
import { GitGuard } from "./git-guard"

const real = (file: string) => realpath(file).catch(() => file)

/** Ask git about the repository at `cwd`. Empty when there is none, or no such
 * setting; undefined when git gives no answer. */
function ask(cwd: string, ...args: string[]) {
  const git = HostPrograms.which("git")
  const env = {
    ...process.env,
    ...gitSafety(process.env),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    LC_ALL: "C",
  }
  return new Promise<string | undefined>((resolve) => {
    if (!git) return resolve(undefined)
    const limits = { maxBuffer: 256 * 1024 * 1024, timeout: 5_000, killSignal: "SIGKILL" as const }
    execFile(git, args, { cwd, env, ...limits }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.replace(/\n$/, ""))
      const none = stderr.includes("not a git repository") || (args[0] === "config" && error.code === 1)
      resolve(none ? "" : undefined)
    })
  })
}

/** Whether a command could have written `name` in this git directory.
 * `writable` holds the folders that the sandbox lets commands change. */
async function changeable(common: string, name: string, writable: string[]) {
  const file = await real(path.join(common, name))
  return HostPrograms.writable(file) && !GitGuard.paths(await Promise.all(writable.map(real))).includes(file)
}

/** What `git clone`, a branch and a remote write into a config. None starts a program. */
const PLAIN_SETTING =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|extensions\.\w+|remote\..+\.(url|pushurl|fetch|tagopt)|branch\..+\.(remote|merge|rebase)|submodule\..+\.(url|active)|submodule\.active|user\.(name|email)|lfs\.repositoryformatversion)$/

/**
 * The first of `folders`, seen from `cwd`, whose repository has a setting that
 * could start a program, and that a command could have put there. `cloned` holds
 * the names of the repositories that the command itself makes. The config of
 * the project is protected; the one of a repository that a command made is not.
 */
export async function untrustedRepository(cwd: string, folders: string[], cloned: string[], writable: string[]) {
  // Each may be relative to one before it. The shell and git disagree on what is above a link.
  const places = new Set([cwd])
  for (const folder of folders) {
    const found = await Promise.all(
      [...places].map(async (from) => [path.resolve(from, folder), path.resolve(await real(from), folder)]),
    )
    // One that is not there can only be what a `git clone` in the same command makes.
    if (!found.flat().some((place) => existsSync(place) || cloned.includes(path.basename(place)))) return folder
    for (const place of found.flat()) places.add(place)
    if (places.size > 64) return cwd
  }
  const waiting = [...places].filter((item) => existsSync(item))
  const seen = new Set<string>()
  for (let place = waiting.pop(); place; place = waiting.pop()) {
    const common = await ask(place, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if (common === "") continue
    if (!common || common.includes("\n") || seen.size > 64) return place
    if (await changeable(common, "config", writable)) {
      const settings = await ask(place, "config", "--list", "--show-scope", "--name-only")
      const names = (settings ?? "").split("\n").filter((line) => line && !line.startsWith("command\t"))
      if (names.length === 0 || !names.every((line) => PLAIN_SETTING.test(line.split("\t")[1] ?? ""))) return place
    }
    // Its own settings are known now, so they do not choose this folder.
    const top = await ask(place, "rev-parse", "--path-format=absolute", "--show-toplevel")
    if (!top || top.includes("\n")) return place
    if (seen.has(top)) continue
    seen.add(top)
    // git also works in the repositories that are entries of this one.
    const entries = await ask(top, "ls-files", "--stage", "-z")
    if (entries === undefined) return place
    for (const entry of entries.split("\0").filter((line) => line.startsWith("160000 "))) {
      const inner = path.join(top, entry.slice(entry.indexOf("\t") + 1))
      if (existsSync(path.join(inner, ".git"))) waiting.push(inner)
    }
  }
}

/**
 * The hooks that may run in a command that carries a login. Those in the git
 * directory of the project may: commands cannot write there, and Git LFS needs
 * them. A folder of the project's own (`core.hooksPath`, as husky uses) may
 * not: a command, or the project's author, can put anything in it.
 *
 * Returns the git settings to add to `env`, and the folder that is left out.
 */
export async function loginHooks(cwd: string, writable: string[], env: Record<string, string>) {
  const [common, configured] = await Promise.all([
    ask(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ask(cwd, "config", "--type=path", "--get", "core.hooksPath"),
  ])
  const hooks = common && !(await changeable(common, "hooks", writable)) ? path.join(common, "hooks") : os.devNull
  const settings = { ...env, ...gitSafety(env) }
  const count = Number(settings.GIT_CONFIG_COUNT)
  const added = [
    ["core.hooksPath", hooks],
    // Not into a repository that this command, or one before it, put in the project.
    ["diff.ignoreSubmodules", "dirty"],
    ["push.recurseSubmodules", "no"],
  ]
  return {
    env: {
      ...settings,
      GIT_CONFIG_COUNT: String(count + added.length),
      ...Object.fromEntries(
        added.flatMap(([key, value], index) => [
          [`GIT_CONFIG_KEY_${count + index}`, key],
          [`GIT_CONFIG_VALUE_${count + index}`, value],
        ]),
      ),
      // A push to a folder runs the hooks of the repository there.
      GIT_ALLOW_PROTOCOL: "https:http:ssh:git",
    },
    skipped: configured && path.resolve(cwd, configured) !== hooks ? configured : undefined,
  }
}
