import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { RunEvents } from "../../src/cli/run-events"
import { claimSandbox, takeRunPaths } from "../../src/cli/cmd/run"
import { Config } from "../../src/config/config"
import { ExecutionAuthority } from "../../src/project/execution"
import { Instance } from "../../src/project/instance"
import { EgressRules } from "../../src/sandbox/egress-rules"
import { EgressRuntime } from "../../src/sandbox/egress-runtime"
import { RunPaths } from "../../src/sandbox/run-paths"
import { Sandbox } from "../../src/sandbox/sandbox"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { SessionWorkspace } from "../../src/session/workspace"
import { fullAccessExecution, tmpdir, trustProject } from "../fixture/fixture"
import { STRESS_PROVIDER_ID, STRESS_PROVIDER_MODEL, stressProviderConfig } from "../fixture/stress-provider"

afterEach(() => {
  RunPaths.reset()
  Session.releaseRunPaths()
})

type Sent = {
  tools?: { function: { name: string } }[]
  messages: { role: string; content?: unknown }[]
}
type Call = { name: string; input: Record<string, unknown> }

/** A model that answers with one line, or with the tool call that `script` gives, and keeps what it was asked. */
function provider(script: (request: Sent) => Call | undefined = () => undefined) {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const text = await request.text()
      requests.push(text)
      const call = script(JSON.parse(text) as Sent)
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-run-paths",
          object: "chat.completion.chunk",
          created: 1,
          model: STRESS_PROVIDER_MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } : {}),
        })}\n\n`
      const answer = call
        ? {
            tool_calls: [
              {
                index: 0,
                id: `call_${requests.length}`,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.input) },
              },
            ],
          }
        : { content: "Done." }
      return new Response(
        chunk({ role: "assistant", ...answer }, null) + chunk({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { requests, url: `${server.url.origin}/v1`, [Symbol.dispose]: () => void server.stop(true) }
}

/** A project, folders beside it, and an own home, config and data folder. */
async function setup(url: string) {
  const tmp = await tmpdir({ git: true })
  const home = await tmpdir()
  const project = path.join(tmp.path, "project")
  for (const dir of ["project", "extra", "other", "temp"]) await fs.mkdir(path.join(tmp.path, dir))
  await fs.mkdir(path.join(home.path, "config"))
  await Bun.write(path.join(home.path, "config", "openscience.json"), JSON.stringify(stressProviderConfig(url)))
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../../src/index.ts"), ...args], {
      cwd: project,
      env: {
        ...process.env,
        HOME: home.path,
        TMPDIR: path.join(tmp.path, "temp"),
        OPENSCIENCE_TEST_HOME: home.path,
        OPENSCIENCE_CONFIG_DIR: path.join(home.path, "config"),
        OPENSCIENCE_DATA_DIR: path.join(home.path, "data"),
        XDG_CACHE_HOME: path.join(home.path, "cache"),
        XDG_STATE_HOME: path.join(home.path, "state"),
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const watchdog = setTimeout(() => child.kill(), process.platform === "win32" ? 80_000 : 40_000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(watchdog))
    return { code, stdout, stderr }
  }
  return {
    root: tmp.path,
    data: path.join(home.path, "data"),
    project,
    extra: path.join(tmp.path, "extra"),
    cli,
    run: (args: string[], env?: Record<string, string>) =>
      cli(["run", "--format", "json", "--model", `${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_MODEL}`, ...args], env),
    [Symbol.asyncDispose]: async () => {
      await tmp[Symbol.asyncDispose]()
      await home[Symbol.asyncDispose]()
    },
  }
}

describe.skipIf(process.platform === "win32")("run --sandbox-* launch checks", () => {
  test("flags that cannot be used as given stop the run before a model request", async () => {
    using model = provider()
    await using t = await setup(model.url)
    const cases: [args: string[], message: string][] = [
      [["--sandbox-read", t.extra, "--attach", "http://127.0.0.1:9"], "--attach"],
      [["--sandbox-hide", path.join(t.root, "absent")], "does not exist"],
      [["--sandbox-read-write", "/opt"], "too broad"],
      [["--sandbox-read", t.extra, "--sandbox-hide", t.extra], "names the same path"],
      // The value was forgotten: the next flag must not be taken for a path, nor the rule dropped.
      [["--sandbox-hide", "--auto-approve"], "does not exist"],
      [["--sandbox-allow-host", "https://pypi.org"], "Enter a host such as"],
      [["--sandbox-allow-host", "10.0.0.1"], "IP addresses are not allowed"],
      [["--sandbox-allow-host", "--auto-approve"], "--sandbox-allow-host"],
      [["--sandbox-allow-host", "pypi.org", "--attach", "http://127.0.0.1:9"], "--attach"],
    ]
    const results = [] as Awaited<ReturnType<typeof t.run>>[]
    for (const item of cases) results.push(await t.run([...item[0], "do x"]))
    results.forEach((result, index) => {
      expect(result.stderr).toContain(cases[index]![1])
      expect(result.stderr).toContain(cases[index]![0][0]!)
      expect(result.code).toBe(RunEvents.ExitCode.usage)
    })
    expect(model.requests).toEqual([])
  }, 60_000)

  test.skipIf(!Sandbox.available())(
    "a hide or read rule on a folder the run needs stops the run",
    async () => {
      using model = provider()
      await using t = await setup(model.url)
      const cases = [
        ["--sandbox-hide", t.project],
        ["--sandbox-hide", t.data],
        ["--sandbox-hide", path.join(t.root, "temp")],
        ["--sandbox-read", t.project],
      ]
      await fs.mkdir(t.data, { recursive: true })
      for (const item of cases) {
        const result = await t.run([...item, "do x"])
        expect(result.stderr).toContain(item.join(" "))
        expect(result.code).toBe(RunEvents.ExitCode.usage)
      }
      expect(model.requests).toEqual([])
    },
    90_000,
  )

  test("a computer without a sandbox stops the run", async () => {
    using model = provider()
    await using t = await setup(model.url)
    const bin = path.join(t.root, "bin")
    await fs.mkdir(bin)
    await fs.symlink(Bun.which("git")!, path.join(bin, "git"))
    const result = await t.run(["--sandbox-read", t.extra, "do x"], { PATH: bin })
    expect(result.stderr).toContain("--sandbox-read")
    expect(result.stderr).toContain("no working sandbox")
    expect(result.code).toBe(RunEvents.ExitCode.usage)
    expect(model.requests).toEqual([])
  }, 60_000)

  test.skipIf(!Sandbox.available())(
    "a flag leaves the message alone, marks the session, and later runs must repeat the flags",
    async () => {
      using model = provider()
      await using t = await setup(model.url)
      const flags = ["--sandbox-read", t.extra, "--sandbox-read", path.join(t.root, "other")]
      const first = await t.run([...flags, "do x"])
      expect(first.stderr).toBe("")
      expect(first.code).toBe(0)
      const events = first.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(events.find((event) => event.type === "user").parts[0].text.trim()).toBe("do x")
      const sessionID = events[0].sessionID as string
      const exported = JSON.parse((await t.cli(["export", sessionID])).stdout)
      expect(exported.info.runPaths).toBe(true)
      expect(JSON.stringify(exported.info)).not.toContain(t.extra)

      const asked = model.requests.length
      for (const args of [["--session", sessionID], ["--continue"]]) {
        const refused = await t.run([...args, "go on"])
        expect(refused.stderr).toContain("--sandbox-read")
        expect(refused.stderr).toContain(sessionID)
        expect(refused.code).toBe(RunEvents.ExitCode.usage)
      }
      const unknown = await t.run(["--session", "ses_absent", "--sandbox-read", t.extra, "go on"])
      expect(unknown.stderr).toContain("Session not found: ses_absent")
      expect(unknown.stderr).not.toContain("log file")
      expect(unknown.code).toBe(RunEvents.ExitCode.usage)
      expect(model.requests).toHaveLength(asked)

      const again = await t.run(["--session", sessionID, "--sandbox-read", t.extra, "go on"])
      expect(again.code).toBe(0)
      expect(model.requests.length).toBeGreaterThan(asked)
    },
    120_000,
  )
})

test.skipIf(!Sandbox.available())(
  "a run with allowed hosts marks its session, which then needs the flags",
  async () => {
    using model = provider()
    await using t = await setup(model.url)
    const first = await t.run(["--sandbox-allow-host", "pypi.org", "--sandbox-allow-host", "*.pypi.org", "do x"])
    // Windows adds one note, about the names of hosts.
    expect(first.stderr.replace(/^Note: on Windows, .*\r?\n/, "")).toBe("")
    expect(first.code).toBe(0)
    const sessionID = JSON.parse(first.stdout.split("\n")[0]!).sessionID as string
    const exported = JSON.parse((await t.cli(["export", sessionID])).stdout)
    expect(exported.info.runPaths).toBe(true)
    expect(JSON.stringify(exported.info)).not.toContain("pypi.org")

    const asked = model.requests.length
    const refused = await t.run(["--session", sessionID, "go on"])
    expect(refused.stderr).toContain("--sandbox-allow-host")
    expect(refused.code).toBe(RunEvents.ExitCode.usage)
    expect(model.requests).toHaveLength(asked)
    expect((await t.run(["--session", sessionID, "--sandbox-allow-host", "pypi.org", "go on"])).code).toBe(0)
  },
  90_000,
)

test.skipIf(!Sandbox.available())(
  "a run with no host and denied tools does not offer them, and needs the limits again to go on",
  async () => {
    using model = provider()
    await using t = await setup(model.url)
    // The request for the session title has no tools.
    const names = () =>
      model.requests
        .map((request) => JSON.parse(request) as Sent)
        .findLast((request) => request.tools?.length)!
        .tools!.map((tool) => tool.function.name)
    expect((await t.run(["do x"])).code).toBe(0)
    expect(names()).toContain("task")
    expect(names()).toContain("webfetch")

    const limits = ["--sandbox-allow-host", "none", "--deny", "task", "--deny", "webfetch", "--deny", "modal"]
    const first = await t.run([...limits, "do x"])
    expect(first.stderr).toBe("")
    expect(first.code).toBe(0)
    expect(names()).toContain("bash")
    expect(names()).not.toContain("task")
    expect(names()).not.toContain("webfetch")
    expect(model.requests.join()).toContain("Network for commands: none")

    const asked = model.requests.length
    const session = ["--session", JSON.parse(first.stdout.split("\n")[0]!).sessionID as string]
    const refused = await t.run([...session, "go on"])
    expect(refused.stderr).toContain("--deny")
    expect(refused.code).toBe(RunEvents.ExitCode.usage)
    expect((await t.run([...session, "--deny", "moda", "go on"])).stderr).toContain("remote_compute")
    expect(model.requests).toHaveLength(asked)
    expect((await t.run([...session, ...limits, "go on"])).code).toBe(0)
  },
  90_000,
)

test.skipIf(!Sandbox.available())(
  "a subagent has the limits of its run",
  async () => {
    using host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
    const offered = (request: Sent) => request.tools?.map((tool) => tool.function.name) ?? []
    const state = { worker: [] as string[], output: "" }
    using model = provider((request) => {
      const tools = offered(request)
      const result = request.messages.findLast((message) => message.role === "tool")
      if (tools.includes("task"))
        return result
          ? undefined
          : { name: "task", input: { description: "Probe", prompt: "Run the probe.", subagent_type: "biology" } }
      if (!tools.includes("bash")) return
      state.worker = tools
      if (!result) return { name: "bash", input: { command: "bash probe.sh", description: "Probe" } }
      state.output = JSON.stringify(result.content)
    })
    await using t = await setup(model.url)
    await using outside = await tmpdir()
    const escaped = path.join(outside.path, "file")
    await Bun.write(path.join(t.extra, "secret.txt"), "hidden-value")
    // In a file, so that only the sandbox can stop it: the text of a command is checked before it starts.
    const slashed = (file: string) => file.replaceAll("\\", "/")
    const probe = [
      `cat ${slashed(t.extra)}/secret.txt`,
      `(exec 3<>/dev/tcp/127.0.0.1/${host.port}) 2>/dev/null && echo net-open || echo net-closed`,
      `touch ${slashed(escaped)} 2>/dev/null && echo write-open || echo write-closed`,
      "echo inside > inside.txt && cat inside.txt",
      'echo "worker=$SCIENTIST_WORKER"; campaign 2>/dev/null',
    ].join("\n")
    for (const dir of [t.root, t.project]) await Bun.write(path.join(dir, "probe.sh"), probe)
    // The probe itself works: outside the sandbox everything is open.
    const open = await new Response(Bun.spawn(["bash", "probe.sh"], { cwd: t.root }).stdout).text()
    expect(open).toBe("hidden-valuenet-open\nwrite-open\ninside\nworker=\n")
    await fs.rm(escaped)
    await fs.mkdir(path.join(t.project, "bin"))
    await Bun.write(path.join(t.project, "bin", "campaign"), "#!/bin/sh\necho own-campaign\n")
    await fs.chmod(path.join(t.project, "bin", "campaign"), 0o755)
    const given = ["--sandbox-env", "SCIENTIST_WORKER=1", "--sandbox-path", "bin"]

    const limits = ["--sandbox-hide", t.extra, "--sandbox-allow-host", "none", "--deny", "webfetch", "--deny", "modal"]
    const run = await t.run([
      "--workspace",
      "project",
      "--auto-approve",
      "--delegation",
      "standard",
      ...limits,
      ...given,
      "go",
    ])
    expect(run.code, run.stderr).toBe(0)
    expect(state.output).toContain("net-closed")
    expect(state.output).toContain("write-closed")
    expect(state.output).toContain("inside")
    expect(state.output).not.toContain("hidden-value")
    expect(state.output).toContain("worker=1")
    expect(state.output).toContain("own-campaign")
    expect(state.worker).not.toContain("webfetch")
    expect(await Bun.file(escaped).exists()).toBe(false)

    // The other choice: the worker of a program works alone.
    const asked = model.requests.length
    expect((await t.run(["--auto-approve", "--delegation", "off", ...limits, "go"])).code).toBe(0)
    const alone = model.requests.slice(asked).map((text) => JSON.parse(text) as Sent)
    expect(alone.some((request) => offered(request).includes("bash"))).toBe(true)
    expect(alone.flatMap(offered)).not.toContain("task")
  },
  process.platform === "win32" ? 180_000 : 90_000,
)

describe.skipIf(!Sandbox.available())("the network of a run with allowed hosts", () => {
  const managed = process.env.OPENSCIENCE_TEST_MANAGED_CONFIG_DIR!
  afterEach(() => fs.rm(managed, { recursive: true, force: true }))

  test("is the list, whatever the user's own setting is", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect((await Config.trustedSandbox()).network).toBe("deny")
        RunPaths.set({ hosts: ["pypi.org"] })
        await claimSandbox()
        expect((await Config.trustedSandbox()).network).toBe("allowlist")
        const authority = await ExecutionAuthority.require({
          projectID: Instance.project.id,
          sessionID: (await Session.create({})).id,
          capability: "shell",
        })
        expect(authority.sandbox.network).toBe("allowlist")
      },
    })
  })

  test("an administrator who denies the network stops the run", async () => {
    await using tmp = await tmpdir({ git: true })
    await fs.mkdir(managed, { recursive: true })
    await Bun.write(path.join(managed, "openscience.json"), JSON.stringify({ sandbox: { network: "deny" } }))
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        RunPaths.set({ hosts: ["pypi.org"] })
        await expect(claimSandbox()).rejects.toThrow(/--sandbox-allow-host.*administrator/)
        expect((await Config.trustedSandbox()).network).toBe("deny")
      },
    })
  })

  test("a proxy that cannot start stops the run", async () => {
    await using tmp = await tmpdir({ git: true })
    EgressRuntime.stop()
    const listen = spyOn(Bun, "listen").mockImplementation(() => {
      throw new Error("no room")
    })
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          RunPaths.set({ hosts: ["pypi.org"] })
          await expect(claimSandbox()).rejects.toBeInstanceOf(RunPaths.InvalidError)
        },
      })
    } finally {
      listen.mockRestore()
    }
  })

  test("an approval never opens the full network", () => {
    const input = {
      command: "true",
      shell: "/bin/sh",
      cwd: os.tmpdir(),
      workspace: [],
      options: { enabled: true, network: "allowlist" as const },
      escalateNetwork: true,
    }
    const open = Sandbox.plan(input)
    RunPaths.set({ hosts: ["pypi.org"] })
    const listed = Sandbox.plan(input)
    const none = Sandbox.plan({ ...input, options: { enabled: true, network: "deny" } })
    // Windows keeps the rules in a file that goes away with the plan.
    const rules = [open, listed, none]
      .filter((plan) => plan.backend === "mxc")
      .map((plan) => JSON.parse(readFileSync(path.join(plan.temporary!, "openscience-launch.json"), "utf8")).policy)
    for (const plan of [open, listed, none]) Sandbox.cleanup(plan)
    if (open.backend === "mxc") {
      // With a proxy, MXC closes everything else.
      expect(rules.map((rule) => [rule.network, Boolean(rule.proxy)])).toEqual([
        [true, false],
        [expect.any(Boolean), true],
        [false, false],
      ])
      return
    }
    const text = (plan: Sandbox.Plan) => plan.args!.join(" ")
    const full = (plan: Sandbox.Plan) =>
      plan.backend === "seatbelt" ? text(plan).includes("(allow network*)") : !text(plan).includes("--unshare-net")
    expect([full(open), full(listed), full(none)]).toEqual([true, false, false])
    // macOS keeps the proxy's address, which has a secret, in a private file.
    const proxy = open.backend === "seatbelt" ? "/proxy-environment" : "HTTPS_PROXY="
    expect(text(listed)).toContain(proxy)
    expect(text(none)).not.toContain(proxy)
  })

  test("the proxy asks for the hosts of the run", async () => {
    RunPaths.set({ hosts: ["pypi.org"] })
    const seen: unknown[] = []
    const check = spyOn(EgressRules, "check").mockImplementation(async (...args) => {
      seen.push(args)
      return { refused: "no" }
    })
    EgressRuntime.stop()
    const route = EgressRuntime.route(process.platform === "win32" ? "mxc" : "bubblewrap")
    const login = route.kind === "port" ? `Proxy-Authorization: Basic ${btoa(`os:${route.secret}`)}\r\n` : ""
    try {
      const done = Promise.withResolvers<void>()
      const socket = { data() {}, close: () => done.resolve(), error: () => done.resolve() }
      const client = await (route.kind === "socket"
        ? Bun.connect({ unix: path.join(route.folder, "proxy.sock"), socket })
        : Bun.connect({ hostname: "127.0.0.1", port: route.port, socket }))
      client.write(`CONNECT pypi.org:443 HTTP/1.1\r\n${login}\r\n`)
      await done.promise
      expect(seen.at(-1)).toEqual(["pypi.org", 443, RunPaths.hosts()])
    } finally {
      check.mockRestore()
      EgressRuntime.stop()
    }
  })
})

test("no flag records nothing", () => {
  takeRunPaths({})
  expect(RunPaths.active()).toBe(false)
})

test("a project that runs commands without the sandbox refuses the flags", async () => {
  await using tmp = await tmpdir({ git: true })
  await using extra = await tmpdir()
  await using _full = await fullAccessExecution()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      await trustProject()
      await claimSandbox()
      RunPaths.set({ read: [extra.path] })
      await expect(claimSandbox()).rejects.toThrow("--sandbox-read")
      RunPaths.reset()
      RunPaths.set({ hosts: ["pypi.org"] })
      await expect(claimSandbox()).rejects.toThrow("--sandbox-allow-host needs the sandbox")
    },
  })
})

test.skipIf(!Sandbox.available())("the run claims the git directory a linked worktree commits to", async () => {
  await using main = await tmpdir({ git: true })
  await using holder = await tmpdir()
  const linked = path.join(holder.path, "linked")
  await Bun.$`git worktree add ${linked}`.cwd(main.path).quiet()
  await Instance.provide({
    directory: linked,
    fn: async () => {
      RunPaths.set({ read: [main.path] })
      await claimSandbox()
      expect(RunPaths.refuses(path.join(main.path, "notes.txt"), "write")).toBe("read")
      expect(RunPaths.refuses(path.join(main.path, ".git", "objects"), "write")).toBeUndefined()
      expect(RunPaths.refuses(path.join(SessionWorkspace.root(), "ses_x", "a"), "write")).toBeUndefined()
    },
  })
})

test("the mark reaches subagents and forks, and the HTTP API can neither set nor clear it", async () => {
  await using tmp = await tmpdir({ git: true })
  await using extra = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const app = Server.App()
      const send = (method: string, url: string, body: object) =>
        app.request(`${url}?directory=${encodeURIComponent(tmp.path)}`, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const plain = (await (await send("POST", "/session", { runPaths: true })).json()) as Session.Info
      expect(plain.runPaths).toBeUndefined()
      await send("PATCH", `/session/${plain.id}`, { runPaths: true, title: "plain" })
      expect((await Session.get(plain.id)).runPaths).toBeUndefined()

      RunPaths.set({ read: [extra.path] })
      const lead = await Session.create({})
      const early = await Session.create({ parentID: plain.id })
      RunPaths.reset()
      expect(lead.runPaths).toBe(true)
      expect(early.runPaths).toBe(true)
      expect((await Session.create({ parentID: lead.id })).runPaths).toBe(true)
      expect((await Session.fork({ sessionID: lead.id })).runPaths).toBe(true)

      await send("PATCH", `/session/${lead.id}`, { runPaths: false, title: "renamed" })
      expect(await Session.get(lead.id)).toMatchObject({ runPaths: true, title: "renamed" })

      // A session continued with flags is marked from then on, its workers too.
      const worker = await Session.create({ parentID: plain.id })
      expect(worker.runPaths).toBeUndefined()
      await Session.claimRunPaths(plain.id)
      expect((await Session.get(plain.id)).runPaths).toBe(true)
      expect((await Session.get(worker.id)).runPaths).toBe(true)
    },
  })
})

test("a server without the flags still shows a marked session, and refuses every way to continue it", async () => {
  await using tmp = await tmpdir({ git: true })
  await using extra = await tmpdir()
  await Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const app = Server.App()
      const query = `?directory=${encodeURIComponent(tmp.path)}`
      const post = (url: string, body: object) =>
        app.request(url + query, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const plain = await Session.create({})
      RunPaths.set({ hide: [extra.path] })
      const lead = await Session.create({})
      const worker = await Session.create({ parentID: lead.id })
      RunPaths.reset()
      Session.releaseRunPaths()
      const parts = [{ type: "text", text: "go on" }]
      const attempts = [
        [`/session/${lead.id}/message`, { parts }],
        [`/session/${lead.id}/prompt_async`, { parts }],
        [`/session/${lead.id}/command`, { command: "init", arguments: "" }],
        [`/session/${lead.id}/shell`, { agent: "research", command: "true" }],
        [`/session/${lead.id}/init`, { providerID: "p", modelID: "m", messageID: "msg_1" }],
        [`/session/${lead.id}/summarize`, { providerID: "p", modelID: "m" }],
        [`/session/${lead.id}/subagents/${worker.id}/continue`, { key: crypto.randomUUID() }],
        [`/runtime/prompt`, { sessionID: lead.id, message: "go on", effort: "normal" }],
      ] as const
      for (const [url, body] of attempts) {
        const response = await post(url, body)
        expect([url, response.status]).toEqual([url, 409])
        expect(await response.text()).toContain("--sandbox-hide")
      }
      expect((await app.request(`/session/${lead.id}/message${query}`)).status).toBe(200)
      expect(await Session.messages({ sessionID: lead.id })).toEqual([])
      expect((await post(`/session/${plain.id}/message`, { noReply: true, parts })).status).toBe(200)
    },
  })
})

test("a run starts beside an agent file that is not valid, and says so", async () => {
  using model = provider()
  await using t = await setup(model.url)
  const file = path.join(t.project, ".openscience", "agents", "scout.md")
  await Bun.write(file, "---\ndescription: d\nskills:\n  x: true\n---\nBody")
  const json = await t.run(["do x"])
  expect(json.code, json.stderr).toBe(0)
  const events = json.stdout
    .trim()
    .split("\n")
    .map((line) => RunEvents.Event.parse(JSON.parse(line)))
  expect(events.filter((event) => event.type === "warning")).toMatchObject([
    { path: file, message: expect.stringMatching(/scout.*skills: /) },
  ])
  const text = await t.cli(["run", "--model", `${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_MODEL}`, "do x"])
  expect(text.code).toBe(0)
  expect(text.stderr + text.stdout).toContain(file)
  // The default agent would do the work without the limits of this one.
  const asked = await t.run(["--agent", "scout", "do x"])
  expect(asked.code).toBe(2)
  expect(asked.stdout + asked.stderr).toContain("skills: ")
  await Bun.write(file, '---\nname: "sc\\eout"\ndescription: d\nskills:\n  x: true\n---\nBody')
  const escaped = await t.cli(["run", "--model", `${STRESS_PROVIDER_ID}/${STRESS_PROVIDER_MODEL}`, "do x"])
  expect(escaped.stderr + escaped.stdout).toContain("sc\\x1bout")
}, 90_000)
