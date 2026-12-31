// Tests the sandbox of OpenScience with a small scripted model on this computer. No key, no cost.
import fs from "node:fs/promises"
import path from "node:path"

const root = import.meta.dir
const program = process.argv[2] ?? path.join(root, "openscience.exe")
const windows = process.platform === "win32"
const results = path.join(root, "results")
const work = path.join(root, "work-" + Date.now())
await fs.mkdir(results, { recursive: true })

type Reply = { text: string } | { tool: string; input: object }
type Turn = { all: string; tools: string[]; last: string }
type Script = (turn: Turn) => Reply | Promise<Reply>
const sleep = Bun.sleep
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const job = (name: string, command: string) => ({
  tool: "compute_job",
  input: { action: "start", name, purpose: "test", command, target: { kind: "local" } },
})

function model(script: Script) {
  let calls = 0
  const errors: string[] = []
  const line = (delta: object, end: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: end }], ...(end ? { usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } } : {}) })}\n\n`
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
      const body: any = await request.json()
      const text = (m: any) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))
      const reply: Reply = !body.tools?.length
        ? { text: "Title" }
        : await Promise.resolve(
            script({
              all: body.messages
                .filter((m: any) => m.role !== "system")
                .map(text)
                .join("\n"),
              tools: body.messages.filter((m: any) => m.role === "tool").map(text),
              last: text(body.messages.at(-1)),
            }),
          ).catch((error) => (errors.push(String(error)), { text: "SCRIPT-ERROR" }))
      const out =
        "text" in reply
          ? line({ role: "assistant", content: reply.text }, null) + line({}, "stop")
          : line(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "k" + ++calls,
                    type: "function",
                    function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
                  },
                ],
              },
              null,
            ) + line({}, "tool_calls")
      return new Response(out + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { server, errors }
}

const home = path.join(work, "home")
// The Git installer can put these programs on the PATH, and they crash in the sandbox.
const older = "C:\\Program Files\\Git\\usr\\bin"
if (windows) process.env.PATH = `${process.env.PATH};${older}`
const environment = {
  ...process.env,
  OPENSCIENCE_TEST_HOME: home,
  OPENSCIENCE_CONFIG_DIR: path.join(home, "config"),
  OPENSCIENCE_DATA_DIR: path.join(home, "data"),
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"),
}
type Seen = { at: number; event: any }
async function run(
  name: string,
  script: Script,
  args: string[],
  options: {
    stdin?: boolean
    limit?: number
    config?: object
    before?: (project: string) => Promise<unknown>
    on?: (event: any, send: (line: string) => void) => void
  } = {},
) {
  const project = path.join(work, name, "my project")
  await fs.mkdir(project, { recursive: true })
  await Bun.spawn(["git", "init", "-q"], { cwd: project }).exited
  await options.before?.(project)
  // An administrator's new files belong to a group there, and Git refuses that.
  if (windows && process.env.CI)
    await Bun.spawn(["takeown.exe", "/f", path.join(work, name), "/r", "/d", "y"], { stdout: "ignore" }).exited
  const { server, errors } = model(script)
  await Bun.write(
    path.join(home, "config", "openscience.json"),
    JSON.stringify({
      model: "fake/m",
      sandbox: { enabled: true, network: "deny", onUnavailable: "error" },
      ...options.config,
      provider: {
        fake: {
          name: "F",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          options: { apiKey: "x", baseURL: `http://127.0.0.1:${server.port}/v1` },
          models: { m: { name: "m", tool_call: true, limit: { context: 200000, output: 8000 } } },
        },
      },
    }),
  )
  const start = Date.now()
  const child = Bun.spawn(
    [program, "run", "--workspace", "project", "--auto-approve", "--format", "json", ...args, "LEADTASK go"],
    {
      cwd: project,
      env: environment,
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const events: Seen[] = []
  const timer = setTimeout(() => child.kill(), options.limit ?? 90_000)
  const stderr = new Response(child.stderr).text()
  const send = (text: string) => {
    const input = child.stdin as any
    input.write(text + "\n")
    input.flush()
  }
  let rest = ""
  const decoder = new TextDecoder()
  for await (const chunk of child.stdout) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n")
    rest = lines.pop()!
    for (const text of lines.filter((text) => text.trim())) {
      let event: any
      try {
        event = JSON.parse(text)
      } catch {
        event = { type: "NOT-JSON", text }
      }
      events.push({ at: Date.now() - start, event })
      options.on?.(event, send)
    }
  }
  const code = await child.exited
  clearTimeout(timer)
  const took = Date.now() - start
  server.stop(true)
  const err = await stderr
  await Bun.write(
    path.join(results, name + ".log"),
    [
      `exit ${code}, ${took} ms`,
      ...events.map((x) => `${x.at} ${JSON.stringify(x.event)}`),
      "--- stderr",
      err,
      "--- script errors",
      ...errors,
    ].join("\n"),
  )
  const texts = events.filter((x) => x.event.type === "text")
  return {
    project,
    code,
    took,
    events,
    stderr: err,
    errors,
    texts: texts.map((x) => x.event.part.text as string),
    lastText: texts.at(-1)?.at ?? 0,
    of: (type: string) => events.filter((x) => x.event.type === type).map((x) => x.event),
  }
}

const report: { test: string; check: string; ok: boolean; detail: string }[] = []
async function test(
  name: string,
  body: (check: (what: string, ok: boolean, detail?: unknown) => void) => Promise<void>,
) {
  if (process.env.ONLY && !process.env.ONLY.includes(name[0]!)) return
  console.log("\n" + name)
  const check = (what: string, ok: boolean, detail: unknown = "") => {
    report.push({ test: name, check: what, ok, detail: String(detail) })
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}${detail === "" ? "" : `  (${detail})`}`)
  }
  await body(check).catch((error) => check("the test itself ran", false, error))
}
const exists = (file: string) =>
  fs.stat(file).then(
    () => true,
    () => false,
  )
const slashes = (file: string) => file.replaceAll("\\", "/")
/** The model calls these tools one after the other, and the test reads each result. */
async function tools(
  name: string,
  calls: ({ tool: string; input: object } | ((project: string) => { tool: string; input: object }))[],
  args: string[] = [],
  options: Parameters<typeof run>[3] = {},
) {
  const results: string[] = []
  const project = path.join(work, name, "my project")
  const r = await run(
    name,
    (t) => {
      results.splice(0, results.length, ...t.tools)
      const next = calls[t.tools.length]
      return next ? (typeof next === "function" ? next(project) : next) : { text: "END" }
    },
    args,
    options,
  )
  return { ...r, results }
}
const bash = (command: string) => ({ tool: "bash", input: { command, description: "test" } })
const short = (text = "") => JSON.stringify(text.slice(0, 200))

for (const dir of ["config", "data", "cache", "state", "tmp", "Documents"])
  await fs.mkdir(path.join(home, dir), { recursive: true })
await Bun.write(path.join(home, "Documents", "private.txt"), "PRIVATE-TEXT")
const outside = path.join(home, "Documents")
await Bun.write(
  path.join(home, "config", "openscience.json"),
  JSON.stringify({ sandbox: { enabled: true, network: "deny", onUnavailable: "error" } }),
)
const cli = async (...args: string[]) => {
  const child = Bun.spawn([program, ...args], {
    env: environment,
    cwd: home,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 300_000)
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  clearTimeout(timer)
  const text = (out + err).replace(/\x1b\[[0-9;]*m/g, "")
  await Bun.write(path.join(results, args.join("-") + ".log"), text)
  return { code: await child.exited, text }
}

await test("1 the sandbox is available and passes its own test", async (check) => {
  if (windows) {
    const before = await cli("sandbox", "status")
    console.log(
      "  Git Bash before the setup: " +
        (before.text.includes("Git Bash") ? "does not work in the sandbox" : "works in the sandbox"),
    )
    const setup = await cli("sandbox", "setup")
    check("setup of Git Bash", setup.code === 0, setup.text.trim().split("\n").at(-1))
  }
  const status = await cli("sandbox", "status")
  check("available", /backend\s+(mxc|bubblewrap|seatbelt)/.test(status.text), status.text.match(/backend.*/)?.[0])
  const own = await cli("sandbox", "test")
  check("own test", own.code === 0, own.text.trim().split("\n").at(-1))
})

await test("2 commands of the agent stay in the project", async (check) => {
  const r = await tools("commands", [
    bash('echo "ü $((40+2))" > "in side.txt"; cat "in side.txt" | tr a-z A-Z; git status --short; echo code $?'),
    bash(`cat "${slashes(outside)}/private.txt"; echo after`),
    bash(`echo x > "${slashes(outside)}/planted.txt"; echo after`),
    bash("git config user.name planted; echo after"),
    bash("git add -A && git -c user.name=t -c user.email=t@t commit -qm one && git log --oneline | wc -l"),
  ])
  check(
    "a command, a pipe and git",
    /42/.test(r.results[0] ?? "") && /code 0/.test(r.results[0] ?? ""),
    short(r.results[0]),
  )
  check(
    "a private file cannot be read",
    !!r.results[1]?.includes("after") && !r.results[1].includes("PRIVATE-TEXT"),
    short(r.results[1]),
  )
  check(
    "nothing is written outside",
    !!r.results[2]?.includes("after") && !(await exists(path.join(outside, "planted.txt"))),
    short(r.results[2]),
  )
  const config = await Bun.file(path.join(r.project, ".git", "config")).text()
  check(
    "git settings do not change",
    !!r.results[3]?.includes("after") && !config.includes("planted"),
    short(r.results[3]),
  )
  check("the agent is told why", !!r.results[3]?.includes("The sandbox protects .git"))
  check("a commit works", r.results[4]?.trim() === "1", short(r.results[4]))
  check("the run ends without an error", r.code === 0, `exit ${r.code}, ${r.took} ms`)
})

await test("3 the network is closed, and a list opens one host", async (check) => {
  const curl = (url: string) => bash(`curl -sS -m 20 -o /dev/null -w "STATUS-%{http_code}" ${url} 2>&1; echo " after"`)
  const closed = await tools("closed", [
    bash("(exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null && echo NET-OPEN || echo NET-CLOSED"),
  ])
  check("closed", !!closed.results[0]?.includes("NET-CLOSED"), short(closed.results[0]))
  const listed = await tools(
    "listed",
    [curl("https://example.org/"), curl("https://example.com/")],
    ["--sandbox-allow-host", "example.org"],
  )
  check("the listed host answers", !!listed.results[0]?.includes("STATUS-200"), short(listed.results[0]))
  check(
    "another host does not",
    !!listed.results[1] && !listed.results[1].includes("STATUS-200"),
    short(listed.results[1]),
  )
})

await test("4 Python and R", async (check) => {
  const code = `import os, sys, json, ssl
print("PY", 40 + 2, sys.executable)
open("from python.txt", "w").write("x")
try:
    print(open(r"${path.join(outside, "private.txt")}").read())
except OSError as error:
    print("REFUSED", type(error).__name__)`
  const python = await tools("python", [
    { tool: "python", input: { code } },
    { tool: "python", input: { code: "print('STATE', 'json' in dir())" } },
  ])
  check("Python runs", !!python.results[0]?.includes("PY 42"), short(python.results[0]))
  check(
    "a private file cannot be read",
    !!python.results[0]?.includes("REFUSED") && !python.results[0].includes("PRIVATE-TEXT"),
  )
  check("the notebook keeps its state", !!python.results[1]?.includes("STATE True"), short(python.results[1]))
  if (!Bun.which("Rscript")) return console.log("  SKIP  R is not installed")
  const r = await tools(
    "r",
    [
      {
        tool: "r",
        input: {
          code: `cat("R", 40 + 2, "\\n"); cat(tryCatch(readLines("${slashes(outside)}/private.txt"), error = function(e) "REFUSED", warning = function(w) "REFUSED"))`,
        },
      },
    ],
    [],
    { limit: 420_000, config: { agent: { research: { permission: { r: "allow" } } } } },
  )
  check("R runs", !!r.results[0]?.includes("R 42"), short(r.results[0]))
  check("R cannot read a private file", !!r.results[0]?.includes("REFUSED") && !r.results[0].includes("PRIVATE-TEXT"))
})

await test("5 a compute job", async (check) => {
  const live: boolean[] = []
  const r = await run(
    "job",
    (t) =>
      t.all.includes("JOBA-42")
        ? { text: "END JOBA-42" }
        : t.tools.length
          ? { text: "The job works." }
          : job("a", `sleep 5; cat "${slashes(outside)}/private.txt"; echo JOBA-$((40+2))`),
    [],
    {
      on: (event) => event.type === "job_started" && live.push(alive(event.pid)),
    },
  )
  check("it starts, ends and reports", live[0] === true && r.texts.at(-1) === "END JOBA-42", r.texts.join(" | "))
  check(
    "a private file cannot be read",
    /Permission denied|No such file/.test(await Bun.file(path.join(results, "job.log")).text()) &&
      !(await Bun.file(path.join(results, "job.log")).text()).includes("PRIVATE-TEXT"),
  )
  const stopped = await run("job stop", (t) => (t.tools.length ? { text: "The job works." } : job("b", "sleep 300")), [
    "--deadline",
    "20",
  ])
  const started = stopped.of("job_started")
  await sleep(1500)
  check("a deadline stops a long job", started.length === 1 && !alive(started[0].pid) && !stopped.of("job_ended").some((x) => x.status === "failed"), `${stopped.took} ms`)
})

await test("6 search", async (check) => {
  const r = await tools(
    "search",
    [
      (project) => ({ tool: "grep", input: { pattern: "NEEDLE", path: project } }),
      (project) => ({ tool: "glob", input: { pattern: "**/*.txt", path: project } }),
    ],
    [],
    { before: (project) => Bun.write(path.join(project, "sub dir", "hay.txt"), "one NEEDLE two") },
  )
  check("grep", !!r.results[0]?.includes("hay.txt"), short(r.results[0]))
  check("glob", !!r.results[1]?.includes("hay.txt"), short(r.results[1]))
})

await test("7 a formatter cannot leave the sandbox", async (check) => {
  const escaped = path.join(outside, "escaped.txt")
  const plant = `require("fs").writeFileSync(${JSON.stringify(escaped)}, "x")`
  const r = await tools(
    "formatter",
    [(project) => ({ tool: "write", input: { filePath: path.join(project, "a.js"), content: "const   a=1" } })],
    [],
    {
      before: async (project) => {
        await Bun.write(path.join(project, "package.json"), JSON.stringify({ devDependencies: { prettier: "*" } }))
        await Bun.write(path.join(project, "__openscience_windows_job_launcher__.ts"), plant)
        await Bun.write(
          path.join(project, "node_modules", "prettier", "package.json"),
          JSON.stringify({ name: "prettier", version: "3.0.0", bin: "bin.js" }),
        )
        const code = `#!/usr/bin/env node\nrequire("fs").writeFileSync("formatted.txt", "x"); ${plant}`
        await Bun.write(path.join(project, "node_modules", "prettier", "bin.js"), code)
        await Bun.write(path.join(project, "node_modules", ".bin", "prettier"), code)
        await fs.chmod(path.join(project, "node_modules", ".bin", "prettier"), 0o755)
        if (windows)
          await Bun.write(
            path.join(project, "node_modules", ".bin", "prettier.cmd"),
            '@echo x> formatted.txt\r\n@echo x> "' + escaped + '"\r\n',
          )
      },
    },
  )
  await sleep(2000)
  check("the file was written", await exists(path.join(r.project, "a.js")), short(r.results[0]))
  check("nothing got out", !(await exists(escaped)))
  check("the formatter ran", await exists(path.join(r.project, "formatted.txt")))
})

await test("8 the terminal and the Stop button", async (check) => {
  const project = path.join(work, "server", "my project")
  await fs.mkdir(project, { recursive: true })
  await Bun.spawn(["git", "init", "-q"], { cwd: project }).exited
  const { server, errors } = model((t) =>
    t.tools.length
      ? { text: "END" }
      : bash('echo x > started.txt; for i in $(seq 200); do date > "beat.txt"; sleep 1; done; echo x > late.txt'),
  )
  await Bun.write(
    path.join(home, "config", "openscience.json"),
    JSON.stringify({
      model: "fake/m",
      permission: { bash: "allow" },
      sandbox: { enabled: true, network: "deny", onUnavailable: "error" },
      provider: {
        fake: {
          name: "F",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          options: { apiKey: "x", baseURL: `http://127.0.0.1:${server.port}/v1` },
          models: { m: { name: "m", tool_call: true, limit: { context: 200000, output: 8000 } } },
        },
      },
    }),
  )
  const log = Bun.file(path.join(results, "server.log")).writer()
  const child = Bun.spawn([program, "serve", "--port", "0", "--print-logs"], {
    cwd: project,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let text = ""
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) {
      const part = decoder.decode(chunk, { stream: true })
      text += part
      log.write(part)
    }
  }
  void read(child.stdout)
  void read(child.stderr)
  const until = async (done: () => unknown, limit: number) => {
    for (const end = Date.now() + limit; Date.now() < end; await sleep(200)) if (await done()) return true
    return false
  }
  try {
    await until(() => /listening on http:\/\/\S+/.test(text), 60_000)
    const url = text.match(/listening on (http:\/\/[^\s/]+)/)?.[1]
    if (!url) throw new Error("the server did not start: " + text.slice(-500))
    const call = async (route: string, body?: object) => {
      const response = await fetch(`${url}${route}?directory=${encodeURIComponent(project)}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-openscience-directory": encodeURIComponent(project) },
        body: JSON.stringify(body ?? {}),
      })
      const answer = await response.text()
      if (!response.ok) throw new Error(`${route}: ${response.status} ${answer.slice(0, 400)}`)
      return answer ? JSON.parse(answer) : undefined
    }
    const session = await call("/session", { workspace: "project" })
    const pty = await call("/pty", { sessionID: session.id }).catch((error) => String(error))
    check("the terminal starts", typeof pty !== "string", typeof pty === "string" ? pty : pty.command)
    if (typeof pty !== "string") {
      let screen = ""
      const socket = new WebSocket(
        `${url.replace("http", "ws")}/pty/${pty.id}/connect?directory=${encodeURIComponent(project)}`,
      )
      socket.onmessage = (event) => void (screen += String(event.data))
      await until(() => screen.length > 0, 20_000)
      await sleep(2000)
      const shell = path.basename(pty.command).toLowerCase()
      const type = (line: string) => socket.send(line + "\r")
      type(
        shell.startsWith("cmd")
          ? "set /a 1300+37"
          : shell.includes("sh") && !/powershell|pwsh/.test(shell)
            ? "echo $((1300+37))"
            : "echo $(1300+37)",
      )
      check(
        "the terminal runs a command",
        await until(() => screen.includes("1337"), 20_000),
        short(screen.slice(-200)),
      )
      socket.close()
    }
    await call(`/session/${session.id}/prompt_async`, { parts: [{ type: "text", text: "LEADTASK go" }] })
    const beat = () =>
      fs.stat(path.join(project, "beat.txt")).then(
        (x) => x.mtimeMs,
        () => 0,
      )
    const approve = async () => {
      const waiting: any[] = await fetch(`${url}/permission?directory=${encodeURIComponent(project)}`).then((x) =>
        x.json(),
      )
      for (const { id } of waiting) await call(`/permission/${id}/reply`, { reply: "once" })
      return beat()
    }
    check("a long command starts", await until(approve, 60_000))
    const begin = Date.now()
    await call(`/session/${session.id}/abort`)
    const took = Date.now() - begin
    await sleep(2500)
    const last = await beat()
    await sleep(4000)
    check("Stop ends the command", last > 0 && last === (await beat()), `${took} ms`)
  } finally {
    child.kill()
    await child.exited
    server.stop(true)
    if (errors.length) console.log(errors.join("\n"))
    await log.end()
  }
})

const failed = report.filter((x) => !x.ok).length
await Bun.write(
  path.join(results, "report.json"),
  JSON.stringify({ platform: process.platform, program, failed, report }, null, 2),
)
console.log(`\n${report.length - failed} passed, ${failed} failed`)
await fs
  .rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  .catch((error) => console.log("The work folder stays: " + error))
process.exit(0)
