/**
 * Settings for git run by the app, outside the sandbox, in a project that a
 * sandboxed command can change.
 *
 * Git takes a folder as a repository through its `.git`, but also one that
 * itself holds `HEAD`, `objects` and `refs`, with the settings found there. A
 * sandboxed command can damage `.git` and lay out the project like that. A
 * `git fetch` would then start the program that `core.sshCommand` names. Git
 * before 2.38 ignores `safe.bareRepository`.
 *
 * Such a command can also create a repository inside the project and add it to
 * the index, and `git status` then looks inside it. Turning `core.fsmonitor` off
 * stops one way to start a program there. A filter is another, so a `status` or
 * `diff` by this app needs `--ignore-submodules=dirty` as well.
 *
 * Adds to the settings that `env` already passes to git.
 */
export function gitSafety(env: NodeJS.ProcessEnv): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0) || 0
  return {
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository",
    [`GIT_CONFIG_VALUE_${count}`]: "explicit",
    [`GIT_CONFIG_KEY_${count + 1}`]: "core.fsmonitor",
    [`GIT_CONFIG_VALUE_${count + 1}`]: "false",
  }
}
