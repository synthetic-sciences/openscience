#!/usr/bin/env bun
/**
 * App performance scenario: start the backend with throwaway config, data and
 * home folders plus a fake OpenAI-compatible model, walk the requests the
 * workspace makes for each user-visible step, and record how long each took.
 *
 *   bun tooling/perf/scenario.ts [--source <repo>] [--binary <openscience>] [--runs 3] [--out result.json]
 *
 * --source runs `backend/cli/src/bootstrap.ts` from a checkout (default: this
 * checkout); --binary runs a compiled `openscience` instead. Each run starts a
 * fresh server, so the first catalog build and project bootstrap are cold.
 *
 * The model answers at once, so every number here is the app's own time, not a
 * provider's. Nothing reaches the network: catalog fetches and update checks
 * are switched off, and the only provider is the local fake.
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({
  options: {
    source: { type: "string" },
    binary: { type: "string" },
    runs: { type: "string", default: "3" },
    out: { type: "string" },
    label: { type: "string" },
  },
})

const root = path.resolve(args.source ?? path.join(import.meta.dir, "../.."))
const runs = Math.max(1, Number(args.runs) || 1)

export type Result = {
  meta: { label?: string; platform: string; arch: string; bun: string; mode: "source" | "binary"; runs: number }
  /** Client-side wall time of each scenario step, one entry per run. */
  steps: Record<string, number[]>
  /** Server-side duration of each request, by normalized path, every occurrence. */
  requests: Record<string, number[]>
  /** Counted events per run, such as full backend resets. */
  counters: Record<string, number[]>
}

const result: Result = {
  meta: {
    label: args.label,
    platform: process.platform,
    arch: process.arch,
    bun: Bun.version,
    mode: args.binary ? "binary" : "source",
    runs,
  },
  steps: {},
  requests: {},
  counters: {},
}

function record(bucket: Record<string, number[]>, key: string, value: number) {
  ;(bucket[key] ??= []).push(value)
}

// --- fake model ----------------------------------------------------------

function chunk(delta: object, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "perf",
    object: "chat.completion.chunk",
    created: 0,
    model: "fake",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } } : {}),
  })}\n\n`
}

const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "fake", object: "model" }] })
    await request.text()
    return new Response(chunk({ role: "assistant", content: "ok" }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  },
})

// --- one run -------------------------------------------------------------

async function freePort() {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = probe.port
  probe.stop(true)
  return port
}

async function fixtureProject(dir: string) {
  await mkdir(dir, { recursive: true })
  for (let d = 0; d < 20; d++) {
    await mkdir(path.join(dir, "src", `m${d}`), { recursive: true })
    for (let f = 0; f < 25; f++) {
      await writeFile(path.join(dir, "src", `m${d}`, `f${f}.ts`), `export const v${d}_${f} = ${f}\n`)
    }
  }
  await writeFile(path.join(dir, "README.md"), "# perf fixture\n")
  const git = (...cmd: string[]) => Bun.spawn(["git", ...cmd], { cwd: dir, stdout: "ignore", stderr: "ignore" }).exited
  await git("init", "-q")
  await git("add", "-A")
  await git("-c", "user.email=perf@example.invalid", "-c", "user.name=perf", "commit", "-qm", "fixture")
}

/** Replace ids so occurrences of one route group together. */
function normalize(route: string) {
  return route
    .replace(/ses_[A-Za-z0-9]+/g, ":session")
    .replace(/prj_[A-Za-z0-9]+/g, ":project")
    .replace(/msg_[A-Za-z0-9]+/g, ":message")
    .replace(/\/assets\/[^/]+$/, "/assets/:file")
}

async function run(index: number) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "openscience-perf-"))
  const home = path.join(scratch, "home")
  const config = path.join(scratch, "config")
  const data = path.join(scratch, "data")
  const project = path.join(scratch, "project")
  await Promise.all([mkdir(home, { recursive: true }), mkdir(config, { recursive: true }), mkdir(data)])
  await fixtureProject(project)
  await writeFile(
    path.join(config, "openscience.json"),
    JSON.stringify({
      model: "fake/fake",
      small_model: "fake/fake",
      billing: { llm: "byok" },
      provider: {
        fake: {
          name: "Fake",
          npm: "@ai-sdk/openai-compatible",
          env: [],
          options: { apiKey: "local-only", baseURL: `http://127.0.0.1:${model.port}/v1` },
          models: { fake: { name: "Fake", limit: { context: 100_000, output: 4_096 } } },
        },
      },
    }),
  )

  const port = await freePort()
  const command = args.binary
    ? [path.resolve(args.binary)]
    : [
        process.execPath,
        "--no-env-file",
        "run",
        "--conditions=browser",
        path.join(root, "backend/cli/src/bootstrap.ts"),
      ]
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    USERPROFILE: home,
    OPENSCIENCE_CONFIG_DIR: config,
    OPENSCIENCE_DATA_DIR: data,
    OPENSCIENCE_DISABLE_MODELS_FETCH: "1",
    OPENSCIENCE_DISABLE_AUTOUPDATE: "1",
    OPENSCIENCE_DISABLE_LSP_DOWNLOAD: "1",
    OPENSCIENCE_DISABLE_CLAUDE_CODE: "1",
  }
  const started = performance.now()
  const server = Bun.spawn([...command, "serve", "--port", String(port), "--print-logs", "--log-level", "DEBUG"], {
    cwd: path.join(root, "backend/cli"),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })

  const lines: string[] = []
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    let rest = ""
    for await (const part of stream) {
      const text = rest + decoder.decode(part, { stream: true })
      const split = text.split("\n")
      rest = split.pop() ?? ""
      lines.push(...split)
    }
    if (rest) lines.push(rest)
  }
  const draining = Promise.all([drain(server.stdout), drain(server.stderr)])

  const base = `http://127.0.0.1:${port}`
  const scoped = { "x-openscience-directory": encodeURIComponent(project) }
  const call = async (route: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
    const response = await fetch(base + route, { ...init, headers: { accept: "application/json", ...init.headers } })
    const body = await response.text()
    if (!response.ok && response.status !== 404) {
      throw new Error(`${init.method ?? "GET"} ${route} → ${response.status}: ${body.slice(0, 300)}`)
    }
    return body ? (JSON.parse(body.startsWith("<") ? "null" : body) as any) : undefined
  }
  const step = async <T>(name: string, action: () => Promise<T>) => {
    const begin = performance.now()
    const value = await action()
    record(result.steps, name, performance.now() - begin)
    return value
  }
  const resets = () => lines.filter((line) => line.includes("disposing all instances")).length

  try {
    await step("startup", async () => {
      for (let attempt = 0; attempt < 600; attempt++) {
        const healthy = await fetch(`${base}/global/health`).then(
          (r) => r.ok,
          () => false,
        )
        if (healthy) return
        if (server.exitCode !== null) throw new Error(`server exited early (${server.exitCode})`)
        await Bun.sleep(50)
      }
      throw new Error("server did not become healthy within 30 s")
    })
    // Startup's own number is measured from spawn, not from the first probe.
    result.steps.startup[result.steps.startup.length - 1] = performance.now() - started

    await step("page", () => fetch(base + "/", { headers: { accept: "text/html" } }).then((r) => r.text()))

    const globalBootstrap = () =>
      Promise.all([call("/path"), call("/global/config"), call("/project"), call("/provider"), call("/provider/auth")])
    await step("global-bootstrap", globalBootstrap)
    await step("global-bootstrap-warm", globalBootstrap)

    await step("project-open", () =>
      Promise.all([
        call("/project/current", { headers: scoped }),
        call("/provider", { headers: scoped }),
        call("/agent", { headers: scoped }),
        call("/config", { headers: scoped }),
      ]),
    )

    await step("project-panels", () =>
      Promise.all([
        call("/session", { headers: scoped }),
        call("/skill", { headers: scoped }),
        call("/find/file?query=f1&dirs=false", { headers: scoped }),
        call("/vcs", { headers: scoped }),
        call("/lsp", { headers: scoped }),
        call("/mcp", { headers: scoped }),
        call("/command", { headers: scoped }),
        call("/session/status", { headers: scoped }),
      ]),
    )

    const session = await step("session-create", () =>
      call("/session", { method: "POST", headers: { ...scoped, "content-type": "application/json" }, body: "{}" }),
    )
    const id = session?.id as string
    if (!id) throw new Error("session create returned no id")

    await step("session-open", () =>
      Promise.all([call(`/session/${id}`, { headers: scoped }), call(`/session/${id}/message`, { headers: scoped })]),
    )

    await step("message", () =>
      call(`/session/${id}/message`, {
        method: "POST",
        headers: { ...scoped, "content-type": "application/json" },
        body: JSON.stringify({
          model: { providerID: "fake", modelID: "fake" },
          parts: [{ type: "text", text: "say hi" }],
        }),
      }),
    )

    await step("settings-open", () =>
      Promise.all([
        call("/settings/preferences"),
        call("/settings/billing"),
        call("/settings/cli"),
        call("/settings/search"),
        call("/settings/usage-logging"),
        call("/settings/local"),
      ]),
    )

    // A request that has nothing to do with the catalog, sent while a catalog
    // read is in flight: how long the catalog holds up the rest of the backend.
    await step("blocked-request", async () => {
      const catalog = call("/provider", { headers: scoped })
      await Bun.sleep(20)
      const begin = performance.now()
      await call("/path", { headers: scoped })
      const blocked = performance.now() - begin
      await catalog
      return blocked
    }).then((blocked) => record(result.steps, "blocked-request-path", blocked))

    const before = resets()
    await step("credential-add", async () => {
      await call("/auth/anthropic", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "api", key: "perf-not-a-real-key" }),
      })
      await call("/provider", { headers: scoped })
    })
    const afterAdd = resets()
    await step("credential-remove", async () => {
      await call("/auth/anthropic", { method: "DELETE" })
      await call("/provider", { headers: scoped })
    })
    // Disposal logs land a moment after the response.
    await Bun.sleep(200)
    record(result.counters, "resets-on-credential-add", afterAdd - before)
    record(result.counters, "resets-on-credential-remove", resets() - afterAdd)
  } finally {
    server.kill()
    await server.exited
    await draining.catch(() => undefined)
    for (const line of lines) {
      const match = line.match(/service=server method=(\w+) path=(\S+) status=completed duration=(\d+)/)
      if (match) record(result.requests, `${match[1]} ${normalize(match[2])}`, Number(match[3]))
    }
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
  console.error(`run ${index + 1}/${runs} done`)
}

try {
  for (let index = 0; index < runs; index++) await run(index)
} finally {
  model.stop(true)
}

const json = JSON.stringify(result, null, 2)
if (args.out) await Bun.write(args.out, json + "\n")
else console.log(json)
