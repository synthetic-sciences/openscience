import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { BashTool } from "../../src/tool/bash"
import { Instance } from "../../src/project/instance"
import { executionSession, tmpdir } from "../fixture/fixture"
import type { PermissionNext } from "../../src/permission/next"
import { HostCredentials } from "../../src/credentials/host"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Network } from "../../src/settings/network"

async function harness() {
  const session = await executionSession()
  const requests: Array<Omit<PermissionNext.Request, "id" | "sessionID" | "tool">> = []
  return {
    requests,
    ctx: {
      sessionID: session.id,
      messageID: "",
      callID: "",
      agent: "research",
      abort: AbortSignal.any([]),
      messages: [],
      metadata: () => {},
      ask: async (request: Omit<PermissionNext.Request, "id" | "sessionID" | "tool">) => {
        requests.push(request)
      },
    },
  }
}

describe("tool.bash network escalation", () => {
  test("a command that reaches the network asks for its destination before running", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await BashTool.init()
        const { ctx, requests } = await harness()
        // Connection refused fails fast on a closed local port; the approval
        // path is exercised regardless of what the destination answers.
        await bash
          .execute({ command: "curl -sS -m 2 http://127.0.0.1:9/health", description: "Probe a closed port" }, ctx)
          .catch(() => undefined)
        const network = requests.find((request) => request.permission === "network")
        if (!Sandbox.describe().available) {
          // Without an enforced sandbox the network is already reachable; no
          // approval is asked and no escalation is needed.
          expect(network).toBeUndefined()
          return
        }
        expect(network).toBeDefined()
        expect(network?.patterns).toEqual(["127.0.0.1"])
        expect(network?.always).toEqual(["127.0.0.1"])
        expect(network?.metadata.network).toMatchObject({ host: "127.0.0.1", hosts: ["127.0.0.1"] })
        expect(String((network?.metadata.network as { commands: string[] }).commands[0])).toContain(
          "curl -sS -m http://127.0.0.1:9/health".replace(" -m ", " -m "),
        )
        expect(network?.metadata.shell).toEqual({ command: "curl -sS -m 2 http://127.0.0.1:9/health" })
      },
    })
  })

  test("local work never asks for the network", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await BashTool.init()
        const { ctx, requests } = await harness()
        await bash.execute({ command: "git status --short && echo done", description: "Inspect the tree" }, ctx)
        expect(requests.some((request) => request.permission === "network")).toBe(false)
      },
    })
  })

  test("a named remote resolves to its host for the approval", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await Bun.$`git remote add origin https://github.com/acme/repo.git`.cwd(tmp.path).quiet()
        const bash = await BashTool.init()
        const { ctx, requests } = await harness()
        await bash
          .execute(
            {
              command: "git ls-remote origin HEAD",
              description: "Check the remote",
              timeout: 3_000,
              workdir: tmp.path,
            },
            ctx,
          )
          .catch(() => undefined)
        const network = requests.find((request) => request.permission === "network")
        if (!Sandbox.describe().available) return
        expect(network?.patterns).toEqual(["github.com"])
      },
    })
  })
})

describe.skipIf(!Sandbox.available())("tool.bash with a list of hosts", () => {
  const managed = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!
  const token = process.env.GH_TOKEN
  // HostCredentials sets this variable, and only for an approved command. GH_TOKEN
  // cannot tell: one that the user exported is in the environment of every command.
  const LOGIN = 'echo "login=${GIT_SSH_COMMAND:+yes}."'

  beforeEach(() => {
    process.env.GH_TOKEN = "fixture-login"
    HostCredentials.forget()
  })
  afterEach(async () => {
    if (token === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = token
    HostCredentials.forget()
    RunPaths.reset()
    await fs.rm(managed, { recursive: true, force: true })
    await Network.unblock("listed.example")
    await Network.set(Network.defaults())
  })

  /** Run commands as an agent whose every request is approved, which is what --auto-approve does. */
  async function run(network: "deny" | "allowlist", custom: string[], commands: string[], same = false) {
    await using tmp = await tmpdir({ git: true })
    await fs.mkdir(managed, { recursive: true })
    await Bun.write(path.join(managed, "openscience.json"), JSON.stringify({ sandbox: { network } }))
    await Network.set({ allowlistEnabled: false, enabled: [], custom })
    return await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        await Bun.$`git remote add web https://github.com/acme/repo.git`.cwd(tmp.path).quiet()
        await Bun.$`git remote add keys git@github.com:acme/repo.git`.cwd(tmp.path).quiet()
        const bash = await BashTool.init()
        const results: { asked: boolean; checked: boolean; output: string }[] = []
        const shared = await harness()
        for (const command of commands) {
          const { ctx, requests } = same ? shared : await harness()
          const result = await bash.execute(
            { command: `${command}; ${LOGIN}`, description: "Reach a host", workdir: tmp.path, timeout: 20_000 },
            ctx,
          )
          results.push({
            asked: requests.some(
              (request) =>
                request.permission === "network" && !(request.metadata.network as { listed?: boolean }).listed,
            ),
            // A listed host needs no approval, but a rule that denies it must still be asked about.
            checked: requests.some((request) => request.permission === "network"),
            output: result.output,
          })
        }
        return results
      },
    })
  }

  test("a run with its own list never asks, gives no logins, and refuses other hosts", async () => {
    RunPaths.set({ hosts: ["pypi.org"] })
    const results = await run(
      "allowlist",
      ["unlisted.example"],
      ["curl -sS -m 5 https://unlisted.example", "ssh -o BatchMode=yes me@lab.example.edu true"],
    )
    for (const result of results) {
      expect(result.asked).toBe(false)
      expect(result.checked).toBe(true)
      expect(result.output).toContain("login=.")
    }
    expect(results[0]!.output).toContain("403")
  }, 60_000)

  test("the setting asks only for what the list cannot answer", async () => {
    const local = "-o BatchMode=yes -o ConnectTimeout=1 -o ProxyCommand=false"
    // Only git, gh, hf and the ssh programs get a login, and only when they stand alone.
    const cases: [command: string, asked: boolean, login?: boolean][] = [
      ["pip download --no-index nothing-here", false],
      ["curl -sS -m 1 http://api.listed.example/", false],
      ["git ls-remote web --help", false],
      ["curl -sS -m 1 http://unlisted.example/", true],
      ["pip download --no-index nothing-here; curl -sS -m 1 http://unlisted.example/", true],
      ["curl -sS -m 1 $NOWHERE", true],
      [`ssh ${local} me@listed.example true`, true, true],
      [`GIT_SSH_COMMAND='ssh ${local}' git ls-remote keys`, true],
      ["git ls-remote missing", true, true],
    ]
    const results = await run(
      "allowlist",
      ["pypi.org", "pythonhosted.org", "listed.example", "github.com"],
      cases.map((item) => item[0]),
    )
    results.forEach((result, index) => {
      expect(result.asked, cases[index]![0]).toBe(cases[index]![1])
      expect(result.checked, cases[index]![0]).toBe(true)
      expect(result.output, cases[index]![0]).toContain(cases[index]![2] ? "login=yes." : "login=.")
    })
  }, 90_000)

  test("a blocked host, and an index whose files are elsewhere, still ask", async () => {
    await Network.block("listed.example")
    const results = await run(
      "allowlist",
      ["pypi.org", "listed.example"],
      ["curl -sS -m 1 http://listed.example/", "pip download --no-index nothing-here"],
    )
    expect(results.map((result) => result.asked)).toEqual([true, true])
  }, 60_000)

  test("a listed host that wants a login says so, and the next try asks", async () => {
    const [first, second] = await run(
      "allowlist",
      ["listed.example"],
      // The words of git when it has no login. The host itself does not exist.
      Array(2).fill(
        "printf \"fatal: could not read Username for 'http://listed.example': terminal prompts disabled\\n\" >&2; git ls-remote http://listed.example/repo.git",
      ),
      true,
    )
    expect(first!.asked).toBe(false)
    expect(first!.output).toContain("needs a login")
    expect(second!.asked).toBe(true)
    expect(second!.output).toContain("login=yes.")
  }, 60_000)

  test("without the setting, the list changes nothing", async () => {
    const [result] = await run("deny", ["pypi.org", "pythonhosted.org"], ["pip download --no-index nothing-here"])
    expect(result!.asked).toBe(true)
    expect(result!.output).toContain("login=.")
  }, 60_000)
})
