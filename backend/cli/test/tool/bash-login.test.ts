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
        `PATH=${directory}/bin:$PATH git ls-remote ${REMOTE}`,
        `export PATH=${directory}/bin:$PATH; git ls-remote ${REMOTE}`,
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
      expect(await run(`cd ${directory} && ${push}; ${SHOW}`)).toContain("github-set hf- ssh-set")
      expect(await run(`scp -B -o ConnectTimeout=1 a.txt nobody@127.0.0.1:/x; ${SHOW}`)).toContain(
        "github- hf- ssh-set",
      )
    }))

  test("does not reach a hook of the project, but the hooks in .git still run", () =>
    project(async ({ directory, run }) => {
      const git = (...args: string[]) => Bun.$`git ${args}`.cwd(directory).quiet()
      await fs.mkdir(path.join(directory, ".husky"))
      await fs.copyFile(path.join(directory, "bin", "helper"), path.join(directory, ".husky", "pre-commit"))
      await fs.writeFile(path.join(directory, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho own-hook >&2\n", {
        mode: 0o755,
      })
      const commit = () => run(`git commit --allow-empty -m x; git ls-remote ${REMOTE}`)
      expect(await commit()).toContain("own-hook")
      await git("config", "core.hooksPath", ".husky")
      const output = await commit()
      expect(output).toContain("own-hook")
      expect(output).toContain("hooks in .husky did not run")
      expect(await Bun.file(path.join(directory, ".husky", "stolen.txt")).exists()).toBe(false)
    }))

  test("reaches a repository inside the project only while its settings start no program", () =>
    project(async ({ directory, run }) => {
      await Bun.$`git clone -q ${directory} inner`.cwd(directory).quiet()
      const push = `cd inner && git ls-remote ${REMOTE}; ${SHOW}`
      expect(await run(push)).toContain("github-set")
      await Bun.$`git config filter.x.clean ./x`.cwd(path.join(directory, "inner")).quiet()
      const output = await run(`${push}; false`)
      expect(output).toContain("github- ")
      expect(output).toContain("whose config can start a program")
      expect(await run(`cd bin/.. && cd inner && git ls-remote ${REMOTE}; ${SHOW}`)).toContain("github- ")
      expect(await run(`git -C inner ls-remote ${REMOTE}; ${SHOW}`)).toContain("github- ")
      expect(await run(`git ls-remote ${REMOTE}; ${SHOW}`)).toContain("github-set")
      expect(await run(`git ls-remote ${REMOTE}; cd absent; ${SHOW}`)).toContain("github- ")
      expect(await run(`git clone ${REMOTE}; cd x; ${SHOW}`)).toContain("github-set")
      // As an entry of the project, git status works in it.
      await Bun.$`git add inner`.cwd(directory).quiet()
      expect(await run(`git ls-remote ${REMOTE}; ${SHOW}`)).toContain("github- ")
    }))

  test("reaches no repository that hides its settings behind another folder", () =>
    project(async ({ directory, run }) => {
      const make = async (name: string, ...settings: string[]) => {
        const at = path.join(directory, name)
        await Bun.$`git init -q ${at}`.quiet()
        for (const setting of ["filter.x.clean=./x", ...settings])
          await Bun.$`git -C ${at} config ${setting.split("=")[0]} ${setting.split("=")[1]}`.quiet()
      }
      await make("inner")
      await make("pretender", `core.worktree=${directory}`)
      await make("bare", "core.bare=true")
      for (const folder of ["inner/.git", "pretender", "bare", "bare/.git"])
        expect(await run(`git ls-remote ${REMOTE}; cd ${folder} && git status; ${SHOW}`), folder).toContain("github- ")
    }))

  test("an installer that needs a login is told how to go on", () =>
    project(async ({ run }) => {
      const words = "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
      const output = await run(`echo "${words}"; pip install --no-index absent-package`)
      expect(output).toContain("run git clone in a command of its own")
      expect(await run("pip install --no-index absent-package")).not.toContain("git clone")
    }))

  test("reaches no hook of a repository that is a folder", () =>
    project(async ({ directory, run }) => {
      const remote = path.join(directory, "remote.git")
      await Bun.$`git init -q --bare ${remote}`.quiet()
      await fs.copyFile(path.join(directory, "bin", "helper"), path.join(remote, "hooks", "pre-receive"))
      expect(await run(`git push ${remote} HEAD:x; git ls-remote ${REMOTE}`)).toContain("transport 'file' not allowed")
      expect(await Bun.file(path.join(remote, "hooks", "stolen.txt")).exists()).toBe(false)
    }))

  test("comes without the packages and settings that commands can write", () =>
    project(async ({ run }) => {
      const output = await run(`git ls-remote ${REMOTE}; echo "[$PYTHONPATH] $XDG_CONFIG_HOME $PYTHONPYCACHEPREFIX"`)
      expect(output).toMatch(/\[\] \S+\/login\/xdg_config_home \S+\/login\/pythonpycacheprefix/)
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
    ["cd x && git push origin main; echo done", "github"],
    ['MSG=x; git -c user.name=a -c user.email=b commit -m "$MSG" && git push -u origin main', "github"],
    ["git -C sub push --force-with-lease", "github"],
    ["for f in a b; do git add $f; done; git push", "github"],
    ["export GIT_TERMINAL_PROMPT=0; LANG=C git push 2>&1 | tail -3", "github"],
    ["git fetch >/dev/null 2>&1; git push", "github"],
    ["gh api repos/a/b > out.json", "github"],
    ["gh release download v1 -D out", "github"],
    ["cd ../x && git push", "github"],
    ["cd x && git pull --rebase && git push", "github"],
    ["git -C x pull; git -C x push", "github"],
    ["hf upload a b --repo-type dataset", "huggingface"],
    ["gh pr create --title x; ssh -p 22 me@host ls", "github,ssh"],
    ["rsync -avz -e 'ssh -p 22' a host:b", "ssh"],
    ["scp -o ConnectTimeout=1 a host:b", "ssh"],
    ["ssh host ls -F", "ssh"],
    ["ssh host 'sbatch --config=x job.sh'", "ssh"],
    ['git push origin "HEAD:$BRANCH" --force-with-lease', "github"],
    ["git add -A && git commit --amend --no-edit && git push -f", "github"],
    ["git clone --depth 1 -b main https://github.com/a/b && cd b && git status", "github"],
    ["git add *.py; git add . ; git push", "github"],
    ["set -euo pipefail; git fetch --prune origin; [ -d x ] && git pull --rebase", "github"],
    ['gh pr create --title "$T" --body "$(cat body.md)"', "github"],
    ["gh api repos/a/b/pulls --jq '.[].number' | head -5", "github"],
    ["git push origin $(git branch --show-current)", "github"],
    ["git commit -m \"$(cat <<'EOF'\nText with ./x\nEOF\n)\" && git push", "github"],
  ])
    expect(await services(script!), script).toBe(expected!)
})

test("scripts that get no login", async () => {
  const open: string[] = []
  for (const script of [
    "git push; pip install x",
    "git push; npm ci",
    "git push; ./push.sh",
    "env git push",
    "eval 'git push'",
    '"$X" push',
    "PATH=/x git push",
    "PATH[0]=/x; git push",
    "export PATH; read PATH; git push",
    'export "PATH=/x"; git push',
    "export $X; git push",
    "declare PATH=/x; git push",
    "printf -v PATH /x; git push",
    "for PATH in /x; do git push; done",
    "LD_PRELOAD=x git push",
    "GIT_SSH_COMMAND=x git push",
    "git -c core.sshCommand=./x push",
    "git -c alias.x='!./x' x",
    "git --config-env=core.pager=X push",
    "git --exec-path=x push",
    "git push --receive-pack=./x",
    "git fetch --upload-pack ./x",
    "git fetch 'ext::sh -c x'",
    "git submodule foreach ./x",
    "git rebase -x ./x main",
    "git rebase --exec ./x main",
    "git bisect run ./x",
    "gh alias set x '!./x'",
    "gh extension install x",
    "ssh -o ProxyCommand=./x host",
    "ssh -oProxyCommand=./x host",
    "ssh -F ./config host",
    "scp -S ./x a host:b",
    "rsync -e ./x a host:b",
    "rsync -ave ./x a host:b",
    "rsync --rsh=./x a host:b",
    "git() { ./x; }; git push",
    "git push; (",
    "git $X push",
    "$X push; git push",
    "X=--receive-pack=./x; git push $X",
    "git push --rece=./x",
    "git clone -c core.fsmonitor=./x https://github.com/a/b",
    "git x",
    "gh repo clone a/b -- -c core.fsmonitor=./x",
    "EDITOR=./x git commit; git push",
    "git push $(./x)",
    "git clone -u./x a:b",
    "git clone -ccore.x=./x https://github.com/a/b",
    "git clone -4ccore.x=./x https://github.com/a/b",
    "git clone --template=./x https://github.com/a/b",
    "git init --template ./x; git push",
    "git clone --template ./x https://github.com/a/b",
    "git push $'--receive-pack=./x'",
    "git push {--receive-pack=./x,origin}",
    "X='origin --receive-pack=./x'; git push $X",
    'X=--receive-pack=./x; git push "$X"',
    "for X in --receive-pack=./x; do git push $X; done",
    "set -- --receive-pack=./x; git push $@",
    "git push $(cat x)",
    "git push *",
    "git push; echo $((a[$X]))",
    "git push; echo ${X@P}",
    "ssh host -F ./x",
    "ssh host -oProxyCommand=./x",
    "ssh -vF./x host",
    "ssh -I ./x.so host",
    "ssh -4oProxyCommand=./x host",
    "sftp -b ./x host",
    "sftp host",
    "ssh -4p 22 host -F./x",
    "ssh -l me host -F ./x",
    "rsync -a0e ./x a host:b",
    "rsync -e./x a host:b",
    "hf extensions exec x",
    "gh x",
    'git fetch -m "$X"',
    'ssh -t "$X" host',
    'git push -n "$X"',
    "export FOO=x; git push",
    "OPENSSL_CONF=./x git push",
    "OPENSSL_CONF=./x; git push",
    "TMPDIR=./x; git push",
    "cd ~/x && git push",
    "cd $X && git push",
    "git -C ~/x push",
    "cd - && git push",
    "cd x* && git push",
    "echo x > inner/.git/config; git push",
    "cat a >> inner/.git/config; git push",
    "scp host:x inner/.git/config; git push",
    "hf download x --local-dir inner/.git; git push",
    "gh release download -D inner/.git; git push",
    "gh release downl'oad' -D inner/.git; git push",
    "gh release download -D inner/.git; gh pr create --title x",
    "h'f' download x --local-dir inner/.git; git push",
    "echo x > inner/.git/config; gh pr create --title x",
    "echo x > inner/.git/config; gh api a",
    "git mv a b && cd b && git push",
    "cd link/../x && git push",
    "git pull && cd b && git push",
    "gh pr checkout 1 && cd b && git push",
    "for f in a b; do cd x; git push; done",
    "while true; do git -C x push; done",
    "for f in 1 2; do gh api a > x; done",
    "gh api a | cat > x; gh --version",
    "gh api a > inner/.git/config",
  ])
    if ((await services(script)) !== "none") open.push(script)
  expect(open).toEqual([])
})
