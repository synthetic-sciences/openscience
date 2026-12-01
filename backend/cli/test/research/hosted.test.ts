import { expect, test } from "bun:test"
import { tmpdir, trustProject } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { ArtifactStore } from "../../src/artifact/store"
import { ResearchLedger as Ledger } from "../../src/research/ledger"
import { ResearchWorker } from "../../src/research/worker"
import { Global } from "../../src/global"
import { Server } from "../../src/server/server"

async function fixture(project: string) {
  const saved = await ArtifactStore.save({
    projectID: project,
    sessionID: "local",
    sourcePath: "readings.txt",
    filename: "readings.txt",
    kind: "data",
    content: new Blob(["2\n4\n6\n"]),
    mimeType: "text/plain",
    captureQuality: "exact",
  })
  return Ledger.Plan.parse({
    requestID: crypto.randomUUID(),
    instruction: "Summarize these measurements.",
    sources: [{ artifactID: saved.id, versionID: saved.current.id, sha256: saved.current.sha256 }],
    route: { kind: "measurements" },
    runtimeSeconds: 8,
    allowanceMicrousd: 0,
  })
}

test("two project clients can submit once, disconnect, reattach and see exact local results and receipts", async () => {
  await using dir = await tmpdir({ git: true })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: Server.App().fetch })
  const previous = process.env.OPENSCIENCE_RESEARCH_WORKER
  process.env.OPENSCIENCE_RESEARCH_WORKER = "1"
  try {
    await Instance.provide({
      directory: dir.path,
      fn: async () => {
        const project = Instance.project.id,
          plan = await fixture(project)
        const request = (method: string, route: string, body?: unknown) =>
          fetch(server.url.origin + "/research/" + route + "?directory=" + encodeURIComponent(dir.path), {
            method,
            headers: { "Content-Type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
          })
        const create = await request("POST", "tasks", plan)
        expect(create.status).toBe(200)
        const task = Ledger.Task.parse(await create.json())
        expect((await (await request("POST", "tasks", plan)).json()).id).toBe(task.id)
        expect((await request("POST", "tasks", { ...plan, instruction: "Changed" })).status).toBe(409)
        expect(Ledger.get("unrelated-project", task.id)).toBeUndefined()
        await ResearchWorker.tick()
        // A fresh client process has no server-side object or prior connection to reuse.
        const target = server.url.origin + "/research/tasks/" + task.id + "?directory=" + encodeURIComponent(dir.path)
        const reader = Bun.spawn(
          [
            process.execPath,
            "--eval",
            "const r=await fetch(process.argv[1]);if(!r.ok)process.exit(2);console.log(await r.text())",
            target,
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
        const [readCode, readBody] = await Promise.all([reader.exited, new Response(reader.stdout).text()])
        expect(readCode).toBe(0)
        const end = Ledger.Task.parse(JSON.parse(readBody))
        expect(end.state).toBe("succeeded")
        expect(JSON.parse(end.result!)).toEqual({ count: 3, minimum: 2, maximum: 6, mean: 4 })
        expect(end.receipts).toEqual([
          expect.objectContaining({
            funding: "local",
            evidence: "measured-zero",
            heldMicrousd: 0,
            observedMicrousd: 0,
          }),
        ])
        expect(
          (
            await request("POST", "tasks", {
              ...plan,
              requestID: crypto.randomUUID(),
              sources: [{ ...plan.sources[0], sha256: "a".repeat(64) }],
            })
          ).status,
        ).toBe(409)
      },
    })
  } finally {
    server.stop(true)
    if (previous === undefined) delete process.env.OPENSCIENCE_RESEARCH_WORKER
    else process.env.OPENSCIENCE_RESEARCH_WORKER = previous
  }
})

test("concurrent reservations, an expired worker and a stale client cannot double-spend or overwrite a later attempt", async () => {
  const project = crypto.randomUUID(),
    local = await fixture(project)
  const plan: Ledger.Plan = {
    ...local,
    route: { kind: "model", provider: "fixture", model: "test", credential: "byok", outputTokens: 32 },
    allowanceMicrousd: 400,
  }
  Ledger.budget(project, 500)
  const source = new URL("../../src/research/ledger.ts", import.meta.url).href
  const child = async (operation: string, input: unknown) => {
    const script =
      "import {ResearchLedger as L} from " +
      JSON.stringify(source) +
      ";const arg=JSON.parse(await Bun.stdin.text());" +
      operation
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      env: { ...process.env, OPENSCIENCE_DATA_DIR: Global.Path.data },
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, output, error] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if (code !== 0) throw new Error(error)
    return JSON.parse(output)
  }
  const attempts = await Promise.all(
    [plan, { ...plan, requestID: crypto.randomUUID() }].map((p) =>
      child(
        'try{L.submit(arg.project,"fixture",arg.plan,"test-binding");console.log("true")}catch(e){if(!(e instanceof L.Conflict))throw e;console.log("false")}',
        { project, plan: p },
      ),
    ),
  )
  expect(attempts.filter(Boolean)).toHaveLength(1)
  expect(Ledger.budget(project).committedMicrousd).toBe(400)
  // The process claiming this attempt exits without settling. The next connection must recover it from SQLite.
  const first: Ledger.Claim = await child("console.log(JSON.stringify(L.claim()))", null)
  expect(first.project).toBe(project)
  expect(Ledger.claim(first.deadline + 1)).toBeUndefined()
  const expired = Ledger.get(project, first.id)!
  expect(expired.state).toBe("interrupted")
  expect(expired.receipts[0]).toMatchObject({ observedMicrousd: null, heldMicrousd: 400, evidence: "unknown" })
  expect(() => Ledger.control(project, first.id, "resume", 1)).toThrow("remaining project allowance")
  Ledger.budget(project, 1000)
  const resumed = Ledger.control(project, first.id, "resume", 1)!
  expect(resumed.attempt).toBe(2)
  expect(Ledger.settle(first, "succeeded", Ledger.gap(plan, false), "stale", null)).toBe(false)
  expect(() => Ledger.control(project, first.id, "cancel", 1)).toThrow("attempt changed")
  expect(Ledger.control(project, first.id, "cancel", 2)?.state).toBe("cancelled")
  expect(Ledger.budget(project).committedMicrousd).toBe(400)
  const evidence = {
    ...Ledger.gap(plan, true),
    evidence: "provider-reported" as const,
    observedMicrousd: 630,
    heldMicrousd: 630,
    inputTokens: 10,
    outputTokens: 2,
  }
  expect(Ledger.settle({ ...first, worker: crypto.randomUUID() }, "succeeded", evidence, "wrong", null)).toBe(false)
  expect(Ledger.budget(project).committedMicrousd).toBe(400)
  expect(Ledger.settle(first, "succeeded", evidence, "late result", null)).toBe(false)
  const final = Ledger.get(project, first.id)!
  expect(final.state).toBe("cancelled")
  expect(final.result).toBeNull()
  expect(final.receipts[0]).toMatchObject({
    status: "interrupted",
    observedMicrousd: 630,
    evidence: "provider-reported",
  })
  expect(Ledger.budget(project).committedMicrousd).toBe(630)
})

test("a timezone schedule survives restarts, deduplicates a repeated clock hour and records result changes", async () => {
  const project = crypto.randomUUID(),
    plan = await fixture(project),
    id = crypto.randomUUID()
  const time = (s: string) => Date.parse(s)
  const config = { plan, enabled: true, time: "01:30", timezone: "America/New_York", weekdays: [1, 2, 3, 4, 5, 6, 7] }
  const start = time("2026-11-01T05:29:00Z")
  Ledger.saveSchedule(project, "fixture", id, 0, config, "local/measurements-v1", start)
  const execute = (at: string, result: string) => {
    Ledger.due(time(at))
    const claim = Ledger.claim()!
    expect(claim.project).toBe(project)
    Ledger.settle(claim, "succeeded", Ledger.gap(plan, false), result, null)
  }
  execute("2026-11-01T05:30:00Z", "same")
  Ledger.due(time("2026-11-01T06:30:00Z"))
  expect(Ledger.list(project)).toHaveLength(1)
  execute("2026-11-02T06:35:00Z", "same")
  execute("2026-11-03T06:30:00Z", "new")
  expect(Ledger.schedules(project)[0].occurrences.map((o) => o.changed)).toEqual([true, false, null])
  expect(() => Ledger.saveSchedule(project, "fixture", id, 0, config, "local", Date.now())).toThrow("schedule changed")
  Ledger.saveSchedule(
    project,
    "fixture",
    id,
    1,
    { ...config, enabled: false },
    "disabled",
    time("2026-11-03T08:00:00Z"),
  )
  Ledger.due(time("2026-11-04T06:30:00Z"))
  expect(Ledger.list(project)).toHaveLength(3)
  Ledger.saveSchedule(project, "fixture", id, 2, config, "local/measurements-v1", time("2026-11-04T08:00:00Z"))
  Ledger.due(time("2026-11-05T06:30:00Z"))
  const earlier = Ledger.claim()!
  Ledger.due(time("2026-11-06T06:30:00Z"))
  const later = Ledger.claim()!
  Ledger.settle(later, "succeeded", Ledger.gap(plan, false), "new baseline", null)
  expect(Ledger.schedules(project)[0].occurrences[0].changed).toBeNull()
  Ledger.settle(earlier, "succeeded", Ledger.gap(plan, false), "new baseline", null)
  expect(
    Ledger.schedules(project)[0]
      .occurrences.slice(0, 2)
      .map((o) => o.changed),
  ).toEqual([false, null])
  Ledger.saveSchedule(project, "fixture", id, 3, { ...config, enabled: false }, "disabled")
})

test("one explicitly allowed provider call sees only the approved input and returns an attempt receipt", async () => {
  const requests: unknown[] = []
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(await req.json())
      const chunk = (delta: unknown, end = false) =>
        "data: " +
        JSON.stringify({
          id: "fixture-response",
          object: "chat.completion.chunk",
          created: 1,
          model: "reader",
          choices: [{ index: 0, delta, finish_reason: end ? "stop" : null }],
          ...(end ? { usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } } : {}),
        }) +
        "\n\n"
      return new Response(chunk({ role: "assistant", content: "Reviewed." }) + chunk({}, true) + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const previous = process.env.OPENSCIENCE_RESEARCH_ROUTES
  process.env.OPENSCIENCE_RESEARCH_ROUTES = "byok:researchfixture/reader"
  try {
    await using dir = await tmpdir({
      git: true,
      config: {
        provider: {
          researchfixture: {
            name: "Research fixture",
            npm: "@ai-sdk/openai-compatible",
            options: { apiKey: "fixture-key", baseURL: model.url.origin + "/v1" },
            models: {
              reader: { name: "reader", limit: { context: 16384, output: 128 }, cost: { input: 1, output: 2 } },
            },
          },
        },
      },
    })
    await Instance.provide({
      directory: dir.path,
      fn: async () => {
        await trustProject()
        const project = Instance.project.id,
          local = await fixture(project)
        const plan: Ledger.Plan = {
          ...local,
          allowanceMicrousd: 5000,
          route: { kind: "model", provider: "researchfixture", model: "reader", credential: "byok", outputTokens: 32 },
        }
        Ledger.budget(project, 5000)
        const secret = "Authorization: Bearer local-test-fixture-1234567890"
        const privateSource = await ArtifactStore.save({
          projectID: project,
          sessionID: "local",
          sourcePath: "private.txt",
          filename: "private.txt",
          kind: "data",
          content: new Blob([secret]),
          mimeType: "text/plain",
          captureQuality: "exact",
        })
        await expect(ResearchWorker.review(project, { ...plan, instruction: secret })).rejects.toThrow(
          "Remove credentials",
        )
        await expect(
          ResearchWorker.review(project, {
            ...plan,
            sources: [
              {
                artifactID: privateSource.id,
                versionID: privateSource.current.id,
                sha256: privateSource.current.sha256,
              },
            ],
          }),
        ).rejects.toThrow("sanitized version")
        expect(requests).toHaveLength(0)
        const binding = await ResearchWorker.review(project, plan)
        const task = Ledger.submit(project, dir.path, plan, binding)
        await ResearchWorker.tick()
        const completed = Ledger.get(project, task.id)!
        expect(completed.state).toBe("succeeded")
        expect(completed.result).toBe("Reviewed.")
        expect(completed.receipts[0]).toMatchObject({ funding: "byok", heldMicrousd: 5000 })
        expect(requests).toHaveLength(1)
        expect(JSON.stringify(requests)).toContain("Summarize these measurements.")
        expect(JSON.stringify(requests)).not.toContain("readings.txt")
        expect(JSON.stringify(completed)).not.toContain("fixture-key")
      },
    })
  } finally {
    model.stop(true)
    if (previous === undefined) delete process.env.OPENSCIENCE_RESEARCH_ROUTES
    else process.env.OPENSCIENCE_RESEARCH_ROUTES = previous
  }
})
