/**
 * Have git use a folder as a repository only through its `.git`.
 *
 * Git also accepts a folder that itself holds `HEAD`, `objects` and `refs`, and
 * then takes its settings from there. A sandboxed command can damage `.git` and
 * lay out the project like that, and a `git fetch` by this app, outside the
 * sandbox, would start the program that `core.sshCommand` names there. Git
 * before 2.38 ignores this.
 *
 * Adds to the settings that `env` already passes to git.
 */
export function onlyGitFolders(env: NodeJS.ProcessEnv): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0) || 0
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${count}`]: "explicit",
  }
}
