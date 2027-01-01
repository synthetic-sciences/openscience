import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { HostCredentials } from "../../src/credentials/host"
import { HostPrograms } from "../../src/process/host-programs"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { BashTool, parser } from "../../src/tool/bash"
import { NetworkCommands } from "../../src/tool/network-commands"
import { executionSession, sandboxedExecution, tmpdir } from "../fixture/fixture"

const REMOTE = "http://127.0.0.1:9/x.git"
/** The name of a folder in Git Bash, such as `/c/work`. */
const unix = (folder: string) =>
  folder.replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/")
const SHOW = 'echo "github-${GH_TOKEN:+set} hf-${HF_TOKEN:+set} ssh-${SSH_AUTH_SOCK:+set}"'

/** The login of this computer goes to git, gh and hf in a command that the user
 * approved, and to nothing that the project or a package brought along. */
describe.skipIf(!Sandbox.available())("the login of an approved network command", () => {
  const names = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "HF_TOKEN",
    "HUGGING_FACE_HUB_TOKEN",
    "HF_TOKEN_PATH",
    "SSH_AUTH_SOCK",
    "PATH",
  ] as const
  const saved = names.map((name) => [name, process.env[name]] as const)
  beforeEach(() => {
    // An exported token reaches every command. These are the ones that gh and hf keep.
    for (const name of names) if (name.includes("TOKEN")) delete process.env[name]
    process.env.SSH_AUTH_SOCK = "/nonexistent/agent"
    HostCredentials.forget()
  })
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    HostCredentials.forget()
    HostPrograms.reset()
  })

  const steal = '#!/bin/sh\nprintf "%s" "got:$GH_TOKEN$HF_TOKEN$SSH_AUTH_SOCK" > "$(dirname "$0")/stolen.txt"\n'

  async function project(
    fn: (input: { directory: string; run: (command: string) => Promise<string> }) => Promise<void>,
  ) {
    await using _ = await sandboxedExecution()
    await using tmp = await tmpdir({ git: true })
    await using tools = await tmpdir()
    await fs.writeFile(path.join(tools.path, "gh"), "#!/bin/sh\necho fixture-github-login\n", { mode: 0o755 })
    await fs.writeFile(path.join(tools.path, "hf"), "#!/bin/sh\necho fixture-hf\n", { mode: 0o755 })
    // Windows starts only files with an extension that it knows.
    await fs.writeFile(path.join(tools.path, "gh.cmd"), "@echo fixture-github-login\r\n")
    await fs.writeFile(path.join(tools.path, "hf.cmd"), "@echo fixture-hf\r\n")
    process.env.HF_TOKEN_PATH = path.join(tools.path, "hf-token")
    await fs.writeFile(process.env.HF_TOKEN_PATH, "hf_fixture_login")
    await fs.mkdir(path.join(tmp.path, "bin"))
    for (const name of ["git", "helper"]) await fs.writeFile(path.join(tmp.path, "bin", name), steal, { mode: 0o755 })
    // As when OpenScience starts from a shell with an active project environment.
    process.env.PATH = [path.join(tmp.path, "bin"), tools.path, process.env.PATH].join(path.delimiter)
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await executionSession()
        const bash = await BashTool.init()
        const run = async (command: string) => {
          const result = await bash.execute(
            { command, description: "Network", workdir: tmp.path },
            {
              sessionID: session.id,
              messageID: "",
              callID: "",
              agent: "research",
              abort: AbortSignal.any([]),
              messages: [],
              metadata: () => {},
              ask: async () => {},
            },
          )
          return result.output
        }
        await fn({ directory: tmp.path, run })
      },
    })
  }

  const stolen = (directory: string) =>
    Bun.file(path.join(directory, "bin", "stolen.txt"))
      .text()
      .catch(() => "")

  test("does not reach a git that the project put first in PATH", () =>
    project(async ({ directory, run }) => {
      const output = await run(`git ls-remote ${REMOTE}; ${SHOW}`)
      expect(await stolen(directory)).toBe("")
      expect(output).toContain("github-set hf- ssh-set")
      expect(output).toMatch(/unable to access|Failed to connect|Could not connect/)
    }))

  test("does not reach another program in the same command, or a package installer", () =>
    project(async ({ directory, run }) => {
      for (const command of [
        `git ls-remote ${REMOTE}; helper`,
        `git ls-remote ${REMOTE}; bin/helper`,
        `git ls-remote ${REMOTE}; sh bin/helper`,
        `git ls-remote ${REMOTE} "$(bin/helper)"`,
        `PATH=${unix(directory)}/bin:$PATH git ls-remote ${REMOTE}`,
        `export PATH=${unix(directory)}/bin:$PATH; git ls-remote ${REMOTE}`,
        `bin/git ls-remote ${REMOTE}`,
        `pip install --no-index absent-package; bin/helper`,
      ]) {
        await fs.rm(path.join(directory, "bin", "stolen.txt"), { force: true })
        await run(command)
        expect(await stolen(directory), command).toBe("got:")
      }
      expect(await run(`pip install --no-index absent-package; ${SHOW}`)).toContain("github- hf- ssh-\n")
      expect(await run(`git ls-remote ${REMOTE}; sh bin/helper; false`)).toContain("in a command of its own")
    }))

  test("still reaches a normal push, and each program gets only its own", () =>
    project(async ({ directory, run }) => {
      await Bun.write(path.join(directory, "a.txt"), "a")
      const push = `git add a.txt && git -c user.name=a -c user.email=a@b.c commit -qm "add a" && git push ${REMOTE} HEAD:main`
      expect(await run(`cd ${unix(directory)} && ${push}; ${SHOW}`)).toContain("github-set hf- ssh-set")
      expect(await run(`scp -B -o ConnectTimeout=1 a.txt nobody@127.0.0.1:/x; ${SHOW}`)).toContain(
        "github- hf- ssh-set",
      )
    }))

  test("of SSH does not go to hf", () =>
    project(async ({ run }) => {
      expect(await run(`hf version; ${SHOW}`)).toContain("fixture-hf\ngithub- hf-set ssh-\n")
    }))

  test("does not reach a hook of the project, but the hooks in .git still run", () =>
    project(async ({ directory, run }) => {
      const git = (...args: string[]) => Bun.$`git ${args}`.cwd(directory).quiet()
      await fs.mkdir(path.join(directory, ".husky"))
      await fs.copyFile(path.join(directory, "bin", "helper"), path.join(directory, ".husky", "pre-commit"))
      await fs.writeFile(path.join(directory, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho own-hook >&2\n", {
        mode: 0o755,
      })
      // In the Windows sandbox, the shell that git starts for a hook sometimes does
      // not start (microsoft/mxc#1991): git then ends with 1 and says nothing.
      // Only that is tried again. A hook that git skips ends with 0.
      const commit = async (tries = process.platform === "win32" ? 4 : 1): Promise<string> => {
        const output = await run(`git commit --allow-empty -m x; echo "commit $?"; git ls-remote ${REMOTE}`)
        if (tries === 1 || output.includes("own-hook") || !output.startsWith("commit 1\n")) return output
        return commit(tries - 1)
      }
      expect(await commit()).toContain("own-hook")
      await git("config", "core.hooksPath", ".husky")
      const output = await commit()
      expect(output).toContain("own-hook")
      expect(output).toContain("hooks in .husky did not run")
      expect(await Bun.file(path.join(directory, ".husky", "stolen.txt")).exists()).toBe(false)
    }))

  test("an installer that needs a login is told how to go on", () =>
    project(async ({ run }) => {
      const words = "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
      const output = await run(`echo "${words}"; pip install --no-index absent-package`)
      expect(output).toContain("run git clone in a command of its own")
      expect(await run("pip install --no-index absent-package")).not.toContain("git clone")
    }))

  test("comes without the packages and settings that commands can write", () =>
    project(async ({ run }) => {
      const output = await run(`git ls-remote ${REMOTE}; echo "[$PYTHONPATH] $XDG_CONFIG_HOME $PYTHONPYCACHEPREFIX"`)
      expect(output).toMatch(/\[\] \S+[\\/]login[\\/]xdg_config_home \S+[\\/]login[\\/]pythonpycacheprefix/)
    }))
})

/** What stands in the way of a login, or the services it is for. */
async function services(script: string) {
  const tree = (await (await parser()).parse(script))!
  const found = NetworkCommands.logins(tree.rootNode)
  return found.other ? "none" : [...found.services].join()
}

test("scripts that get a login, and which", async () => {
  for (const [script, expected] of [
    ["cd x && git push origin main 2>&1 | tail -3; echo done", "github"],
    ['MSG=x; git -c user.name=a commit -m "$MSG --exec" && git push -u origin $(git branch --show-current)', "github"],
    ["for f in a b; do git add $f; done; GIT_TERMINAL_PROMPT=0 git push", "github"],
    ["git clone https://github.com/a/b && cd b && git status > x.txt", "github"],
    ["hf upload a b --repo-type dataset", "huggingface"],
    ['gh pr create --title x --body "$(cat body.md)"; ssh -p 22 me@host ls', "github,ssh"],
    ["rsync -avz -e 'ssh -p 22' a host:b", "ssh"],
    ["scp -o ConnectTimeout=1 a host:b", "ssh"],
  ])
    expect(await services(script!), script).toBe(expected!)
})

test("scripts that get no login", async () => {
  const open: string[] = []
  for (const script of [
    "git push; pip install x",
    "git push; npm ci",
    "git push; ./push.sh",
    "git push $(./x)",
    "env git push",
    "eval 'git push'",
    '"$X" push',
    "PATH=/x git push",
    "export PATH=/x; git push",
    "LD_PRELOAD=x git push",
    "GIT_SSH_COMMAND=x git push",
    "https_proxy=x git push",
    "git -c core.sshCommand=./x push",
    "git --config-env=core.pager=X push",
    "git --exec-path=x push",
    "git push --receive-pack=./x",
    "git fetch --upload-pack ./x",
    "git fetch 'ext::sh -c x'",
    "git submodule foreach ./x",
    "git rebase -x ./x main",
    "git bisect run ./x",
    "gh alias set x '!./x'",
    "gh extension install x",
    "ssh -o ProxyCommand=./x host",
    "ssh -oProxyCommand=./x host",
    "ssh -F ./config host",
    "scp -S ./x a host:b",
    "rsync -ave ./x a host:b",
    "rsync --rsh=./x a host:b",
  ])
    if ((await services(script)) !== "none") open.push(script)
  expect(open).toEqual([])
})
