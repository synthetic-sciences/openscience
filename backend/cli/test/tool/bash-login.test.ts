import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { HostCredentials } from "../../src/credentials/host"
import { HostPrograms } from "../../src/process/host-programs"
import { Instance } from "../../src/project/instance"
import { Sandbox } from "../../src/sandbox/sandbox"
import { BashTool } from "../../src/tool/bash"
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
})

test("which scripts may have which logins", () => {
  const services = (commands: string[], assigned: string[] = []) => {
    const found = NetworkCommands.logins(
      commands.map((command) => command.split(" ")),
      assigned,
    )
    return found.other ?? [...found.services].join()
  }
  expect(services(["cd x", "git push", "echo done"], ["MSG"])).toBe("github")
  expect(services(["hf upload a b"])).toBe("huggingface")
  expect(services(["gh pr create", "ssh host"])).toBe("github,ssh")
  for (const other of ["pip install x", "npm ci", "python x.py", "./push.sh", "sh x", "env git", "eval x", '"$X" push'])
    expect(services(["git push", other]), other).toBe(other.split(" ")[0]!)
  for (const name of ["PATH", "LD_PRELOAD", "GIT_SSH_COMMAND", "https_proxy"])
    expect(services(["git push"], [name]), name).toBe(name)
})
