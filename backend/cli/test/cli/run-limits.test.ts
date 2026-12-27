import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { claimSandbox, takeRunPaths } from "../../src/cli/cmd/run"
import { Config } from "../../src/config/config"
import { PermissionNext } from "../../src/permission/next"
import { HostPrograms } from "../../src/process/host-programs"
import { Instance } from "../../src/project/instance"
import { EgressRuntime } from "../../src/sandbox/egress-runtime"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Session } from "../../src/session"
import { SessionFilesystem } from "../../src/session/filesystem"
import { TaskTool } from "../../src/tool/task"
import { ToolVisibility } from "../../src/tool/visibility"
import { fullAccessExecution, tmpdir } from "../fixture/fixture"

afterEach(() => RunPaths.reset())

const within = async (fn: (directory: string) => Promise<void>) => {
  await using tmp = await tmpdir({ git: true })
  await Instance.provide({ directory: tmp.path, fn: () => fn(tmp.path) })
}

/** Commands reach the hosts of the Network page, as a user can set it. */
async function listed(fn: () => Promise<void>) {
  const before = await Config.trustedSandbox()
  await Config.setSandbox({ enabled: true, network: "allowlist" })
  try {
    await fn()
  } finally {
    await Config.setSandbox({ enabled: before.enabled, network: before.network })
  }
}

describe.skipIf(process.platform === "win32")("--sandbox-allow-host none", () => {
  test("closes the network, whatever the setting is, and nothing opens it", async () => {
    await listed(() =>
      within(async (directory) => {
        expect((await Config.trustedSandbox()).network).toBe("allowlist")
        takeRunPaths({ sandboxAllowHost: "none" })
        const options = await Config.trustedSandbox()
        expect(options.network).toBe("deny")
        if (!Sandbox.available()) return
        const plan = Sandbox.wrapArgv({
          file: "/bin/sh",
          args: ["-c", "true"],
          workspace: [directory],
          escalateNetwork: true,
          options,
        })
        expect(plan.args.join(" ")).toMatch(/--unshare-net|deny network/)
        expect(plan.args.join(" ")).not.toContain("HTTPS_PROXY")
      }),
    )
  })

  test("stands alone", () => {
    expect(() => takeRunPaths({ sandboxAllowHost: ["none", "pypi.org"] })).toThrow(/none/)
    expect(RunPaths.flagged()).toBe(false)
  })

  test.skipIf(!Sandbox.available())("starts no proxy, also when an administrator denies the network", async () => {
    const managed = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!
    await fs.mkdir(managed, { recursive: true })
    try {
      await Bun.write(path.join(managed, "openscience.json"), JSON.stringify({ sandbox: { network: "deny" } }))
      await EgressRuntime.stop()
      await within(async () => {
        takeRunPaths({ sandboxAllowHost: "none" })
        await claimSandbox()
      })
    } finally {
      await fs.rm(managed, { recursive: true, force: true })
    }
  })
})

describe.skipIf(process.platform === "win32")("--deny", () => {
  const allow: PermissionNext.Ruleset = [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "modal", pattern: "*", action: "allow" },
    { permission: "task", pattern: "biology", action: "allow" },
  ]

  test("stops the run for a name that does not exist, and names the ones that do", () => {
    for (const name of ["remote-compute", "", "*", "write"])
      expect(() => takeRunPaths({ deny: ["modal", name] }), name).toThrow(/remote_compute/)
    expect(() => takeRunPaths({ deny: "modal", attach: "http://127.0.0.1:9" })).toThrow(/--deny.*--attach/)
    expect(() => takeRunPaths({ deny: "network", sandboxAllowHost: "pypi.org" })).toThrow(/network/)
    expect(RunPaths.flagged()).toBe(false)
    takeRunPaths({ deny: "network", sandboxAllowHost: "none" })
    expect(RunPaths.flagged()).toBe(true)
  })

  test("wins over every rule, whatever its pattern, and hides the tool", () => {
    takeRunPaths({ deny: ["modal", "task", "edit"] })
    expect(PermissionNext.evaluate("modal", "any", allow).action).toBe("deny")
    expect(PermissionNext.evaluate("task", "biology", allow).action).toBe("deny")
    expect(PermissionNext.evaluate("remote_compute", "any", allow).action).toBe("allow")
    for (const tool of ["modal", "task", "write", "apply_patch"])
      expect(ToolVisibility.enabled(tool, { permission: allow }), tool).toBe(false)
    expect(ToolVisibility.enabled("bash", { permission: allow })).toBe(true)
    RunPaths.reset()
    expect(PermissionNext.evaluate("modal", "any", allow).action).toBe("allow")
  })

  test("refuses a request without asking anybody, in each access mode", () =>
    within(async () => {
      takeRunPaths({ deny: ["modal", "remote_compute", "network"] })
      for (const mode of [undefined, "ask", "approve", "full"] as const)
        for (const permission of ["modal", "remote_compute", "network", "web_egress"])
          await expect(
            PermissionNext.ask(
              {
                sessionID: "ses_test",
                permission,
                patterns: ["x"],
                always: [],
                metadata: { network: { listed: true } },
                ruleset: allow,
                mode,
              },
              AbortSignal.timeout(1000),
            ),
            `${mode} ${permission}`,
          ).rejects.toBeInstanceOf(PermissionNext.DeniedError)
    }))

  test("covers each tool of OpenScience that reaches outside services", () => {
    const names = ["websearch", "codesearch", "literature", "generate_image", "drive_source", "github_source", "mcp"]
    takeRunPaths({ deny: names })
    for (const name of names) expect(PermissionNext.evaluate(name, "any", allow).action, name).toBe("deny")
    for (const tool of ["codesearch", "literature", "generate_image", "drive_source", "github_source"])
      expect(ToolVisibility.enabled(tool, { permission: allow }), tool).toBe(false)
  })

  test("task: refuses a subagent that a command starts, which no request covers", () =>
    within(async () => {
      takeRunPaths({ deny: "task" })
      const tool = await TaskTool.init()
      await expect(
        tool.execute({ description: "x", prompt: "x", subagent_type: "explore" }, {
          sessionID: (await Session.create({})).id,
          messageID: "msg_test",
          agent: "research",
          abort: new AbortController().signal,
          messages: [],
          extra: { bypassAgentCheck: true },
          metadata: () => {},
          ask: async () => {},
        } as unknown as Parameters<typeof tool.execute>[1]),
      ).rejects.toBeInstanceOf(PermissionNext.DeniedError)
    }))

  test("network: closes the hosts of the Network page too", async () => {
    await listed(() =>
      within(async () => {
        takeRunPaths({ deny: "network" })
        expect((await Config.trustedSandbox()).network).toBe("deny")
      }),
    )
  })

  test("needs the sandbox", () =>
    within(async () => {
      await using _full = await fullAccessExecution()
      takeRunPaths({ deny: "modal" })
      await expect(claimSandbox()).rejects.toThrow(/--deny needs the sandbox/)
    }))

  test("knows every permission that the source asks for", async () => {
    const root = path.resolve(import.meta.dir, "../../src")
    const names = new Set<string>()
    const glob = new Bun.Glob("{tool,session,compute,mcp,browser,study}/**/*.ts")
    for await (const file of glob.scan({ cwd: root, absolute: true }))
      for (const match of (await Bun.file(file).text()).matchAll(/permission: "([a-z_]+)"/g)) names.add(match[1]!)
    expect(names.size).toBeGreaterThan(20)
    // Two tool files that no registry offers still ask for these.
    const unused = ["list", "todoread"]
    expect([...names].filter((name) => ![...ToolVisibility.DENIABLE, ...unused].includes(name))).toEqual([])
    // And offers no name that stops nothing.
    for (const name of ["atlas", "atlas_write", "batch", "list", "planwrite", "research_contract", "todoread"])
      expect(ToolVisibility.DENIABLE, name).not.toContain(name)
  })
})

describe.skipIf(process.platform === "win32")("folders approved before a run with limits", () => {
  test("are closed for its session, a continued one and a subagent; the run keeps its own", async () => {
    await using outside = await tmpdir()
    const root = await fs.realpath(outside.path)
    for (const dir of ["connected", "approved", "out"]) await fs.mkdir(path.join(root, dir))
    const at = (name: string) => path.join(root, name)
    await within(async (directory) => {
      const sessionID = (await Session.create({})).id
      const child = (await Session.create({ parentID: sessionID })).id
      await SessionFilesystem.connectProject({ path: at("connected"), access: "write" })
      await SessionFilesystem.grant({
        sessionID,
        path: at("approved"),
        access: "read",
        scope: "session",
        source: "permission",
      })
      await SessionFilesystem.shareWorkingDirectory({ parentSessionID: sessionID, childSessionID: child })
      const allows = (id: string, target: string, access: "read" | "write" = "read") =>
        SessionFilesystem.allows({ sessionID: id, path: target, access }).catch(() => false)
      expect(await allows(sessionID, at("connected/x"), "write")).toBe(true)
      expect(await allows(sessionID, at("approved/x"))).toBe(true)
      expect(await allows(child, at("connected/x"), "write")).toBe(true)

      takeRunPaths({ sandboxReadWrite: at("out") })
      for (const id of [sessionID, child]) {
        expect(await allows(id, at("connected/x"))).toBe(false)
        expect(await allows(id, at("approved/x"))).toBe(false)
        expect(await allows(id, at("out/x"), "write")).toBe(true)
        expect(await allows(id, path.join(directory, "file"), "write")).toBe(true)
        expect(await allows(id, path.join(await SessionFilesystem.workspace(id), "file"), "write")).toBe(true)
        expect(await SessionFilesystem.processReadRoots(id)).not.toContain(at("connected"))
        expect(await SessionFilesystem.toolDirectory(id)).not.toBe(at("connected"))
      }

      RunPaths.reset()
      expect(await allows(sessionID, at("connected/x"), "write")).toBe(true)
      expect(await allows(child, at("connected/x"), "write")).toBe(true)
    })
  })

  test("open again when they are approved during the run, also for a subagent", async () => {
    await using outside = await tmpdir()
    const root = await fs.realpath(outside.path)
    for (const dir of ["before", "new", "shared"]) await fs.mkdir(path.join(root, dir))
    const at = (name: string) => path.join(root, name)
    await within(async () => {
      const sessionID = (await Session.create({})).id
      const approve = (name: string, scope: "session" | "project", access: "read" | "write" = "read") =>
        SessionFilesystem.grant({ sessionID, path: at(name), access, scope, source: "permission" })
      const allows = (id: string, target: string, access: "read" | "write" = "read") =>
        SessionFilesystem.allows({ sessionID: id, path: target, access }).catch(() => false)
      await approve("before", "session")

      takeRunPaths({ deny: "modal" })
      expect(await allows(sessionID, at("before/x"))).toBe(false)
      // The same folder again gives the saved approval back, not a new one.
      await approve("before", "session")
      await approve("new", "project")
      await approve("shared", "session", "write")
      for (const name of ["before", "new", "shared"]) expect(await allows(sessionID, at(`${name}/x`)), name).toBe(true)

      await SessionFilesystem.setWorkingRoot(sessionID, at("shared"))
      const child = (await Session.create({ parentID: sessionID })).id
      await SessionFilesystem.shareWorkingDirectory({ parentSessionID: sessionID, childSessionID: child })
      expect(await allows(child, at("shared/x"), "write")).toBe(true)
    })
  })

  test("still limit what the run may write there", async () => {
    await using outside = await tmpdir()
    const root = await fs.realpath(outside.path)
    await within(async () => {
      const sessionID = (await Session.create({})).id
      await SessionFilesystem.connectProject({ path: root, access: "read" })
      takeRunPaths({ deny: "modal" })
      // No automatic approval turns a folder that the user made read-only into a writable one.
      expect(await SessionFilesystem.restrictsWrite({ sessionID, path: path.join(root, "x") })).toBe(true)
    })
  })

  test("do not lift a read-only approval of this run", async () => {
    await using outside = await tmpdir()
    const root = await fs.realpath(outside.path)
    await within(async () => {
      const sessionID = (await Session.create({})).id
      const target = { sessionID, path: path.join(root, "x") }
      await SessionFilesystem.connectProject({ path: root, access: "write" })
      takeRunPaths({ deny: "modal" })
      expect(await SessionFilesystem.restrictsWrite(target)).toBe(false)
      await SessionFilesystem.grant({ sessionID, path: root, access: "read", scope: "session", source: "permission" })
      expect(await SessionFilesystem.restrictsWrite(target)).toBe(true)
    })
  })

  test("keep a saved read-only limit inside the project", () =>
    within(async (directory) => {
      await fs.mkdir(path.join(directory, "fixed"))
      const sessionID = (await Session.create({})).id
      await SessionFilesystem.connectProject({ path: path.join(directory, "fixed"), access: "read" })
      takeRunPaths({ deny: "modal" })
      const grants = (await SessionFilesystem.list(sessionID)).filter((grant) => grant.source === "api")
      expect(grants.map((grant) => grant.access)).toEqual(["read"])
    }))

  test("still give no program to run outside the sandbox", async () => {
    await using outside = await tmpdir()
    const bin = path.join(await fs.realpath(outside.path), "bin")
    await fs.mkdir(bin)
    const before = process.env.PATH
    process.env.PATH = `${bin}${path.delimiter}${before}`
    try {
      await within(async () => {
        const sessionID = (await Session.create({})).id
        await SessionFilesystem.connectProject({ path: bin, access: "write" })
        takeRunPaths({ deny: "modal" })
        await SessionFilesystem.state(sessionID)
        expect(process.env.PATH!.split(path.delimiter)).not.toContain(bin)
      })
    } finally {
      process.env.PATH = before
      HostPrograms.exclude()
    }
  })
})

describe.skipIf(process.platform === "win32")("--sandbox-env and --sandbox-path", () => {
  test("refuse what a run may not set, and what cannot work", () => {
    const refused = (value: string | string[], why: RegExp) =>
      expect(() => takeRunPaths({ sandboxEnv: value }), String(value)).toThrow(why)
    for (const name of ["HOME", "TMPDIR", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_CONFIG_GLOBAL", "BASH_ENV"])
      refused(`${name}=x`, /cannot set/)
    for (const name of ["https_proxy", "HTTPS_PROXY", "NO_PROXY", "OPENSCIENCE_PERMISSION", "SSL_CERT_FILE"])
      refused(`${name}=x`, /cannot set/)
    for (const name of ["OPENAI_API_KEY", "HF_TOKEN", "MODAL_TOKEN_ID", "db_password"]) refused(`${name}=x`, /secret/)
    // The value may be a real one, so the error does not repeat it.
    expect(() => takeRunPaths({ sandboxEnv: "HF_TOKEN=abc123" })).not.toThrow(/abc123/)
    refused("PATH=/x", /--sandbox-path/)
    for (const value of ["NAME", "=x", "1A=x", "A B=x", ""]) refused(value, /NAME=VALUE/)
    refused(["A=1", "A=2"], /twice/)
    expect(() => takeRunPaths({ sandboxPath: "/absent-folder" })).toThrow(/no such folder/)
    expect(() => takeRunPaths({ sandboxPath: import.meta.path })).toThrow(/no such folder/)
    expect(() => takeRunPaths({ sandboxEnv: "A=1", attach: "http://127.0.0.1:9" })).toThrow(/--sandbox-env.*--attach/)
    expect(RunPaths.flagged()).toBe(false)

    takeRunPaths({ sandboxEnv: ["TOKENIZERS_PARALLELISM=false", "EMPTY=", "TWO=a=b c"] })
    expect(RunPaths.variables()).toEqual(["TOKENIZERS_PARALLELISM=false", "EMPTY=", "TWO=a=b c"])
    expect(RunPaths.flagged()).toBe(true)
  })

  test.skipIf(!Sandbox.available())("needs a folder that commands can read", async () => {
    await using outside = await tmpdir()
    for (const [flags, why] of [
      [{}, /--sandbox-read/],
      [{ sandboxHide: outside.path }, /hides/],
      [{ sandboxRead: outside.path }, undefined],
    ] as const) {
      RunPaths.reset()
      await within(async () => {
        takeRunPaths({ sandboxPath: outside.path, ...flags })
        const claimed = claimSandbox()
        if (why) await expect(claimed).rejects.toThrow(why)
        else await claimed
      })
    }
  })

  test.skipIf(!Sandbox.available())(
    "an approved network command starts no program that commands can replace",
    async () => {
      await using tools = await tmpdir()
      await within(async (directory) => {
        const own = path.join(directory, "bin")
        await fs.mkdir(own)
        HostPrograms.exclude(directory)
        takeRunPaths({ sandboxPath: [own, tools.path], sandboxRead: tools.path, sandboxEnv: "A=1" })
        const plan = (escalateNetwork: boolean) =>
          Sandbox.plan({
            command: 'echo "$A|$PATH"',
            shell: "/bin/sh",
            cwd: directory,
            workspace: [directory],
            runtime: { path: "/usr/bin:/bin" },
            options: { enabled: true, network: "deny" },
            escalateNetwork,
            agent: true,
          }).args!
        // Such a command can carry the user's publishing login, for a plain `git push`.
        expect(plan(false)).toContain([own, tools.path].join(path.delimiter))
        expect(plan(true)).toContain(tools.path)
        expect(plan(true)).toContain("A=1")
      })
    },
  )

  test.skipIf(!Sandbox.available())("reach the processes of the agent only", () =>
    within(async (directory) => {
      const bin = path.join(directory, "own bin")
      await fs.mkdir(bin)
      await Bun.write(path.join(bin, "python3"), "#!/bin/sh\necho own-python\n")
      await fs.chmod(path.join(bin, "python3"), 0o755)
      takeRunPaths({ sandboxEnv: ["SCIENTIST_WORKER=1", "TWO=a b 'c' $HOME"], sandboxPath: bin })
      const options = await Config.trustedSandbox()
      const script = 'echo "$SCIENTIST_WORKER|$TWO|$(python3)|$PATH"'
      const common = { workspace: [directory], options, runtime: { python: "/bin/true", path: "/usr/bin:/bin" } }
      const output = (plan: { file: string; args?: string[] }) => {
        expect(plan.file).not.toContain("SCIENTIST_WORKER")
        return Bun.spawnSync([plan.file, ...(plan.args ?? [])], { cwd: directory })
          .stdout.toString()
          .trim()
      }
      const shell = { command: script, shell: "/bin/sh", cwd: directory }
      const argv = { file: "/bin/sh", args: ["-c", script] }
      for (const got of [
        output(Sandbox.plan({ ...common, ...shell, agent: true })),
        output(Sandbox.wrapArgv({ ...common, ...argv, agent: true })),
      ]) {
        expect(got).toStartWith(`1|a b 'c' $HOME|own-python|${bin}:`)
        expect(got).toEndWith(":/usr/bin:/bin")
      }
      for (const got of [
        output(Sandbox.plan({ ...common, ...shell })),
        output(Sandbox.wrapArgv({ ...common, ...argv })),
      ]) {
        expect(got).toStartWith("|||")
        expect(got).not.toContain(bin)
      }
    }),
  )
})
