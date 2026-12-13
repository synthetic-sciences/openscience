#!/usr/bin/env bun
/**
 * App performance scenario: start the backend with throwaway config, data and
 * home folders plus a fake OpenAI-compatible model, walk the requests the
 * workspace makes for each user-visible step, and record how long each took.
 *
 *   bun tooling/perf/scenario.ts [--source <repo>] [--binary <openscience>] [--runs 3] [--out result.json]
 *                                [--base-source <repo> --base-out base.json]
 *
 * --source runs `backend/cli/src/bootstrap.ts` from a checkout (default: this
 * checkout); --binary runs a compiled `openscience` instead. Each run starts a
 * fresh server, so the first catalog build and project bootstrap are cold.
 *
 * --base-source measures a second checkout with the same scenario code. Runs
 * go in pairs whose order alternates, base then head, then head then base
 * (--runs is per tree), so a slow minute or a warm cache on a shared runner
 * lands on both trees instead of on one. A base that fails,
 * for example because it lacks a route this scenario calls, is reported as not
 * measurable and its file is not written; a head that fails fails the command.
 *
 * The model answers at once, so every number here is the app's own time, not a
 * provider's. Nothing reaches the network: catalog fetches and update checks
 * are switched off, and the only provider is the local fake.
 */
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const { values: args } = parseArgs({
  options: {
    source: { type: "string" },
    binary: { type: "string" },
    runs: { type: "string", default: "3" },
    out: { type: "string" },
    "base-source": { type: "string" },
    "base-out": { type: "string" },
  },
})

const runs = Number(args.runs)
if (!Number.isInteger(runs) || runs < 1) {
  console.error(`--runs must be a whole number of at least 1, got "${args.runs}"`)
  process.exit(2)
}
if (args["base-source"] && args.binary) {
  console.error("--base-source needs --source mode; --binary measures one build")
  process.exit(2)
}

export type Result = {
  meta: { platform: string; arch: string; bun: string; mode: "source" | "binary"; runs: number }
  /** Client-side wall time of each scenario step, one entry per run. */
  steps: Record<string, number[]>
  /** Steps whose routes this tree does not serve (404), so they have no time. */
  missing: string[]
  /** Server-side duration of each request, by normalized path, every occurrence. */
  requests: Record<string, number[]>
  /** Counted events per run, such as full backend resets. */
  counters: Record<string, number[]>
}

function emptyResult(): Result {
  return {
    meta: {
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      mode: args.binary ? "binary" : "source",
      runs,
    },
    steps: {},
    missing: [],
    requests: {},
    counters: {},
  }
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

async function fixtureProject(dir: string) {
  await mkdir(dir, { recursive: true })
  for (let d = 0; d < 20; d++) {
    await mkdir(path.join(dir, "src", `m${d}`), { recursive: true })
    for (let f = 0; f < 25; f++) {
      await Bun.write(path.join(dir, "src", `m${d}`, `f${f}.ts`), `export const v${d}_${f} = ${f}\n`)
    }
  }
  await Bun.write(path.join(dir, "README.md"), "# perf fixture\n")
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

const source = path.resolve(args.source ?? path.join(import.meta.dir, "../.."))

/** How long the server gets to print its port and then to answer its health check. */
const SERVER_START_LIMIT_MS = 30_000
const HEALTH_POLL_MS = 50

/**
 * The catalog every run reads: the committed models.dev fixture the tests use.
 * Without it a source checkout has no catalog snapshot and the server would see
 * zero providers in CI, or the developer's own cache locally. Base and head get
 * the same bytes, so both measure the same catalog.
 */
const catalogFile = path.join(source, "backend/cli/test/fixture/models-catalog.json.gz")
const catalog = Bun.gunzipSync(await Bun.file(catalogFile).arrayBuffer())

/** Fewer than this many providers means the catalog did not load. */
const MIN_PROVIDERS = 50

/**
 * Windows has no process groups here: kill() ends only the bun process, and its
 * children (git, LSP servers) could outlive it into the next run.
 */
async function stop(server: { pid: number; kill(): void }) {
  if (process.platform !== "win32") return server.kill()
  await Bun.spawn(["taskkill", "/pid", String(server.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" }).exited
}

/** A route this tree does not serve. Only the base tree may lack routes. */
class RouteMissing extends Error {}

function idOf(value: unknown) {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "string") return undefined
  return value.id
}

type Call = { scope?: boolean; method?: string; body?: unknown }

/** A checkout to measure and the Bun transpiler cache its runs share. */
type Tree = { source: string; transpilerCache: string }

/**
 * @param tree checkout whose server is started
 * @param tolerateMissing record a 404 route as missing instead of failing; set for the base tree only
 */
async function run(result: Result, index: number, tree: Tree, tolerateMissing: boolean) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "openscience-perf-"))
  // Cleanup wraps everything after mkdtemp, so a failed fixture or config
  // write does not leave the folder behind.
  try {
    await measure(result, index, tree, tolerateMissing, scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(
        `could not remove scratch dir ${scratch}: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }
}

async function measure(result: Result, index: number, tree: Tree, tolerateMissing: boolean, scratch: string) {
  const source = tree.source
  const home = path.join(scratch, "home")
  const config = path.join(scratch, "config")
  const data = path.join(scratch, "data")
  const project = path.join(scratch, "project")
  // XDG folders live in the scratch dir so the server never reads the
  // developer's own cache or config, as backend/cli/test/preload.ts does.
  const xdg = {
    XDG_DATA_HOME: path.join(scratch, "share"),
    XDG_CACHE_HOME: path.join(scratch, "cache"),
    XDG_CONFIG_HOME: path.join(scratch, "xdg-config"),
    XDG_STATE_HOME: path.join(scratch, "state"),
  }
  const cacheDir = path.join(xdg.XDG_CACHE_HOME, "openscience")

  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(config, { recursive: true }),
    mkdir(data),
    mkdir(cacheDir, { recursive: true }),
  ])
  await fixtureProject(project)
  // The version file keeps global/index.ts from wiping the cache dir on start;
  // it must match that file's CACHE_VERSION in the tree being run.
  const version = (
    await Bun.file(path.join(source, "backend/cli/src/global/index.ts"))
      .text()
      .catch(() => "")
  ).match(/const CACHE_VERSION = "([^"]+)"/)?.[1]
  if (version) await Bun.write(path.join(cacheDir, "version"), version)
  await Bun.write(path.join(cacheDir, "models.json"), catalog)
  await Bun.write(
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

  const command = args.binary
    ? [path.resolve(args.binary)]
    : [
        process.execPath,
        "--no-env-file",
        "run",
        "--conditions=browser",
        path.join(source, "backend/cli/src/bootstrap.ts"),
      ]
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    USERPROFILE: home,
    ...xdg,
    OPENSCIENCE_CONFIG_DIR: config,
    OPENSCIENCE_DATA_DIR: data,
    OPENSCIENCE_DISABLE_MODELS_FETCH: "1",
    OPENSCIENCE_DISABLE_AUTOUPDATE: "1",
    OPENSCIENCE_DISABLE_LSP_DOWNLOAD: "1",
    OPENSCIENCE_DISABLE_CLAUDE_CODE: "1",
    // Every run has fresh HOME/XDG dirs, so Bun's default transpiler cache would
    // be cold each time and startup would time transpiling, not the app. One
    // cache per tree, kept outside the run's scratch dir, is warm from run two
    // like a real install, and base and head never share compiled output.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: tree.transpilerCache,
  }
  const started = performance.now()
  // Port 0 lets the server pick one; the line it prints says which. Probing for
  // a free port first would leave a gap for something else to take it.
  const server = Bun.spawn([...command, "serve", "--port", "0", "--print-logs", "--log-level", "DEBUG"], {
    cwd: path.join(source, "backend/cli"),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })

  const lines: string[] = []
  const listening = Promise.withResolvers<number>()
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    const pending = { text: "" }
    const take = (line: string) => {
      lines.push(line)
      const port = line.match(/server listening on http:\/\/[^:\s]+:(\d+)/)?.[1]
      if (port) listening.resolve(Number(port))
    }
    for await (const part of stream) {
      const split = (pending.text + decoder.decode(part, { stream: true })).split("\n")
      pending.text = split.pop() ?? ""
      split.forEach(take)
    }
    if (pending.text) take(pending.text)
  }
  const draining = Promise.all([drain(server.stdout), drain(server.stderr)])
  void server.exited.then((code) => listening.reject(new Error(`server exited early (${code})`)))
  const timer = setTimeout(
    () => listening.reject(new Error(`server did not print its port within ${SERVER_START_LIMIT_MS / 1000} s`)),
    SERVER_START_LIMIT_MS,
  )
  void listening.promise.then(
    () => clearTimeout(timer),
    () => clearTimeout(timer),
  )

  const resets = () => lines.filter((line) => line.includes("disposing all instances")).length

  try {
    const port = await listening.promise
    const origin = `http://127.0.0.1:${port}`

    /** One request: the scoped header and the JSON content type are added here and nowhere else. */
    const send = async (route: string, call: Call = {}) => {
      const headers: Record<string, string> = { accept: "application/json" }
      if (call.scope) headers["x-openscience-directory"] = encodeURIComponent(project)
      if (call.body !== undefined) headers["content-type"] = "application/json"
      const response = await fetch(origin + route, {
        method: call.method,
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
      })
      const text = await response.text()
      if (response.status === 404 && tolerateMissing) throw new RouteMissing(route)
      if (!response.ok) throw new Error(`${call.method ?? "GET"} ${route} -> ${response.status}: ${text.slice(0, 300)}`)
      return text
    }
    const call = async (route: string, options: Call = {}): Promise<unknown> => {
      const text = await send(route, options)
      // Empty bodies carry nothing to parse. Older trees answered unknown
      // routes with their HTML page and a 200; that is no JSON either.
      return text && !text.startsWith("<") ? JSON.parse(text) : undefined
    }
    const step = async <T>(name: string, action: () => Promise<T>) => {
      const begin = performance.now()
      const value = await action().then(
        (ok) => ({ ok }),
        (error: unknown) => {
          if (!(error instanceof RouteMissing)) throw error
          if (!result.missing.includes(name)) result.missing.push(name)
          return undefined
        },
      )
      if (value) record(result.steps, name, performance.now() - begin)
      return value?.ok
    }

    for (;;) {
      const healthy = await fetch(`${origin}/global/health`).then(
        (r) => r.ok,
        () => false,
      )
      if (healthy) break
      if (performance.now() - started > SERVER_START_LIMIT_MS)
        throw new Error(`server did not become healthy within ${SERVER_START_LIMIT_MS / 1000} s`)
      if (server.exitCode !== null) throw new Error(`server exited early (${server.exitCode})`)
      await Bun.sleep(HEALTH_POLL_MS)
    }
    // Startup is measured from spawn, not from the first probe.
    record(result.steps, "startup", performance.now() - started)

    await step("page", () => fetch(origin + "/", { headers: { accept: "text/html" } }).then((r) => r.text()))

    const globalBootstrap = () =>
      Promise.all([call("/path"), call("/global/config"), call("/project"), call("/provider"), call("/provider/auth")])
    const bootstrapped = await step("global-bootstrap", globalBootstrap)
    // Fewer providers than this means the catalog did not load, and every
    // catalog timing would measure an empty catalog. The first bootstrap
    // answer is read so the check adds no request of its own.
    const providers = bootstrapped?.[3]
    const listed =
      typeof providers === "object" && providers !== null && "all" in providers && Array.isArray(providers.all)
        ? providers.all.length
        : 0
    if (listed < MIN_PROVIDERS)
      throw new Error(
        `/provider listed ${listed} providers, expected at least ${MIN_PROVIDERS}; the model catalog did not load`,
      )
    console.error(`catalog: ${listed} providers (${path.basename(source)})`)
    await step("global-bootstrap-warm", globalBootstrap)

    await step("project-open", () =>
      Promise.all([
        call("/project/current", { scope: true }),
        call("/provider", { scope: true }),
        call("/agent", { scope: true }),
        call("/config", { scope: true }),
      ]),
    )

    await step("project-panels", () =>
      Promise.all([
        call("/session", { scope: true }),
        call("/skill", { scope: true }),
        call("/find/file?query=f1&dirs=false", { scope: true }),
        call("/vcs", { scope: true }),
        call("/lsp", { scope: true }),
        call("/mcp", { scope: true }),
        call("/command", { scope: true }),
        call("/session/status", { scope: true }),
      ]),
    )

    const id = idOf(await step("session-create", () => call("/session", { scope: true, method: "POST", body: {} })))
    if (!id) throw new Error("session create returned no id")

    await step("session-open", () =>
      Promise.all([call(`/session/${id}`, { scope: true }), call(`/session/${id}/message`, { scope: true })]),
    )

    await step("message", () =>
      call(`/session/${id}/message`, {
        scope: true,
        method: "POST",
        body: {
          model: { providerID: "fake", modelID: "fake" },
          parts: [{ type: "text", text: "say hi" }],
        },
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
    const blocked = await step("blocked-request", async () => {
      const catalog = call("/provider", { scope: true })
      await Bun.sleep(20)
      const begin = performance.now()
      await call("/path", { scope: true })
      const elapsed = performance.now() - begin
      await catalog
      return elapsed
    })
    if (blocked !== undefined) record(result.steps, "blocked-request-path", blocked)

    // An OAuth sign-in is what the app saves when someone connects ChatGPT.
    const before = resets()
    await step("credential-add", async () => {
      await call("/auth/openai-codex", {
        method: "PUT",
        body: { type: "oauth", access: "perf-access", refresh: "perf-refresh", expires: Date.now() + 3_600_000 },
      })
      await call("/provider", { scope: true })
    })
    // The skills catalog is rebuilt after a reset, so read it right after one.
    await step("skills-after-credential", () => call("/skill", { scope: true }))
    const afterAdd = resets()
    await step("credential-remove", async () => {
      await call("/auth/openai-codex", { method: "DELETE" })
      await call("/provider", { scope: true })
    })
    // Disposal logs land a moment after the response.
    await Bun.sleep(200)
    record(result.counters, "resets-on-credential-add", afterAdd - before)
    record(result.counters, "resets-on-credential-remove", resets() - afterAdd)
  } finally {
    await stop(server)
    await server.exited
    await draining.catch(() => undefined)
  }

  const durations = lines.flatMap((line) => {
    const match = line.match(/service=server method=(\w+) path=(\S+) status=completed duration=(\d+)/)
    return match ? [{ key: `${match[1]} ${normalize(match[2])}`, ms: Number(match[3]) }] : []
  })
  // The scenario made requests, so a log with none of them means the server's
  // log format changed and every request table would silently go empty.
  if (!durations.length) throw new Error("no request durations found in the server log; has its format changed?")
  for (const item of durations) record(result.requests, item.key, item.ms)
  console.error(`run ${index + 1}/${runs} done (${path.basename(source)})`)
}

const baseSource = args["base-source"] ? path.resolve(args["base-source"]) : undefined
const head = emptyResult()
const base = baseSource ? emptyResult() : undefined
const baseFailures: string[] = []
// One transpiler cache per tree for the whole job, removed at the end.
const cacheRoot = await mkdtemp(path.join(os.tmpdir(), "openscience-perf-cache-"))
const headTree: Tree = { source, transpilerCache: path.join(cacheRoot, "head") }
const baseTree: Tree | undefined = baseSource
  ? { source: baseSource, transpilerCache: path.join(cacheRoot, "base") }
  : undefined

async function runBase(index: number) {
  if (!base || !baseTree || baseFailures.length) return
  await run(base, index, baseTree, true).catch((error: unknown) => {
    baseFailures.push(error instanceof Error ? error.message : String(error))
    console.error(`base not measurable: ${baseFailures[0]}`)
  })
}

try {
  for (let index = 0; index < runs; index++) {
    // ABBA: alternate which tree goes first, so neither always gets the
    // warmer machine (page cache, CPU boost) that follows the other's run.
    if (index % 2 === 0) await runBase(index)
    await run(head, index, headTree, false)
    if (index % 2 === 1) await runBase(index)
  }
} finally {
  model.stop(true)
  await rm(cacheRoot, { recursive: true, force: true }).catch((error: unknown) => {
    console.error(`could not remove cache dir ${cacheRoot}: ${error instanceof Error ? error.message : String(error)}`)
  })
}

if (base && args["base-out"] && !baseFailures.length)
  await Bun.write(args["base-out"], JSON.stringify(base, null, 2) + "\n")

const json = JSON.stringify(head, null, 2)
if (args.out) await Bun.write(args.out, json + "\n")
else console.log(json)
